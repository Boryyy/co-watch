// go-online and go-offline, with a stand-in for Tailscale. The real thing is never touched.
const assert = require('assert'), fs = require('fs'), http = require('http'), path = require('path');
const { spawn, spawnSync } = require('child_process');
const { makeCopy, freePort, startServer } = require('./setup');

const FAKE = `
const fs = require('fs'), path = require('path'), a = process.argv.slice(2).join(' '), f = (n) => path.join(__dirname, n);
fs.appendFileSync(f('calls'), a + '\\n');
const bg = fs.existsSync(f('bg')) && fs.readFileSync(f('bg'), 'utf8');
if (a === 'status --json') console.log(JSON.stringify({ BackendState: 'Running' }));
else if (a === 'funnel status --json') console.log(JSON.stringify(bg ? { Web: { 'pc.example.ts.net:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:' + bg } } } } } : {}));
else if (a === 'funnel --https=443 off') fs.rmSync(f('bg'), { force: true });
else if (/^funnel \\d+$/.test(a)) {
  console.log('Available on the internet:\\n\\nhttps://pc.example.ts.net/\\n|-- proxy http://127.0.0.1:' + a.slice(7) + '\\n\\nPress Ctrl+C to exit.');
  setInterval(() => fs.writeFileSync(f('link'), String(Date.now())), 100);
}`;

async function main() {
  // an awkward folder name on purpose
  const copy = makeCopy("co-watch it's a (test) "), port = await freePort(), at = (n) => path.join(copy.dir, n);
  fs.writeFileSync(at('tailscale.js'), FAKE);
  const env = { ...process.env, PORT: String(port), TS: at('tailscale.js') };
  const script = (name) => {
    const r = process.platform === 'win32' ? spawnSync('cmd', ['/d', '/c', '.\\' + name + '.cmd'], { cwd: copy.dir, env, encoding: 'utf8', input: '\r\n', timeout: 60000 })
      : spawnSync(at(name + '.sh'), { cwd: '/', env, encoding: 'utf8', timeout: 60000 });
    return r.stdout + r.stderr;
  };
  const status = () => fetch('http://127.0.0.1:' + port).then((r) => r.status, () => 0);
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const linkUp = async () => { const t = Date.now(); await wait(1000); try { return Number(fs.readFileSync(at('link'), 'utf8')) > t; } catch { return false; } };
  const until = async (what, f) => { for (let i = 0; i < 40; i++) { if (await f()) return; await wait(250); } throw new Error('timed out: ' + what); };
  const calls = () => fs.readFileSync(at('calls'), 'utf8');
  try {
    let out = script('go-online');
    const link = /https:\/\/pc\.example\.ts\.net\/r\/([a-z0-9]{9})\s/.exec(out);
    assert(link, out);
    assert.equal(await status(), 401); assert(await linkUp());
    assert.match(script('go-online'), new RegExp(link[1]));                     // again: same room, nothing restarted
    out = script('go-offline');
    assert.match(out, /public link is off/); assert.match(out, /server is stopped/);
    assert.equal(await status(), 0); assert(!(await linkUp()));
    console.log('ok  go-online and go-offline');

    // a permanent link left by hand or by an older version is replaced
    fs.writeFileSync(at('bg'), String(port));
    assert.match(script('go-online'), /You're online/);
    assert.match(calls(), /^funnel --https=443 off$/m);
    script('go-offline');
    // somebody else's link is not
    fs.writeFileSync(at('bg'), '9'); fs.writeFileSync(at('calls'), '');
    assert.match(script('go-online'), /already sharing something/); assert.doesNotMatch(calls(), /off/);
    fs.rmSync(at('bg'));

    // another program on the port is never put online, and never closed
    const other = spawn(process.execPath, ['-e', `require('http').createServer((q, r) => r.end('private')).listen(${port}, '127.0.0.1')`]);
    await until('other program', async () => (await status()) === 200);
    fs.writeFileSync(at('calls'), '');
    assert.match(script('go-online'), /Another program is using port/); assert.doesNotMatch(calls(), /funnel \d/);
    script('go-offline');
    assert.equal(await status(), 200);
    other.kill(); await until('other program gone', async () => (await status()) === 0);
    console.log('ok  other programs and links are left alone');

    // the link goes down with a server that was started by hand
    const mine = spawn(process.execPath, ['server.js'], { cwd: copy.dir, env });
    await until('server', async () => (await status()) === 401);
    assert.match(script('go-online'), /already running/); assert(await linkUp());
    mine.kill();
    await until('link off', async () => !(await linkUp()));
    script('go-offline');
    console.log('ok  the link never outlives the server');
  } finally { script('go-offline'); await wait(1000); copy.remove(); }
}
main().catch((e) => { console.error(e); process.exit(1); });
