// Signaling + chat relay. Video flows peer-to-peer over WebRTC. One shared password, no accounts.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const PUBLIC = path.join(__dirname, 'public');
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.woff2': 'font/woff2' };

// Everything that arrives over the network goes through these: anything but text or a number becomes ''.
const str = (v, n = 1000) => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '').slice(0, n);
const cut = (s, n) => [...s].slice(0, n).join('');   // by character, so an emoji is never cut in half

// ---------- shared-password auth ----------
const SESSION_MS = 7 * 24 * 3600 * 1000;
let AUTH; try { AUTH = JSON.parse(fs.readFileSync(path.join(__dirname, 'auth.json'), 'utf8')); } catch { AUTH = null; }
if (!AUTH) { console.error('No password has been set yet. Run this first:  node setpassword.js "pick-a-long-password"'); process.exit(1); }
const checkPw = (pw) => crypto.timingSafeEqual(crypto.scryptSync(pw, Buffer.from(AUTH.salt, 'hex'), 64), Buffer.from(AUTH.hash, 'hex'));
// Sessions survive restarts: stored in sessions.json keyed by SHA-256 of the token (the raw token never touches disk).
// Each one remembers the password's salt (k), so setting a new password signs everyone out.
const SESS_FILE = path.join(__dirname, 'sessions.json');
const th = (t) => crypto.createHash('sha256').update(t).digest('hex');
const sessions = new Map((() => { try { return Object.entries(JSON.parse(fs.readFileSync(SESS_FILE, 'utf8'))).filter(([, s]) => s.exp > Date.now() && s.k === AUTH.salt); } catch { return []; } })());
let saveT; const saveSessions = () => { clearTimeout(saveT); saveT = setTimeout(() => fs.writeFile(SESS_FILE, JSON.stringify(Object.fromEntries(sessions)), { mode: 0o600 }, () => fs.chmod(SESS_FILE, 0o600, () => {})), 500); };
function cookieOf(req) {
  const m = /(?:^|;\s*)cw_session=([a-f0-9]+)/.exec(req.headers.cookie || '');
  return m && m[1];
}
function sessionOf(req) {
  const t = cookieOf(req) && th(cookieOf(req)), s = t && sessions.get(t);
  if (!s) return null;
  if (s.exp < Date.now()) { sessions.delete(t); saveSessions(); return null; }
  return s;
}
// "name:password" from the sign-in popup -> display name, or null if the password is wrong.
// The name may itself contain a colon ("Sam:)"), so the split is tried at the first and at the last one.
function signIn(cred) {
  for (const i of new Set([cred.indexOf(':'), cred.lastIndexOf(':')])) {
    if (i >= 0 && checkPw(cred.slice(i + 1))) return cut(cred.slice(0, i).trim(), 24) || 'Guest';
  }
  return null;
}
const fails = new Map();
// Use the LAST x-forwarded-for entry (appended by our own proxy); earlier entries are client-controlled and spoofable.
const ipOf = (req) => { const x = String(req.headers['x-forwarded-for'] || '').split(',').map((s) => s.trim()).filter(Boolean); return x.length ? x[x.length - 1] : req.socket.remoteAddress || ''; };
// Global cap so brute force is bounded even if the source address can't be told apart: 60 bad attempts / 15 min, total.
const globalFails = { n: 0, reset: 0 };
const globalLocked = () => globalFails.reset > Date.now() && globalFails.n >= 60;
const noteGlobalFail = () => { if (globalFails.reset < Date.now()) { globalFails.n = 1; globalFails.reset = Date.now() + 15 * 60e3; } else globalFails.n++; };
const jsonRes = (res, code, obj, h = {}) => { res.writeHead(code, { 'Content-Type': 'application/json', ...h }); res.end(JSON.stringify(obj)); };

// The address friends can reach: PUBLIC_URL, or the link go-online has open right now (it touches the file every second).
function publicUrl() {
  if (process.env.PUBLIC_URL) return process.env.PUBLIC_URL.trim().replace(/\/+$/, '');
  const f = path.join(__dirname, 'co-watch.run');
  try { if (Date.now() - fs.statSync(f).mtimeMs < 10000) return JSON.parse(fs.readFileSync(f, 'utf8')).url || ''; } catch { /* not online */ }
  return '';
}

