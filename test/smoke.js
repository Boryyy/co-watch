// npm test: sign-in, pages, chat, bad input, the relay, and remote control (without touching the mouse or keyboard).
const assert = require('assert'), fs = require('fs'), net = require('net'), path = require('path');
const { spawn, spawnSync, execFileSync } = require('child_process');
const WebSocket = require('ws');
const { startServer, makeCopy, basic, PASSWORD } = require('./setup');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, f, ms = 10000) { for (const end = Date.now() + ms; Date.now() < end; await wait(25)) { const v = await f(); if (v) return v; } throw new Error('timed out: ' + what); }
const signIn = async (s, pw = PASSWORD, name) => { const r = await fetch(s.url, { headers: basic(pw, name) }); return { status: r.status, cookie: (r.headers.get('set-cookie') || '').split(';')[0] }; };

async function connect(s, cookie, headers = {}) {
  const ws = new WebSocket(s.url.replace('http', 'ws'), { headers: { cookie, ...headers } });
  const got = []; ws.on('message', (d, bin) => got.push(bin ? { type: 'chunk', size: d.length } : JSON.parse(d)));
  ws.on('error', () => {});
  await new Promise((ok, bad) => { ws.once('open', ok); ws.once('close', () => bad(new Error('refused'))); });
  const c = { ws, got, send: (o) => ws.send(typeof o === 'string' ? o : JSON.stringify(o)), next: (type, n = 1) => until(type, () => got.filter((m) => m.type === type)[n - 1]) };
  c.join = async (name, room = 'test', extra = {}) => { c.send({ type: 'join', room, profile: { name }, ...extra }); c.id = (await c.next('welcome')).id; return c; };
  return c;
}

async function web() {
  const s = await startServer();
  try {
    assert.equal((await fetch(s.url)).status, 401);
    assert.equal((await signIn(s, 'wrong-password')).status, 401);
    for (const name of ['', 'Sam:)', 'a:b:c']) assert.equal((await signIn(s, PASSWORD, name)).status, 200, name);
    const { cookie } = await signIn(s), headers = { cookie };
    for (const p of ['/r/some-room', '/avatars.js', '/favicon.svg', '/fonts/geist-latin.woff2', '/api/me', '/api/ice']) assert.equal((await fetch(s.url + p, { headers })).status, 200, p);
    assert.equal((await fetch(s.url + '/auth.json', { headers })).status, 404);
    // a new password signs everyone out, even if the running server rewrites its session file afterwards
    await until('sessions.json', () => fs.existsSync(path.join(s.dir, 'sessions.json')));
    execFileSync(process.execPath, ['setpassword.js', 'another password'], { cwd: s.dir });
    await s.halt();
    const again = await startServer({}, s.copy);
    assert.equal((await fetch(again.url, { headers })).status, 401);
    assert.equal((await signIn(again, 'another password')).status, 200);
    await again.halt();
    console.log('ok  sign-in and pages');
  } finally { await s.stop(); }

  const bare = makeCopy(), run = (...a) => spawnSync(process.execPath, a, { cwd: bare.dir, encoding: 'utf8', timeout: 15000 });
  try {
    assert.equal(run('setpassword.js', 'two', 'words').status, 1);
    fs.rmSync(path.join(bare.dir, 'auth.json'));
    const r = run('server.js'); assert.equal(r.status, 1); assert.match(r.stderr, /No password has been set/);
  } finally { bare.remove(); }
}

