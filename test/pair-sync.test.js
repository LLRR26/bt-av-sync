// node test/pair-sync.test.js — runs pair.js's sound + watch roles against fake
// videos (time advances with playbackRate) and checks the watch video settles
// delayMs behind the sound video through drift, a stall, a pause and a seek.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

class FakeVideo extends EventTarget {
  constructor(t) {
    super();
    this.base = t; this.t0 = 0; this.paused = true; this.rate = 1;
    this.rs = 4; this.seeking = false; this.ended = false;
    this.volume = 1; this.muted = false;
    this.isConnected = true; this.offsetWidth = 640; this.offsetHeight = 360;
  }
  fire(type) { setTimeout(() => this.dispatchEvent(new Event(type)), 0); } // media events are async
  get currentTime() { return this.paused ? this.base : this.base + ((Date.now() - this.t0) / 1000) * this.rate; }
  set currentTime(t) {
    this.base = t; this.t0 = Date.now(); this.seeking = true; this.fire('seeking');
    setTimeout(() => { this.seeking = false; this.dispatchEvent(new Event('seeked')); }, 20);
  }
  get readyState() { return this.rs; }
  set readyState(n) { const was = this.rs; this.rs = n; if (was < 3 && n >= 3) this.fire('canplay'); }
  get playbackRate() { return this.rate; }
  set playbackRate(r) { this.base = this.currentTime; this.t0 = Date.now(); if (r !== this.rate) this.fire('ratechange'); this.rate = r; }
  closest(sel) { return sel === '.ad-showing' && this.ad ? this : null; }
  play() { if (this.paused) { this.t0 = Date.now(); this.paused = false; this.fire('play'); } return Promise.resolve(); }
  pause() { if (!this.paused) { this.base = this.currentTime; this.paused = true; this.fire('pause'); } }
  shift(dt) { this.base = this.currentTime + dt; this.t0 = Date.now(); } // drift without events
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

// One sound + watch pair in its own pair.js instance. Like sw.js, the fake
// answers pair-wait-sound only once the sound tab has sent sound-ready.
function world() {
  const soundV = new FakeVideo(10), watchV = new FakeVideo(10);
  const w = { soundV, watchV, log: [], osd: [], ended: null, dropState: 0, dropWait: 0, strayed: false, reloads: 0 };
  let tabListener;
  const doc = { hidden: false };
  const ctx = vm.createContext({
    players: new Set(), delayMs: 300, readout: true, needMeasure: false, orphaned: () => false, document: doc, console, Date,
    setTimeout, clearTimeout, setInterval, clearInterval, AbortController, Promise,
    chrome: { runtime: {
      onMessage: { addListener: f => (tabListener = f) },
      sendMessage: async msg => {
        w.log.push(msg.msg?.type ?? msg.type);
        if (msg.type === 'pair-wait-sound') {
          if (w.dropWait > 0) { w.dropWait--; return null; } // sw.js was stopped while waiting
          if (w.strayed) { w.strayed = false; w.reloads++; }
          while (!w.log.includes('sound-ready')) await sleep(20);
          return true;
        }
        if (msg.type === 'measure-now') { await sleep(700); return 280; }
        if (msg.type === 'pair-fail') { w.ended = msg.text; return; }
        if (msg.type === 'to-sound') {
          if (msg.msg.type === 's-prepare' && (w.strayed || !w.log.includes('sound-ready'))) return 'reload';
          if (msg.msg.type === 's-state' && w.dropState > 0) { w.dropState--; return null; }
          return new Promise(r => { if (!tabListener(msg.msg, {}, r)) r(undefined); });
        }
        return null;
      },
    } },
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../pair.js'), 'utf8'), ctx);
  const mk = v => ({ video: v, osd: t => w.osd.push(t) });
  w.ctx = ctx; w.doc = doc; w.tabListener = (...a) => tabListener(...a);
  w.start = () => { ctx.becomeSound(mk(soundV)); ctx.becomeWatch(mk(watchV)); };
  return w;
}
const lagOf = w => w.soundV.currentTime - w.watchV.currentTime;
const nearOf = (w, what, want, tol = 0.03) => assert(Math.abs(lagOf(w) - want) < tol, `${what}: lag ${lagOf(w).toFixed(3)} s, want ${want}`);
const reject = name => Promise.reject(Object.assign(new Error(name), { name }));

// Chrome refuses autoplay twice, an AbortError hits s-play once, one s-state reply is lost.
async function hiccups() {
  const w = world(), { soundV, watchV, log } = w;
  let plays = 0;
  const play = soundV.play.bind(soundV);
  soundV.play = () => (++plays <= 2 ? reject('NotAllowedError') : play());
  w.start();
  await sleep(3500);
  assert.strictEqual(log.filter(t => t === 'sound-blocked').length, 1, 'sound-blocked sent once');
  assert(log.indexOf('sound-blocked') < log.indexOf('sound-ready'), 'blocked, then ready');
  assert(!soundV.paused && !watchV.paused, 'both playing after the click');
  nearOf(w, 'after blocked start', 0.3);

  soundV.play = () => { soundV.play = play; return reject('AbortError'); };
  watchV.currentTime = 70; // restart: s-play fails once
  await sleep(3500);
  nearOf(w, 'after AbortError', 0.3);

  w.dropState = 1;
  await sleep(2500);
  assert.strictEqual(w.dropState, 0, 'the s-state reply was dropped');
  nearOf(w, 'after lost s-state', 0.3);
  assert.strictEqual(w.ended, null, `no failure (${w.ended})`);
}

// Speed picked in the watch tab, double Alt+S, a sound tab that wandered off, a re-inserted video.
async function userActions() {
  const w = world(), { soundV, watchV } = w;
  w.start();
  await sleep(1500);
  watchV.playbackRate = 1.5;
  await sleep(2500);
  assert.strictEqual(soundV.rate, 1.5, 'speed copied to sound');
  assert(Math.abs(watchV.rate - 1.5) < 0.05, `speed kept (${watchV.rate})`);
  nearOf(w, 'at 1.5x', 0.45, 0.04); // 300 ms of real time
  watchV.currentTime = 40;
  await sleep(1500);
  assert.strictEqual(soundV.rate, 1.5, 'speed kept after a seek');
  nearOf(w, 'at 1.5x after a seek', 0.45, 0.04);
  watchV.playbackRate = 1;
  await sleep(2500);
  nearOf(w, 'back at 1x', 0.3);

  w.strayed = true;
  watchV.currentTime = 90;
  await sleep(1500);
  assert.strictEqual(w.reloads, 1, 'sound tab brought back once');
  nearOf(w, 'after straying', 0.3);

  watchV.pause();
  await sleep(100);
  w.tabListener({ type: 'pair-resync' }, {}, () => {});
  await sleep(100);
  w.tabListener({ type: 'pair-resync' }, {}, () => {});
  await sleep(1500);
  assert(watchV.paused && soundV.paused, 'a double Alt+S while paused stays paused');
  assert.strictEqual(w.log.filter(t => t === 'measure-now').length, 1, 'measured once');

  const again = { video: watchV, paired: false, osd() {} }, soundAgain = { video: soundV, paired: false, osd() {} };
  w.ctx.becomeWatch(again);
  w.ctx.becomeSound(soundAgain);
  assert(again.paired && soundAgain.paired, 're-inserted videos stay paired');
  assert.strictEqual(w.ended, null, `no failure (${w.ended})`);
}

// Alt+S while the sound tab is still blocked: measuring must not use up the restarts,
// and a wait that sw.js never answered is asked again.
async function resyncWhileLoading() {
  const w = world(), { soundV } = w;
  const play = soundV.play.bind(soundV);
  let blocked = true;
  w.dropWait = 2;
  soundV.play = () => (blocked ? reject('NotAllowedError') : play());
  w.start();
  await sleep(200);
  w.tabListener({ type: 'pair-resync' }, {}, () => {});
  await sleep(7000);
  assert.strictEqual(w.ended, null, `still waiting (${w.ended})`);
  assert.strictEqual(w.dropWait, 0, 'lost waits were asked again');
  blocked = false;
  await sleep(2500);
  nearOf(w, 'after Alt+S while loading', 0.28);
}

(async () => {
  const others = Promise.all([hiccups(), userActions(), resyncWhileLoading()]);
  others.catch(() => {}); // reported by the await below
  const w = world(), { ctx, soundV, watchV, log, osd } = w;
  const lag = () => lagOf(w), near = (...a) => nearOf(w, ...a), doc = w.doc, tabListener = w.tabListener;
  w.start();
  await sleep(1500);
  assert(!soundV.paused && !watchV.paused, 'both playing');
  near('start', 0.3);
  assert.strictEqual(soundV.rate, 1, 'sound rate untouched');

  watchV.shift(0.15); // picture runs ahead
  await sleep(2500);
  near('drift corrected', 0.3);
  assert(Math.abs(watchV.rate - 1) < 0.03, `rate back near 1 (${watchV.rate})`);

  const preps = log.filter(t => t === 's-prepare').length;
  soundV.readyState = 2; // sound tab buffers
  await sleep(400);
  assert(watchV.paused, 'picture freezes while the sound buffers');
  soundV.readyState = 4;
  await sleep(1200);
  assert(log.filter(t => t === 's-prepare').length > preps, 'restarted');
  near('after stall', 0.3);

  watchV.pause(); // user pauses
  await sleep(100);
  assert(soundV.paused, 'pause copied to sound');
  watchV.play(); // user resumes
  await sleep(1200);
  near('after resume', 0.3);

  watchV.currentTime = 50; // user seeks
  await sleep(1500);
  assert(watchV.currentTime > 50 && watchV.currentTime < 52, `seek kept (${watchV.currentTime})`);
  near('after seek', 0.3);

  ctx.delayMs = 350; // Alt+] in pair mode
  await sleep(3000);
  near('delay change', 0.35);

  ctx.needMeasure = true; // speaker changed: pause, measure (fake 280 ms), restart
  await sleep(400);
  assert(watchV.paused && soundV.paused, 'both paused while measuring');
  await sleep(2500);
  assert.strictEqual(ctx.delayMs, 280);
  near('after measuring', 0.28);

  soundV.ad = true; // YouTube ad starts in the sound tab: source swap, then the player re-plays it
  soundV.dispatchEvent(new Event('emptied'));
  soundV.pause();
  soundV.play();
  await sleep(800);
  assert(watchV.paused && !soundV.paused, 'picture holds while the sound tab plays its ad');
  soundV.ad = false;
  await sleep(1500);
  near('after ad', 0.28);

  watchV.pause(); // Alt+S while paused: measures, stays paused
  await sleep(100);
  tabListener({ type: 'pair-resync' }, {}, () => {});
  await sleep(1000);
  assert(watchV.paused && soundV.paused, 'still paused after measuring');
  watchV.play();
  await sleep(1200);
  near('play after paused measure', 0.28);

  watchV.volume = 0.4; // watch tab's volume/mute is the remote for the sound tab
  watchV.dispatchEvent(new Event('volumechange'));
  await sleep(50);
  assert.strictEqual(soundV.volume, 0.4, 'volume copied to sound');
  watchV.muted = true;
  watchV.dispatchEvent(new Event('volumechange'));
  await sleep(50);
  assert.strictEqual(soundV.muted, true, 'mute copied to sound');
  watchV.muted = false;
  watchV.dispatchEvent(new Event('volumechange'));
  await sleep(50);
  assert.strictEqual(soundV.muted, false, 'unmute copied to sound');
  soundV.volume = 1; // the site resets it; the next restart puts it back
  watchV.currentTime = 60;
  await sleep(1500);
  assert.strictEqual(soundV.volume, 0.4, 'volume re-applied on restart');

  doc.hidden = true; // hidden watch tab: throttled timers, so no steering and no restart
  const hp = log.filter(t => t === 's-prepare').length;
  watchV.shift(1.5);
  await sleep(1000);
  assert.strictEqual(log.filter(t => t === 's-prepare').length, hp, 'no restart while hidden');
  assert.strictEqual(watchV.rate, 1, 'no nudging while hidden');
  doc.hidden = false;
  await sleep(1500);
  assert(log.filter(t => t === 's-prepare').length > hp, 'resynced once visible');
  near('after hidden', ctx.delayMs / 1000);

  assert.strictEqual(w.ended, null, `no failure (${w.ended})`);
  await others;
  console.log('ok', 'lag', lag().toFixed(3), 'last readout:', osd[osd.length - 1]);
  process.exit(0);
})().catch(e => { console.error(e.message); process.exit(1); });
