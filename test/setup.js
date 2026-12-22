// Runs the app from a temporary copy, so tests never touch your real password or sessions.
const fs = require('fs'), os = require('os'), path = require('path'), net = require('net');
const { spawn, execFileSync } = require('child_process');
const root = path.join(__dirname, '..');
const PASSWORD = 'smoke-test-pw';

const freePort = () => new Promise((ok) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => ok(port)); }); });
const basic = (pw, name = 'sam') => ({ authorization: 'Basic ' + Buffer.from(name + ':' + pw).toString('base64') });

function makeCopy(name = 'co-watch-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), name));
  for (const f of fs.readdirSync(root)) if (/\.(js|ps1|cmd|sh)$/.test(f) || f === 'public') fs.cpSync(path.join(root, f), path.join(dir, f), { recursive: true });
  fs.symlinkSync(path.join(root, 'node_modules'), path.join(dir, 'node_modules'), 'junction');
  execFileSync(process.execPath, ['setpassword.js', PASSWORD], { cwd: dir });
  return { dir, remove: () => { fs.rmSync(path.join(dir, 'node_modules'), { force: true }); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } };
}

async function startServer(extra = {}, copy = makeCopy()) {
  const port = await freePort();
  const env = { ...process.env, PORT: String(port), ...extra };
  if (!extra.COWATCH_CONTROL) delete env.COWATCH_CONTROL;
  const proc = spawn(process.execPath, ['server.js'], { cwd: copy.dir, env, stdio: ['ignore', 'pipe', 'inherit'] });
  const gone = new Promise((r) => proc.once('exit', r));
  const halt = async () => { proc.kill(); await gone; };
  try {
    await new Promise((ok, bad) => { proc.stdout.once('data', ok); proc.once('exit', (c) => bad(new Error('server exited: ' + c))); });
  } catch (e) { copy.remove(); throw e; }
  return { copy, dir: copy.dir, proc, halt, port, url: 'http://127.0.0.1:' + port, stop: async () => { await halt(); copy.remove(); } };
}
module.exports = { startServer, makeCopy, freePort, basic, PASSWORD };