async function rooms() {
  const s = await startServer({ COWATCH_BEAT_MS: '300' });
  try {
    const { cookie } = await signIn(s);
    const a = await (await connect(s, cookie)).join('Ann'), b = await (await connect(s, cookie)).join('Ann');
    assert.equal(b.got[0].you.name, 'Ann 2');
    a.send({ type: 'chat', text: 'hi 🍿' });
    const first = await b.next('chat'); assert.equal(first.text, 'hi 🍿');
    b.send({ type: 'chat', text: 'yes', replyTo: first.mid });
    assert.equal((await a.next('chat', 2)).reply.text, 'hi 🍿');
    console.log('ok  chat');

    // nothing a guest sends may take the server down
    const odd = { toString: 1, valueOf: 1 }, deep = '['.repeat(50000) + ']'.repeat(50000);
    const bad = ['null', '5', '{', { type: 'join', room: odd }, `{"type":"join","room":${deep}}`, { type: 'join', profile: { name: odd, avatar: { kind: 'char', id: odd } } }];
    const badLater = ['null', { type: 'chat', text: odd }, { type: 'chat', text: 'x', replyTo: odd }, { type: 'react', emoji: odd }, { type: 'signal', to: odd }, { type: 'relay-want', to: odd, can: [odd] }, { type: 'relay-start', mime: odd },
      { type: 'profile', name: odd, avatar: odd }, { type: 'control-grant', to: odd, surface: odd }, { type: 'input', e: odd }];
    for (const m of bad) { const c = await connect(s, cookie); c.send(m); await wait(20); c.ws.terminate(); }
    for (const m of badLater) { const c = await (await connect(s, cookie)).join('x', 'bad'); c.send(m); await wait(20); c.ws.terminate(); }
    const nest = await (await connect(s, cookie)).join('x', 'bad'); nest.send(`{"type":"signal","to":"${nest.id}","data":${deep}}`);
    for (const frame of [[0x81, 0x82, 0, 0, 0, 0, 0xff, 0xff], [0x81, 0x01, 0x41], [0x8b, 0x80, 0, 0, 0, 0], [0xf1, 0x80, 0, 0, 0, 0], [0x88, 0x82, 0, 0, 0, 0, 0, 1], [0x82, 0xff, 0, 0, 0, 0, 0, 0x50, 0, 0, 0, 0, 0, 0]]) {
      const c = await connect(s, cookie); c.ws._socket.write(Buffer.from(frame)); await wait(20); c.ws.terminate();
    }
    const big = await connect(s, cookie); big.ws.send(Buffer.alloc(5 * 1024 * 1024)); await wait(100);
    assert.equal(s.proc.exitCode, null);
    a.send({ type: 'chat', text: 'still here' }); await b.next('chat', 3);
    console.log('ok  bad input');

    // a tab that reconnects replaces its old self; a connection that went silent is dropped
    const old = await (await connect(s, cookie)).join('Bo', 'test', { tab: 'tab-1' });
    const back = await (await connect(s, cookie)).join('Bo', 'test', { tab: 'tab-1' });
    assert.equal(back.got[0].you.name, 'Bo'); assert.equal((await a.next('peer-left')).id, old.id);
    back.ws._socket.pause();
    assert.equal((await a.next('peer-left', 2)).id, back.id);
    assert((await a.next('ping')) && a.ws.readyState === 1 && b.ws.readyState === 1);
    console.log('ok  reconnecting and lost connections');
  } finally { await s.stop(); }
}

async function relay() {
  const s = await startServer();
  try {
    const { cookie } = await signIn(s);
    const host = await (await connect(s, cookie)).join('host'), fast = await (await connect(s, cookie)).join('fast'), slow = await (await connect(s, cookie)).join('slow');
    host.send({ type: 'sharing', on: true }); await slow.next('sharing');
    for (const v of [fast, slow]) v.send({ type: 'relay-want', to: host.id, can: ['video/webm'] });
    await host.next('relay-want', 2);
    host.ws.send(Buffer.alloc(1000));                         // the tail of an older stream: must not reach anyone
    host.send({ type: 'relay-start', mime: 'video/webm' }); await slow.next('relay-start');
    assert(!fast.got.some((m) => m.type === 'chunk'));
    slow.ws._socket.pause();
    const sent = 60; for (let i = 0; i < sent; i++) { host.ws.send(Buffer.alloc(500000)); await wait(15); }
    await until('all chunks', () => fast.got.filter((m) => m.type === 'chunk').length === sent);
    slow.ws._socket.resume();
    const again = await host.next('relay-want', 3);           // it is asked to start afresh for the one that fell behind
    assert.equal(again.from, slow.id); assert.equal(again.slow, true);
    assert(slow.got.filter((m) => m.type === 'chunk').length < sent - 10, 'old video was queued up');
    slow.send({ type: 'relay-stop', to: host.id }); assert.equal((await host.next('relay-stop')).from, slow.id);
    fast.ws.close(); assert.equal((await host.next('relay-stop', 2)).from, fast.id);
    console.log('ok  relay');
  } finally { await s.stop(); }
}

