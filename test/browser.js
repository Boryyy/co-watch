// Real Chrome sessions in one room: shared video directly, through the relay, and after reconnecting.
// Needs Chrome and:  npm install --no-save puppeteer-core
// The screen picker can't be clicked in a test, so a drawn picture stands in for the shared screen.
const assert = require('assert');
const puppeteer = require('puppeteer-core');
const { startServer, PASSWORD } = require('./setup');

async function main() {
  const s = await startServer(), errors = [];
  let browser;
  try {
    browser = await puppeteer.launch({ channel: 'chrome', headless: true, args: ['--autoplay-policy=no-user-gesture-required', '--disable-features=WebRtcHideLocalIpsWithMdns', '--auto-select-tab-capture-source-by-title=still-tab', ...(process.env.CI ? ['--no-sandbox'] : [])] });
    const open = async (username, room = 'test') => {
      const page = await (await browser.createBrowserContext()).newPage();
      page.on('pageerror', (e) => { console.error(username, e); errors.push(e); });
      await page.authenticate({ username, password: PASSWORD });
      await page.goto(s.url + '/r/' + room); await page.waitForFunction(() => joined);
      return page;
    };
    const share = (page, audio) => page.evaluate(async (audio) => {
      const c = document.createElement('canvas'); c.width = 1280; c.height = 720;
      const g = c.getContext('2d'); let n = 0;
      setInterval(() => { g.fillStyle = `hsl(${n++ % 360} 60% 50%)`; g.fillRect(0, 0, 1280, 720); }, 33);
      const stream = c.captureStream(30);
      if (audio) { const a = new AudioContext(), o = a.createOscillator(), d = a.createMediaStreamDestination(); o.connect(d); o.start(); stream.addTrack(d.stream.getAudioTracks()[0]); }
      navigator.mediaDevices.getDisplayMedia = async () => stream;
      await startShare();
    }, audio);
    const state = () => JSON.stringify({ log: [...document.querySelectorAll('#log .sys')].map((x) => x.textContent), tiles: [...tiles].map(([k, t]) => { const v = t.querySelector('video'); return [k, v.currentTime, v.readyState, v.paused, [...Array(v.buffered.length)].map((_, i) => [v.buffered.start(i), v.buffered.end(i)])]; }) });
    const playing = (page, relay, from = 0.5) => page.waitForFunction((relay, from) => [...tiles].some(([k, t]) => k !== 'local' && k.endsWith(':relay') === relay && t.querySelector('video').videoWidth > 0 && t.querySelector('video').currentTime > from), { timeout: 30000 }, relay, from).catch(async (e) => { console.error(await page.evaluate(state)); throw e; });

    const watch = async () => {
      const alex = await open('alex'), sam = await open('sam');
      await alex.waitForFunction(() => peers.size === 1);
      await share(alex, true); await playing(sam, false);
      assert.equal(await sam.evaluate(() => relays.size), 0);
      console.log('ok  video, direct');
      await sam.evaluate(() => { [...peers.values()][0].backs = 3; requestRelay([...peers.keys()][0]); });          // 3: stay on the relay
      await playing(sam, true);
      console.log('ok  video, through the relay');
      await sam.evaluate(() => relayBroke([...peers.keys()][0])); await sam.waitForFunction(() => relays.size === 0); await sam.waitForFunction(() => relays.size === 1); await playing(sam, true);
      console.log('ok  the relay recovers');
      await sam.evaluate(() => { const p = [...peers.values()][0]; p.backs = 0; tryDirect(p); });
      await playing(sam, false); await alex.waitForFunction(() => rec === null);
      console.log('ok  back to direct, and the relay upload stops');
      await sam.evaluate(() => ws.close()); await sam.waitForFunction(() => !joined); await sam.waitForFunction(() => joined); await playing(sam, false);
      assert.equal(await sam.evaluate(() => myProf.name), 'sam');
      console.log('ok  video after reconnecting');
    };
    // both share, one of them silently: used to lose the sound after a reconnect
    const both = async () => {
      const a = await open('a', 'two'), b = await open('b', 'two');
      await share(a, false); await share(b, true);
      const heard = () => a.waitForFunction(() => { const p = [...peers.values()][0]; return p && p.direct && p.direct.getAudioTracks().length === 1; }, { timeout: 15000 });
      await heard(); await playing(a, false); await playing(b, false);
      for (let i = 0; i < 2; i++) { await b.evaluate(() => ws.close()); await b.waitForFunction(() => !joined); await b.waitForFunction(() => joined); await heard(); await playing(a, false); await playing(b, false); }
      console.log('ok  two people sharing at once');
    };
    // A real shared tab whose picture stands still sends no frames; the sound has to keep playing.
    const paused = async () => {
      const c = await open('c', 'three'), d = await open('d', 'three');
      await c.waitForFunction(() => peers.size === 1);
      await d.evaluate(() => { [...peers.values()][0].backs = 3; });
      await c.evaluate(() => {
        const real = navigator.mediaDevices.getDisplayMedia.bind(navigator.mediaDevices), a = new AudioContext(), o = a.createOscillator(), to = a.createMediaStreamDestination(); o.connect(to); o.start();
        navigator.mediaDevices.getDisplayMedia = async () => { const s = await real({ video: true }); s.addTrack(to.stream.getAudioTracks()[0]); return s; };
      });
      const still = await browser.newPage(); await still.setContent('<title>still-tab</title><h1>Paused</h1>');
      await c.click('#shareBtn'); await d.waitForFunction(() => [...peers.values()][0].sharing);
      await new Promise((r) => setTimeout(r, 1000));
      await d.evaluate(() => requestRelay([...peers.keys()][0]));
      await playing(d, true, 4);
      console.log('ok  sound through the relay while the picture stands still');
    };
    for (const scene of [watch, both, paused]) {              // one at a time: each keeps a small machine busy
      await scene();
      for (const c of browser.browserContexts().slice(1)) await c.close();
    }
    assert.equal(errors.length, 0);
  } finally { if (browser) await browser.close(); await s.stop(); }
}
main().catch((e) => { console.error(e); process.exit(1); });
