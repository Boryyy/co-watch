// Remote control: lets the PC owner hand their mouse/keyboard to ONE person in the room at a time.
//
// OFF BY DEFAULT. With it off, the app behaves as if this feature didn't exist: nobody is offered control,
// no buttons appear, and the input helper never starts. To turn it on, start the server with the
// environment variable COWATCH_CONTROL=1 (for example:  set "COWATCH_CONTROL=1" && node server.js ).
//
// Safety rules enforced here (not in the browser):
//  - only the owner (a connection coming straight from this PC, never through the Tailscale proxy) can grant control
//  - only while the owner is sharing their ENTIRE screen
//  - one controller at a time, automatic stop after 15 minutes
//  - stops instantly if the owner stops sharing, either person leaves, or Ctrl+Alt+Shift+X is pressed on this PC,
//    and within seconds if the controller's connection goes quiet
//  - Windows / Meta key, Caps Lock, Alt+F4 and the emergency-stop chord are never forwarded
//  - input is rate-limited and strictly validated; nothing but a fixed set of commands reaches the helper
const { spawn } = require('child_process');
const path = require('path');

const ENABLED = process.env.COWATCH_CONTROL === '1' && (process.platform === 'win32' || !!process.env.CONTROL_HELPER);
const MAX_MS = Number(process.env.CONTROL_MAX_MS) || 15 * 60e3;

// KeyboardEvent.code -> [virtual-key code, extended-key flag]. Printable characters are typed through the "T" command instead.
const VK = {
  Backspace: [0x08], Tab: [0x09], Enter: [0x0d], NumpadEnter: [0x0d, 1], Escape: [0x1b], Space: [0x20],
  PageUp: [0x21, 1], PageDown: [0x22, 1], End: [0x23, 1], Home: [0x24, 1], Insert: [0x2d, 1], Delete: [0x2e, 1], Clear: [0x0c],
  ArrowLeft: [0x25, 1], ArrowUp: [0x26, 1], ArrowRight: [0x27, 1], ArrowDown: [0x28, 1],
  ShiftLeft: [0xa0], ShiftRight: [0xa1], ControlLeft: [0xa2], ControlRight: [0xa3, 1], AltLeft: [0xa4], AltRight: [0xa5, 1],
  MediaPlayPause: [0xb3, 1], MediaTrackNext: [0xb0, 1], MediaTrackPrevious: [0xb1, 1], AudioVolumeMute: [0xad, 1], AudioVolumeDown: [0xae, 1], AudioVolumeUp: [0xaf, 1],
  Minus: [0xbd], Equal: [0xbb], BracketLeft: [0xdb], BracketRight: [0xdd], Backslash: [0xdc], Semicolon: [0xba], Quote: [0xde],
  Comma: [0xbc], Period: [0xbe], Slash: [0xbf], Backquote: [0xc0],
};
for (let i = 0; i < 26; i++) VK['Key' + String.fromCharCode(65 + i)] = [0x41 + i];
for (let i = 0; i < 10; i++) { VK['Digit' + i] = [0x30 + i]; VK['Numpad' + i] = [0x60 + i]; }
for (let i = 1; i <= 12; i++) VK['F' + i] = [0x6f + i];

const HEAVY = /^(x-forwarded-|forwarded$|tailscale-|x-real-ip$|via$|cf-)/i;
// A request is "the owner at the PC" only if it arrived over loopback AND carries none of the headers
// that the Tailscale proxy always adds (tested: a guest can fake Host, but cannot remove these).
function isOwnerRequest(req) {
  const a = req.socket.remoteAddress || '';
  const loop = a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
  return loop && !Object.keys(req.headers).some((h) => HEAVY.test(h));
}