const FAKE_HELPER = `const fs = require('fs'); console.log('READY 0,0,1920,1080;-1920,0,1920,1080');
require('readline').createInterface({ input: process.stdin }).on('line', (l) => { fs.appendFileSync(process.argv[2], l + '\\n'); if (l === 'M 0.00000 0.00000') console.log('PANIC'); if (l === 'Q') process.exit(); });`;
async function control() {
  const copy = makeCopy(), log = path.join(copy.dir, 'input.txt'), fake = path.join(copy.dir, 'fake.js');
  fs.writeFileSync(fake, FAKE_HELPER); fs.writeFileSync(log, '');
  const s = await startServer({ COWATCH_CONTROL: '1', CONTROL_HELPER: JSON.stringify([process.execPath, fake, log]), COWATCH_BEAT_MS: '1000' }, copy);
  try {
    const { cookie } = await signIn(s);
    const host = await (await connect(s, cookie)).join('host'), guest = await (await connect(s, cookie, { 'x-forwarded-for': '1.2.3.4' })).join('guest');
    const key = (e, code, k) => guest.send({ type: 'input', e, code, key: k }), grant = { type: 'control-grant', to: guest.id, surface: 'monitor', monitor: 1 };
    host.send({ type: 'sharing', on: true });
    guest.send({ type: 'control-prepare' }); await guest.next('control-error');            // only the owner
    host.send(grant); await host.next('control-error');                                    // not before the helper is ready
    host.send({ type: 'control-prepare' }); assert.equal((await host.next('control-monitors')).monitors.length, 2);
    host.send({ ...grant, surface: 'browser' }); await host.next('control-error', 2);
    host.send(grant); assert((await guest.next('control-state')).left > 0);
    key('kd', 'KeyA', 'a'); key('ku', 'KeyA', 'a'); key('kd', 'Quote', 'ë'); key('kd', 'CapsLock', 'CapsLock'); key('kd', 'MetaLeft', 'Meta');
    key('kd', 'AltLeft', 'Alt'); key('kd', 'F4', 'F4'); key('ku', 'AltLeft', 'a'); key('ku', 'ControlLeft', '');
    key('kd', 'ControlLeft', 'Control'); key('kd', 'KeyC', 'c'); key('kd', 'AltRight', 'AltGraph'); key('kd', 'KeyE', '€'); key('ku', 'AltRight', 'AltGraph');
    key('kd', 'Numpad4', 'ArrowLeft'); guest.send({ type: 'input', e: 'mu', b: 2 }); guest.send({ type: 'input', e: 'md', b: 0 });
    guest.send({ type: 'input', e: 'mm', x: 0, y: 0 });                                    // the stand-in answers this with an emergency stop
    assert.match((await guest.next('control-state', 2)).reason, /Emergency/);
    key('kd', 'KeyB', 'b');                                                                // too late
    const lines = await until('release', () => { const l = fs.readFileSync(log, 'utf8').trim().split('\n'); return l.includes('R') && l; });
    assert.deepEqual(lines, ['N 1', 'T a', 'T ë', 'K 164 1', 'K 164 0', 'K 162 1', 'S 67 c', 'K 162 0', 'T €', 'K 37 1 e', 'D 0', 'M 0.00000 0.00000', 'R']);
    host.send(grant); await host.next('control-state', 3);
    guest.ws._socket.pause(); assert.match((await host.next('control-state', 4)).reason, /connection was lost/);
    console.log('ok  remote control');
  } finally { await s.stop(); }

  if (process.platform !== 'win32') return;
  const c = makeCopy();
  try {                                                       // the real helper; -DryRun prints instead of moving anything
    const input = ['M 1 1', 'N 0', 'M 0 0', 'T ë', 'K 13 1', 'D 0', 'U 2', 'R', 'M 1 1', 'N 0', 'K 162 1', 'Q', ''].join('\n');
    const out = spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(c.dir, 'input-helper.ps1'), '-DryRun'], { input, encoding: 'utf8', timeout: 60000 });
    const [ready, ...did] = out.stdout.trim().split(/\r?\n/).filter((l) => l !== 'NOHOOK');
    assert.match(ready, /^READY 0,0,\d+,\d+/, out.stdout + out.stderr);
    assert.deepEqual(did, ['move 0 0', 'char 00eb', 'key 13 down', 'mouse 2 0', 'key 13 up', 'mouse 4 0', 'key 162 down', 'key 162 up']);
    console.log('ok  remote control helper');
  } finally { c.remove(); }
}

const timer = setTimeout(() => { console.error('timed out'); process.exit(1); }, 120000);
web().then(rooms).then(relay).then(control)          // not at the same time: starting programs holds this one up, and the server drops whoever stops answering
 .then(() => clearTimeout(timer), (e) => { console.error(e); process.exit(1); });