const server = http.createServer((req, res) => {
  res.setHeader('X-Co-Watch', '1');                 // lets go-online tell co-watch apart from another program on this port
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self' ws: wss:; media-src 'self' blob: mediastream:; img-src 'self' data: https://*.giphy.com https://*.tenor.com; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
  res.setHeader('Permissions-Policy', 'display-capture=(self), geolocation=(), camera=(), microphone=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  let p = req.url.split('?')[0];

  let sess = sessionOf(req);
  if (!sess) {
    // Browser-native sign-in popup (HTTP Basic). Username = display name, password = shared password.
    const ip = ipOf(req), f = fails.get(ip);
    if ((f && f.reset > Date.now() && f.n >= 8) || globalLocked()) { res.writeHead(429, { 'Content-Type': 'text/plain' }); return res.end('Too many attempts. Try again in 15 minutes.'); }
    const m = /^Basic (.+)$/i.exec(req.headers.authorization || '');
    const name = m && signIn(Buffer.from(m[1], 'base64').toString('utf8'));
    if (!name) {
      if (m) { noteGlobalFail(); if (!f || f.reset < Date.now()) fails.set(ip, { n: 1, reset: Date.now() + 15 * 60e3 }); else f.n++; }
      // an open page checks /api/me by itself; it reloads to show the sign-in box, which would vanish with a request that times out
      res.writeHead(401, { ...(p !== '/api/me' && { 'WWW-Authenticate': 'Basic realm="Co-Watch", charset="UTF-8"' }), 'Content-Type': 'text/plain' });
      return res.end('Authentication required');
    }
    const token = crypto.randomBytes(32).toString('hex');
    sess = { name, exp: Date.now() + SESSION_MS, k: AUTH.salt };
    sessions.set(th(token), sess); saveSessions();
    const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
    // Lax, so a link clicked in another site's chat keeps you signed in. Nothing here changes state on GET, and WebSockets check Origin.
    res.setHeader('Set-Cookie', `cw_session=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_MS / 1000}${secure}`);
  }
  if (p === '/api/ice') {
    const s = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }];
    // Optional TURN relay (needed for strict NATs): set TURN_URL (comma-separated), TURN_USER, TURN_CRED
    const turn = (process.env.TURN_URL || '').split(',').map((u) => u.trim()).filter(Boolean);
    if (turn.length) s.push({ urls: turn, username: process.env.TURN_USER || '', credential: process.env.TURN_CRED || '' });
    return jsonRes(res, 200, s);
  }
  if (p === '/api/gif') {
    const key = process.env.GIPHY_KEY || (() => { try { return fs.readFileSync(path.join(__dirname, 'giphy.key'), 'utf8').trim(); } catch { return ''; } })();
    if (!key) return jsonRes(res, 501, { error: 'GIF search is not set up yet (no Giphy key).' });
    const q = (new URL(req.url, 'http://x').searchParams.get('q') || '').slice(0, 60).trim();
    const api = new URL('https://api.giphy.com/v1/gifs/' + (q ? 'search' : 'trending'));
    api.searchParams.set('api_key', key); api.searchParams.set('limit', '24'); api.searchParams.set('rating', 'pg-13');
    if (q) api.searchParams.set('q', q);
    return fetch(api, { signal: AbortSignal.timeout(8000) }).then(async (r) => {
      if (r.status === 401 || r.status === 403) return jsonRes(res, 502, { error: 'Giphy rejected the key.' });
      if (r.status === 429) return jsonRes(res, 502, { error: 'The Giphy limit is used up for now. Try again later.' });
      if (!r.ok) throw new Error('giphy ' + r.status);
      const out = ((await r.json()).data || []).filter((g) => /^https:\/\/([^/]+\.)?giphy\.com\//.test(g?.images?.fixed_height?.url || ''))
        .map((g) => ({ thumb: g.images.fixed_height_small?.url || g.images.fixed_height.url, url: g.images.fixed_height.url, title: g.title || '' }));
      jsonRes(res, 200, out);
    }).catch(() => jsonRes(res, 502, { error: 'GIF service unreachable.' }));
  }
  if (p === '/api/me') return jsonRes(res, 200, { name: sess.name, publicUrl: publicUrl() });
  if (p === '/' || p.startsWith('/r/')) p = '/index.html';
  const file = path.normalize(path.join(PUBLIC, p));
  if (!file.startsWith(PUBLIC + path.sep)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    const type = TYPES[path.extname(file)] || 'text/plain';
    if (type === 'font/woff2') res.setHeader('Cache-Control', 'private, max-age=604800');
    res.writeHead(200, { 'Content-Type': type === 'font/woff2' ? type : type + '; charset=utf-8' });
    res.end(data);
  });
});

