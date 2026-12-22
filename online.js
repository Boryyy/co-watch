// Puts co-watch online through Tailscale Funnel, and takes it offline again.
//   node online.js on | off        (go-online and go-offline run this)
//
// "on" starts a small background process that runs the server and the public link together. The link is a
// foreground funnel, so it exists only while that process does: it never outlives co-watch, not even across a
// restart of the PC, and so can't end up showing whatever other program uses the same port next.
//
// co-watch.run is how the pieces talk: the background process touches it every second and stops when it is deleted.
const fs = require('fs'), path = require('path'), http = require('http'), crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');

const PORT = process.env.PORT || '3000';
const RUN = path.join(__dirname, 'co-watch.run'), LOG = path.join(__dirname, 'co-watch.log');
const WIN = process.platform === 'win32';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
class Stop extends Error {}
const fail = (msg) => { throw new Stop(msg); };

// What is on the port? 'free', 'co-watch' or 'other'
const probe = () => new Promise((done) => {
  const req = http.get({ host: '127.0.0.1', port: PORT, path: '/', timeout: 4000, agent: false }, (res) => { res.resume(); done(res.headers['x-co-watch'] ? 'co-watch' : 'other'); });
  req.on('timeout', () => { req.destroy(); done('other'); });
  req.on('error', (e) => done(e.code === 'ECONNREFUSED' ? 'free' : 'other'));
});

// ---------- co-watch.run ----------
function readRun() {
  try { return { fresh: Date.now() - fs.statSync(RUN).mtimeMs < 10000, ...JSON.parse(fs.readFileSync(RUN, 'utf8')) }; } catch { return null; }
}
function updateRun(obj) {      // only if it still exists: a deleted file means "stop"
  try { const fd = fs.openSync(RUN, 'r+'); fs.ftruncateSync(fd); fs.writeSync(fd, JSON.stringify(obj)); fs.closeSync(fd); return true; } catch { return false; }
}