function createControl({ rooms, send }) {
  let helper = null, monitors = null, waiting = [], helperStop = null, ctl = null;

  const cmdLine = () => {
    if (process.env.CONTROL_HELPER) { try { const a = JSON.parse(process.env.CONTROL_HELPER); return [a[0], a.slice(1)]; } catch { /* fall through */ } }
    return ['powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, 'input-helper.ps1')]];
  };
  function helperGone(h, reason) {
    if (helper !== h) return;
    helper = null; monitors = null;
    for (const ws of waiting.splice(0)) send(ws, { type: 'control-error', error: reason });
    revoke(reason);
  }
  function onHelperLine(line) {
    if (line === 'PANIC') return revoke('Emergency stop (Ctrl+Alt+Shift+X)');
    const m = /^READY (.+)$/.exec(line); if (!m) return;          // "READY x,y,w,h;x,y,w,h;..." main display first
    monitors = m[1].split(';').map((t) => { const [x, y, w, h] = t.split(',').map(Number); return { x, y, w, h }; });
    for (const ws of waiting.splice(0)) send(ws, { type: 'control-monitors', monitors });
  }
  function ensureHelper() {
    if (helper) return true;
    const [cmd, args] = cmdLine();
    // detached: if the server is killed, the helper lives just long enough to let go of any held key, then exits
    try { helper = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, detached: true }); } catch { helper = null; return false; }
    const me = helper;
    me.stdin.on('error', () => {});
    let buf = '';
    me.stdout.on('data', (d) => {
      buf += d; let i;
      while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (helper === me) onHelperLine(line); }
    });
    me.on('exit', () => helperGone(me, 'The input helper stopped'));
    me.on('error', () => helperGone(me, 'The input helper could not start'));
    return true;
  }
  const hsend = (line) => { if (helper && helper.stdin.writable) helper.stdin.write(line + '\n'); };
  function stopHelperIn(ms) {
    clearTimeout(helperStop);
    helperStop = setTimeout(() => {
      if (ctl || !helper) return;
      const h = helper; helper = null; monitors = null;
      try { h.stdin.write('Q\n'); } catch { /* ignore */ }
      setTimeout(() => { try { h.kill(); } catch { /* ignore */ } }, 800);
    }, ms);
  }

  const broadcast = (room, msg) => { const peers = rooms.get(room); if (peers) for (const p of peers.values()) send(p.ws, msg); };
  // "left" and not an end time: the clocks of two computers can differ
  const state = (room) => (ctl && ctl.room === room ? { host: ctl.host, viewer: ctl.viewer, left: Math.max(0, ctl.until - Date.now()) } : null);

  // Starts the helper ahead of time and tells the owner which displays there are. The first start takes several seconds.
  function prepare(ws) {
    if (!ENABLED) return { error: 'Remote control is turned off on this server' };
    if (!ensureHelper()) return { error: 'The input helper could not start' };
    if (!ctl) stopHelperIn(120000);
    if (monitors) send(ws, { type: 'control-monitors', monitors }); else waiting.push(ws);
    return { ok: true };
  }

  function grant(room, hostId, viewerId, surface, monitor) {
    if (!ENABLED) return { error: 'Remote control is turned off on this server' };
    if (surface !== 'monitor') return { error: 'Share your entire screen to allow control (not a window or a tab)' };
    const peers = rooms.get(room), host = peers && peers.get(hostId), viewer = peers && peers.get(viewerId);
    if (!host || !host.sharing) return { error: 'Start sharing your screen first' };
    if (!viewer || viewerId === hostId) return { error: 'That person is no longer in the room' };
    if (!helper || !monitors) return { error: 'Remote control is not ready yet. Try again in a moment' };
    if (!Number.isInteger(monitor) || !monitors[monitor]) return { error: 'Choose which screen you are sharing' };
    if (ctl) revoke('Control moved to someone else');
    clearTimeout(helperStop);
    ctl = { room, host: hostId, viewer: viewerId, held: new Map(), btns: new Set(), altgr: false, tokens: 600, last: Date.now(), until: Date.now() + MAX_MS, timer: null };
    ctl.timer = setTimeout(() => revoke('Time limit reached'), MAX_MS);
    hsend('N ' + monitor);                        // the helper ignores all input until it gets this
    broadcast(room, { type: 'control-state', ...state(room) });
    return { ok: true };
  }

  function revoke(reason) {
    if (!ctl) return;
    const c = ctl; ctl = null; clearTimeout(c.timer);
    hsend('R');                                   // let go of anything still held, and ignore input until the next N
    broadcast(c.room, { type: 'control-state', host: c.host, viewer: null, reason });
    stopHelperIn(10000);
  }
  const involved = (room, id) => ctl && ctl.room === room && (ctl.host === id || ctl.viewer === id);
  const revokeBy = (room, id) => { if (involved(room, id)) revoke(ctl.host === id ? 'Stopped by the owner' : 'Control released'); };
  const peerGone = (room, id) => { if (involved(room, id)) revoke('Someone left the room'); };
  const hostStopped = (room, id) => { if (ctl && ctl.room === room && ctl.host === id) revoke('Sharing stopped'); };
  const viewerSilent = (room, id) => { if (ctl && ctl.room === room && ctl.viewer === id) revoke('Their connection was lost'); };

  const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : NaN);
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

  // ctl.held is exactly what is down on the PC: code -> the key that was sent for it
  function keyDown(code, k) { ctl.held.set(code, k); hsend('K ' + k[0] + ' 1' + (k[1] ? ' e' : '')); }
  function keyUp(code) { const k = ctl.held.get(code); if (k) { ctl.held.delete(code); hsend('K ' + k[0] + ' 0' + (k[1] ? ' e' : '')); } }
  const isHeld = (name) => ctl.held.has(name + 'Left') || ctl.held.has(name + 'Right');

  function onKey(code, key, down) {
    if (/^(Meta|OS)/.test(code) || code === 'CapsLock') return;   // never forwarded: Windows key, Caps Lock
    if (!down) { if (/^Alt/.test(code)) ctl.altgr = false; return keyUp(code); }
    if (/^(Shift|Control|Alt)(Left|Right)$/.test(code)) {
      // AltGr arrives as Ctrl + Alt. It only picks the character, and that character is typed directly.
      if (key === 'AltGraph') { ctl.altgr = true; return keyUp('ControlLeft'); }
      return keyDown(code, VK[code]);
    }
    const ctrl = isHeld('Control'), alt = isHeld('Alt');
    if (ctrl && alt && isHeld('Shift') && (code === 'KeyX' || key.toLowerCase() === 'x')) return;   // reserved: the emergency stop
    if (alt && code === 'F4') return;                                                               // don't let guests close windows with Alt+F4
    const vk = Object.hasOwn(VK, code) ? VK[code] : null;
    const cp = [...key].length === 1 ? key.codePointAt(0) : 0;
    if (cp >= 32 && cp !== 127) {                          // a printable character
      const option = alt && !ctrl && cp > 126;             // Option + key on a Mac types a character, it isn't a shortcut
      if ((ctrl || alt) && !ctl.altgr && !option) return hsend('S ' + (vk ? vk[0] : 0) + ' ' + key);
      return hsend('T ' + key);
    }
    if (/^(Dead|Process|Unidentified|Compose)$/.test(key)) return;   // half of an accented letter: the finished letter follows
    // number pad with Num Lock off: "Numpad4" means ArrowLeft
    const nav = /^Numpad[0-9D]/.test(code) && Object.hasOwn(VK, key) ? VK[key] : null;
    if (nav || vk) keyDown(code, nav || vk);               // everything else (arrows, Enter, F-keys...) by key code
  }

  function onInput(room, id, m) {
    if (!ctl || ctl.room !== room || ctl.viewer !== id) return;
    const peers = rooms.get(room), host = peers && peers.get(ctl.host);
    if (!host || !host.sharing) return revoke('Sharing stopped');
    const code = typeof m.code === 'string' && /^[A-Za-z0-9]{1,20}$/.test(m.code) ? m.code : '';
    // releases always get through, and only for something that is really down
    if (m.e === 'mu') { if (ctl.btns.delete(m.b)) hsend('U ' + m.b); return; }
    if (m.e === 'ku') return onKey(code, '', false);
    const now = Date.now();                                   // token bucket: ~300 events/s, bursts of 600
    ctl.tokens = Math.min(600, ctl.tokens + (now - ctl.last) * 0.3); ctl.last = now;
    if (ctl.tokens < 1) return; ctl.tokens -= 1;

    switch (m.e) {
      case 'mm': {
        const x = num(m.x), y = num(m.y);
        if (Number.isNaN(x) || Number.isNaN(y)) return;
        return hsend('M ' + clamp(x, 0, 1).toFixed(5) + ' ' + clamp(y, 0, 1).toFixed(5));
      }
      case 'md': {
        const b = m.b; if (b !== 0 && b !== 1 && b !== 2) return;
        ctl.btns.add(b); return hsend('D ' + b);
      }
      case 'wh': {
        const dx = num(m.dx), dy = num(m.dy); if (Number.isNaN(dx) || Number.isNaN(dy)) return;
        const f = m.mode === 1 ? 40 : m.mode === 2 ? 360 : 1.2;
        return hsend('W ' + Math.round(clamp(dx * f, -1200, 1200)) + ' ' + Math.round(clamp(-dy * f, -1200, 1200)));
      }
      case 'kd': return onKey(code, typeof m.key === 'string' ? m.key.slice(0, 20) : '', true);
    }
  }

  return { enabled: ENABLED, isOwnerRequest, prepare, grant, revokeBy, peerGone, hostStopped, viewerSilent, onInput, state };
}

module.exports = { createControl };