// ---------- rooms ----------
const MB = 1024 * 1024;
const RELAY_HIGH = MB, RELAY_LOW = 64 * 1024;   // unsent video per viewer: pause above HIGH, start afresh once below LOW
const HARD_CAP = 16 * MB;                       // a connection this far behind is not coming back
const MAX_TEXT = 256 * 1024;                    // only video chunks may be bigger than this
const BEAT_MS = Number(process.env.COWATCH_BEAT_MS) || 10000;

const rooms = new Map();     // room -> Map(id -> { ws, name, color, avatar, sharing, tab, subs })
const history = new Map();   // room -> last messages, so a reply can quote its original
const boot = Date.now().toString(36);   // keeps message ids unique across restarts
let nextMsg = 1;
let nextId = 1;
const wss = new WebSocketServer({ noServer: true, maxPayload: 4 * MB });
const push = (ws, data, opt) => { if (ws.readyState !== 1) return; if (ws.bufferedAmount > HARD_CAP) return ws.terminate(); ws.send(data, opt); };
const send = (ws, msg) => push(ws, JSON.stringify(msg));
const control = require('./control').createControl({ rooms, send });   // owner can hand mouse/keyboard to one guest

server.on('upgrade', (req, socket, head) => {
  socket.on('error', () => {});
  const origin = req.headers.origin;
  let ok = true;
  if (origin) { try { ok = new URL(origin).host === req.headers.host; } catch { ok = false; } }
  const sess = sessionOf(req);
  if (!ok || !sess) { socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); return socket.destroy(); }
  const owner = control.isOwnerRequest(req);   // true only for a browser on this very PC, never for someone coming through the tunnel
  wss.handleUpgrade(req, socket, head, (ws) => { ws.user = sess.name; ws.isOwner = owner; wss.emit('connection', ws, req); });
});

// ---------- profiles (name, colour, avatar) ----------
const COLOR_KEYS = ['mint', 'lilac', 'sky', 'amber', 'rose', 'lime', 'peach', 'sand'];
const cleanName = (v) => cut(str(v).replace(/[\u0000-\u001f\u007f<>]/g, '').replace(/\s+/g, ' ').trim(), 20);
const cleanAvatar = (a) => (a && a.kind === 'char' && /^[a-z0-9-]{1,40}$/.test(str(a.id)) ? { kind: 'char', id: str(a.id) } : { kind: 'initials' });
const nameTaken = (peers, name, exceptId) => [...peers].some(([pid, p]) => pid !== exceptId && p.name.toLowerCase() === name.toLowerCase());
const pub = (id, p) => ({ id, name: p.name, color: p.color, avatar: p.avatar, sharing: p.sharing });

function dropSub(peers, sharerId, viewerId) {     // a viewer no longer needs the relay
  const s = peers.get(sharerId);
  if (s && s.subs.delete(viewerId)) send(s.ws, { type: 'relay-stop', from: viewerId });
}
function leave(room, id) {
  const peers = rooms.get(room);
  if (!peers || !peers.has(id)) return;
  control.peerGone(room, id);
  peers.delete(id);
  for (const pid of peers.keys()) dropSub(peers, pid, id);
  for (const p of peers.values()) send(p.ws, { type: 'peer-left', id });
  if (!peers.size) { rooms.delete(room); history.delete(room); }
}