// ---------- Tailscale ----------
function findTailscale() {     // set TS yourself to override
  if (process.env.TS) return process.env.TS;
  const places = (process.env.PATH || '').split(path.delimiter).filter(Boolean).map((d) => path.join(d, WIN ? 'tailscale.exe' : 'tailscale'));
  if (WIN) places.push(path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Tailscale', 'tailscale.exe'));
  if (process.platform === 'darwin') places.push('/Applications/Tailscale.app/Contents/MacOS/Tailscale');   // the Mac app keeps its command inside
  return places.find((f) => { try { return fs.statSync(f).isFile(); } catch { return false; } });
}
const TS = findTailscale();
const tsCmd = (args) => (TS.endsWith('.js') ? [process.execPath, [TS, ...args]] : [TS, args]);
const ts = (args, opt = {}) => { const [c, a] = tsCmd(args); return spawnSync(c, a, { encoding: 'utf8', windowsHide: true, timeout: 20000, ...opt }); };
const tsJson = (args) => { const r = ts(args); try { return JSON.parse(r.stdout); } catch { return null; } };
const LINUX_HINT = process.platform === 'linux' ? '\nOn Linux you may need to run this once:  sudo tailscale set --operator=$USER' : '';

// Who has the public address (port 443) right now? 'none', 'ours' (leads to our port) or 'other'; plus whether it is a permanent (--bg) link.
function funnelState() {
  const s = tsJson(['funnel', 'status', '--json']);
  if (!s) return { who: 'unknown' };
  const look = (cfg) => {
    const web = Object.entries(cfg.Web || {}).filter(([host]) => host.endsWith(':443')).map(([, w]) => w.Handlers || {});
    if (!web.length) return (cfg.TCP || {})['443'] ? 'other' : 'none';
    const ours = (h) => Object.keys(h).join() === '/' && new RegExp(`^https?://(127\\.0\\.0\\.1|localhost):${PORT}/?$`).test(h['/'].Proxy || '');
    return web.every(ours) ? 'ours' : 'other';
  };
  const bg = look(s);
  if (bg !== 'none') return { who: bg, permanent: true };
  const fg = Object.values(s.Foreground || {}).map(look).filter((x) => x !== 'none');
  return { who: fg.length ? (fg.includes('other') ? 'other' : 'ours') : 'none', permanent: false };
}

// ---------- on ----------
function copy(text) {
  if (!process.stdout.isTTY) return false;
  const tools = WIN ? [['clip']] : process.platform === 'darwin' ? [['pbcopy']] : process.env.WAYLAND_DISPLAY ? [['wl-copy']] : [['xclip', '-selection', 'clipboard']];
  return tools.some(([c, ...a]) => spawnSync(c, a, { input: text, stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true, timeout: 5000 }).status === 0);
}
function announce(run) {
  const link = run.url + '/r/' + run.room;
  console.log(`
  You're online. Send your friends this link and the password:

      ${link}

${copy(link) ? '  It is copied to your clipboard. ' : '  '}Open the same link yourself to be in the same room.
  To give someone remote control, open it as  http://localhost:${PORT}/r/${run.room}  instead.

  The link works until you run go-offline or this computer shuts down.
`);
}
async function on() {
  if (!fs.existsSync(path.join(__dirname, 'auth.json'))) fail('No password has been set yet. Run this once, then try again:\n\n    node setpassword.js "pick-a-long-password"');
  if (!fs.existsSync(path.join(__dirname, 'node_modules'))) {
    console.log('Installing dependencies...');
    if (spawnSync('npm install --omit=dev', { cwd: __dirname, shell: true, stdio: 'inherit' }).status !== 0) fail('npm install failed.');
  }
  if (!TS) fail("Tailscale isn't installed. Get it from https://tailscale.com/download, sign in, and run this again.");

  const there = await probe(), old = readRun();
  if (there === 'other') fail(`Another program is using port ${PORT}, so nothing was put online. Close that program, or choose another port by setting PORT (for example 3100). If it is an older co-watch, restarting the computer closes it.`);
  if (old && old.fresh && !old.error) {
    if (there === 'co-watch' && old.url) return announce(old);
    fail('co-watch is already going online in another window. Wait a moment, or run go-offline first.');
  }

  const st = tsJson(['status', '--json']);
  if (!st || st.BackendState !== 'Running') {
    console.log('Connecting Tailscale...');
    if (ts(['up'], { stdio: 'inherit', timeout: 0 }).status !== 0) fail("Tailscale couldn't connect. Open Tailscale and sign in, then run this again." + LINUX_HINT);
  }
  const f = funnelState();
  if (f.who === 'ours' && f.permanent) ts(['funnel', '--https=443', 'off']);     // left on by hand or by an older version
  else if (f.who === 'ours' || f.who === 'other') fail('Tailscale is already sharing something at your public address, so nothing was changed. See:  tailscale funnel status');

  const room = Array.from(crypto.randomBytes(9), (b) => 'abcdefghijkmnpqrstuvwxyz23456789'[b % 32]).join('');
  fs.writeFileSync(RUN, JSON.stringify({ room }));
  const log = fs.openSync(LOG, 'w');
  spawn(process.execPath, [__filename, 'run'], { cwd: __dirname, detached: true, windowsHide: true, stdio: ['ignore', log, log], env: { ...process.env, PORT } }).unref();
  console.log(there === 'co-watch' ? 'The server is already running.' : 'Starting the server...');
  console.log('Turning the public link on...');
  let asked = false;
  for (let t = Date.now(); ;) {
    await wait(300);
    const run = readRun();
    if (!run || !run.fresh) fail('It stopped unexpectedly. See co-watch.log for the reason.');
    if (run.error) { fs.rmSync(RUN, { force: true }); fail(run.error); }
    if (run.url) return announce(run);
    if (run.enable && !asked) { asked = true; t = Date.now() + 5 * 60e3; console.log(`\nFunnel has to be allowed for this computer once. Open this link and allow it:\n\n    ${run.enable}\n\nWaiting...`); }
    if (Date.now() - t > 45000) { fs.rmSync(RUN, { force: true }); fail('The public link took too long. See co-watch.log, then try again.' + LINUX_HINT); }
  }
}

// ---------- the background process ----------
async function run() {
  const { room } = readRun() || {};
  let server = null, funnel = null, info = { room }, over = false;
  const end = (error) => {
    if (over) return; over = true;
    if (error) { console.log(error); updateRun({ room, error }); } else fs.rmSync(RUN, { force: true });
    for (const c of [funnel, server]) if (c) c.kill();       // the link goes first
    setTimeout(() => process.exit(error ? 1 : 0), 300);
  };
  process.on('SIGTERM', () => end()); process.on('SIGINT', () => end()); process.on('SIGHUP', () => {});
  setInterval(() => { const now = new Date(); try { fs.utimesSync(RUN, now, now); } catch { end(); } }, 1000);

  if ((await probe()) === 'free') {
    server = spawn(process.execPath, ['server.js'], { cwd: __dirname, stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true });
    server.on('error', () => end("The server didn't start. See co-watch.log for the reason."));
    server.on('exit', () => end(info.url ? 'The server stopped, so the public link was turned off.' : "The server didn't start. See co-watch.log for the reason."));
  }
  for (let i = 0; (await probe()) !== 'co-watch'; i++) { if (over) return; if (i > 60) return end("The server didn't start. See co-watch.log for the reason."); await wait(250); }

  (function link() {
    if (over) return;
    let out = '';
    const [c, a] = tsCmd(['funnel', PORT]);
    funnel = spawn(c, a, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const onData = (d) => {
      process.stdout.write(d); out = (out + d).slice(-20000);
      const url = /Available on the internet:\s+(https:\/\/[^\s/]+)/.exec(out), enable = /https:\/\/login\.tailscale\.com\/\S+/.exec(out);
      const next = url ? { room, url: url[1] } : enable && !info.url ? { room, enable: enable[0] } : info;
      if (JSON.stringify(next) !== JSON.stringify(info)) { info = next; updateRun(info); }
    };
    funnel.stdout.on('data', onData); funnel.stderr.on('data', onData);
    funnel.on('error', () => end("Tailscale couldn't be started."));
    funnel.on('exit', () => {
      if (over) return;
      if (info.url) return setTimeout(link, 3000);           // Tailscale restarted or updated: bring the link back
      end("The public link didn't start. Tailscale said:\n\n" + (out.trim().split('\n').slice(0, 6).join('\n') || '(nothing)') + LINUX_HINT);
    });
  })();

  // The server may have been started by hand. When it is gone, whoever starts next on this port must not be public.
  let missing = 0;
  while (!over) { await wait(1000); missing = (await probe()) === 'co-watch' ? 0 : missing + 1; if (missing >= 3) end('co-watch stopped answering, so the public link was turned off.'); }
}

// ---------- off ----------
async function off() {
  const was = readRun();
  fs.rmSync(RUN, { force: true });
  if (was && was.fresh) {
    console.log('Turning the public link off and stopping the server...');
    for (let i = 0; i < 40 && (await probe()) === 'co-watch'; i++) await wait(250);
  }
  if (!TS) console.log("Tailscale wasn't found, so the public link couldn't be checked.");
  else {
    let f = funnelState();
    if (f.who === 'ours' && f.permanent) { ts(['funnel', '--https=443', 'off']); f = funnelState(); }
    for (let i = 0; i < 12 && f.who === 'ours'; i++) { await wait(500); f = funnelState(); }
    if (f.who === 'ours') fail('The public link may still be ON. Check:  tailscale funnel status' + LINUX_HINT);
    if (f.who === 'unknown') console.log("Tailscale didn't answer, so check that the link is off:  tailscale funnel status");
    else console.log('The public link is off.');
  }
  console.log({
    free: 'The server is stopped.',
    'co-watch': 'co-watch itself is still running, because it was started another way. Press Ctrl+C in its window to stop it.',
    other: `Another program is using port ${PORT}. If it is an older co-watch, restarting the computer closes it.`,
  }[await probe()]);
}

const action = { on, off, run }[process.argv[2]];
if (!action) { console.log('Usage: node online.js on | off'); process.exit(1); }
action().catch((e) => { console.error('\n' + (e instanceof Stop ? e.message : e.stack)); process.exit(1); });