function join(ws, id, m) {
  const room = str(m.room, 60) || 'lobby', tab = str(m.tab, 40);
  // The same browser tab coming back before its old connection timed out: replace the old entry instead of adding a second person.
  if (tab) for (const [pid, p] of [...(rooms.get(room) || [])]) if (p.tab === tab) { leave(room, pid); p.ws.terminate(); }
  if (!rooms.has(room)) rooms.set(room, new Map());
  const peers = rooms.get(room);
  const pr = m.profile || {};
  let name = cleanName(pr.name) || cleanName(ws.user) || 'Guest';
  if (nameTaken(peers, name, id)) { let n = 2; while (nameTaken(peers, cut(name, 17) + ' ' + n, id)) n++; name = cut(name, 17) + ' ' + n; }
  const used = new Set([...peers.values()].map((p) => p.color));
  const color = COLOR_KEYS.includes(pr.color) ? pr.color : COLOR_KEYS.find((c) => !used.has(c)) || COLOR_KEYS[peers.size % COLOR_KEYS.length];
  const me = { ws, name, color, avatar: cleanAvatar(pr.avatar), sharing: false, tab, subs: new Map() };
  send(ws, { type: 'welcome', id, you: pub(id, me), peers: [...peers].map(([pid, p]) => pub(pid, p)), control: { available: control.enabled && !!ws.isOwner, state: control.state(room) } });
  peers.set(id, me);
  for (const [pid, p] of peers) if (pid !== id) send(p.ws, { type: 'peer-joined', ...pub(id, me) });
  return room;
}

// Video chunk from a sharer: forward to the viewers subscribed to them, tagged with the sender id.
function relayChunk(peers, id, me, raw) {
  if (!me.sharing || !me.subs.size) return;
  const tag = Buffer.from(id), out = Buffer.concat([Buffer.from([tag.length]), tag, raw]);
  for (const [vid, sub] of me.subs) {
    const v = peers.get(vid); if (!v || !sub.live) continue;
    // Can't keep up: stop here rather than queue without end. The stream can't be resumed in the middle, so relayTick asks for a new start.
    if (v.ws.bufferedAmount > RELAY_HIGH) { sub.live = false; sub.slow = true; continue; }
    push(v.ws, out, { binary: true });
  }
}
function relayTick() {
  const now = Date.now();
  for (const peers of rooms.values()) for (const me of peers.values()) for (const [vid, sub] of me.subs) {
    const v = peers.get(vid);
    if (!v || !sub.slow || now < sub.retryAt || v.ws.bufferedAmount > RELAY_LOW) continue;
    sub.slow = false; sub.retryAt = now + Math.min(60000, 5000 * 2 ** sub.tries++);   // a new start interrupts every relay viewer, so back off
    send(me.ws, { type: 'relay-want', from: vid, can: sub.can, slow: true });
  }
}
setInterval(relayTick, 500).unref();

function onMessage(ws, id, room, raw, isBinary) {
  const peers = rooms.get(room), me = peers && peers.get(id);
  if (!me) return;
  if (isBinary) return relayChunk(peers, id, me, raw);
  const m = JSON.parse(raw), to = str(m.to, 20);
  if (m.type === 'chat') {
    const text = str(m.text, 1000);
    if (!text) return;
    const h = history.get(room) || []; history.set(room, h);
    const orig = m.replyTo ? h.find((x) => x.mid === str(m.replyTo, 40)) : null;
    const reply = orig ? { mid: orig.mid, name: orig.name, color: orig.color, text: cut(orig.text, 140) } : null;
    const mid = boot + '-' + nextMsg++;
    h.push({ mid, name: me.name, color: me.color, text }); if (h.length > 200) h.shift();
    for (const p of peers.values()) send(p.ws, { type: 'chat', mid, reply, from: id, name: me.name, color: me.color, avatar: me.avatar, text, ts: Date.now() });
  } else if (m.type === 'react') {
    const emoji = str(m.emoji, 8);
    if (emoji) for (const p of peers.values()) send(p.ws, { type: 'react', from: id, name: me.name, emoji });
  } else if (m.type === 'profile') {
    const nn = cleanName(m.name);
    if (!nn) return send(ws, { type: 'profile-error', error: 'Enter a name' });
    if (nameTaken(peers, nn, id)) return send(ws, { type: 'profile-error', error: 'Someone in this room already uses that name' });
    me.name = nn;
    me.color = COLOR_KEYS.includes(m.color) ? m.color : me.color;
    me.avatar = cleanAvatar(m.avatar);
    for (const p of peers.values()) send(p.ws, { type: 'profile', ...pub(id, me) });
  } else if (m.type === 'signal') {
    const t = peers.get(to);
    if (t) send(t.ws, { type: 'signal', from: id, data: m.data });
  } else if (m.type === 'sharing') {
    me.sharing = !!m.on; if (!me.sharing) { me.subs.clear(); control.hostStopped(room, id); }
    for (const [pid, p] of peers) if (pid !== id) send(p.ws, { type: 'sharing', from: id, on: me.sharing });
  } else if (m.type === 'control-prepare' || m.type === 'control-grant') {   // owner -> hands control to one person
    if (!ws.isOwner) return send(ws, { type: 'control-error', error: 'Only the person at the PC can give control' });
    const r = m.type === 'control-prepare' ? control.prepare(ws) : control.grant(room, id, to, str(m.surface, 20), m.monitor);
    if (r.error) send(ws, { type: 'control-error', error: r.error });
  } else if (m.type === 'control-revoke') {       // owner or controller ends it
    control.revokeBy(room, id);
  } else if (m.type === 'input') {                // controller's mouse/keyboard events
    control.onInput(room, id, m);
  } else if (m.type === 'relay-want') {           // viewer asks a sharer to stream via the server
    const t = peers.get(to);
    if (!t || !t.sharing || to === id) return;
    const can = (Array.isArray(m.can) ? m.can : []).slice(0, 10).map((x) => str(x, 80));   // formats this viewer can play
    t.subs.set(id, { live: false, slow: false, can, tries: 0, retryAt: Date.now() + 5000 });
    send(t.ws, { type: 'relay-want', from: id, can });
  } else if (m.type === 'relay-stop') {           // viewer got a direct connection after all
    dropSub(peers, to, id);
  } else if (m.type === 'relay-start') {          // sharer announces a new stream header to its relay viewers
    const mime = str(m.mime, 80);
    for (const [vid, sub] of me.subs) {
      const v = peers.get(vid); if (!v) continue;
      if (v.ws.bufferedAmount > RELAY_HIGH) { sub.live = false; sub.slow = true; continue; }
      sub.live = true; sub.slow = false;
      send(v.ws, { type: 'relay-start', from: id, mime });
    }
  }
}

wss.on('connection', (ws) => {
  const id = String(nextId++);
  let room = null;
  ws.heard = true; ws.missed = 0;
  ws.on('error', () => {});                       // a malformed or oversized frame closes this connection, not the server
  ws.on('pong', () => { ws.heard = true; });
  ws.on('message', (raw, isBinary) => {
    ws.heard = true;
    try {
      if (!isBinary && raw.length > MAX_TEXT) return ws.close(1009);
      if (room) return onMessage(ws, id, room, raw, isBinary);
      const m = isBinary ? null : JSON.parse(raw);
      if (m && m.type === 'join') { room = join(ws, id, m); ws.at = { room, id }; }
    } catch { ws.close(1008); }                   // whatever was wrong with it, only its sender is affected
  });
  ws.on('close', () => { if (room) leave(room, id); });
});

// Heartbeat: notices connections that died silently (sleep, lost Wi-Fi) and keeps idle ones open through proxies.
// The browser can't see protocol-level pings, so it also gets a message, to notice a dead line from its side.
setInterval(() => {
  for (const ws of wss.clients) {
    const moving = ws.bufferedAmount < (ws.lastBuffered || 0);   // slow, but still receiving
    ws.missed = ws.heard || moving ? 0 : ws.missed + 1;
    if (ws.missed && ws.at) control.viewerSilent(ws.at.room, ws.at.id);
    if (ws.missed >= 3) { ws.terminate(); continue; }
    ws.heard = false; ws.lastBuffered = ws.bufferedAmount;
    ws.ping(); send(ws, { type: 'ping' });
  }
  for (const [ip, f] of fails) if (f.reset < Date.now()) fails.delete(ip);
}, BEAT_MS).unref();

server.on('error', (e) => {
  console.error(e.code === 'EADDRINUSE' ? `Port ${PORT} is already in use. Is co-watch already running? To use another port, set PORT.` : e.message);
  process.exit(1);
});
server.listen(PORT, '127.0.0.1', () => console.log(`co-watch on http://localhost:${PORT}`));
