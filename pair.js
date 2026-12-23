'use strict';
// Two-tab sync for Crunchyroll (where DRM blocks frame-delay) and YouTube.
// A pinned "sound" tab plays the video for audio while this muted "watch" tab
// plays the same video delayMs behind it. sw.js pairs the tabs, follows the
// next episode and relays messages; this script runs in both tabs and takes
// whichever role sw.js assigns.
// Loaded after content.js, whose `players`, `delayMs`, `readout` and `needMeasure` it uses.

// After an extension reload this old script is cut off and chrome.* throws synchronously.
const send = msg => {
  if (orphaned()) return Promise.resolve(null);
  try { return chrome.runtime.sendMessage(msg).catch(() => null); } catch { return Promise.resolve(null); }
};
const toSound = msg => send({ type: 'to-sound', msg });
const clock = () => Date.now(); // system clock: the same in every tab (performance.timeOrigin drifts per tab)
const sleep = ms => new Promise(r => setTimeout(r, ms));
// YouTube marks its player while an ad plays; never true on Crunchyroll.
const adShowing = v => !!v.closest?.('.ad-showing');

// The main video: the biggest one in this frame (skips small previews).
function mainVideo() {
  let best = null, area = -1;
  for (const p of players) {
    const a = p.video.offsetWidth * p.video.offsetHeight;
    if (p.video.isConnected && a > area) { best = p; area = a; }
  }
  return best;
}

// Resolves true once `v` can play from where it's parked, false after `ms`.
function ready(v, ms = 15000) {
  return new Promise(resolve => {
    const check = () => { if (!v.seeking && v.readyState >= 3) done(true); };
    const done = ok => {
      clearTimeout(timer);
      v.removeEventListener('canplay', check);
      v.removeEventListener('seeked', check);
      resolve(ok);
    };
    const timer = setTimeout(() => done(false), ms);
    v.addEventListener('canplay', check);
    v.addEventListener('seeked', check);
    check();
  });
}

// ---- Sound tab: the timing master. Plays only when told, at the speed chosen in the watch tab.
let sound = null;

function becomeSound(p) {
  p.paired = true; // also when content.js made a new player for the same, re-inserted video
  if (sound?.v === p.video) return;
  const v = p.video;
  sound = { v, allow: false, primed: false };
  v.addEventListener('play', () => { if (sound?.v === v && !sound.allow) v.pause(); }); // no autoplay
  // Its own "up next" must not play: the watch tab decides what comes next.
  for (const ev of ['ended', 'emptied']) v.addEventListener(ev, () => { if (sound?.v === v) sound.allow = false; });
  // Source swaps raise transient errors; only a lasting one ends the pair.
  v.addEventListener('error', async () => {
    await sleep(3000);
    if (sound?.v === v && v.error) send({ type: 'pair-fail', text: "Two-tab sync off: the sound tab couldn't play (another stream in use?)" });
  });
  if (!v.paused) v.pause();
  prime(p);
}

// Gets the sound tab's media really playable, then tells sw.js (which only then
// shows the watch tab). A fresh tab may be refused autoplay until the user clicks it.
async function prime(p) {
  const v = p.video;
  const live = () => sound?.v === v && !orphaned() && v.isConnected;
  let blocked = false;
  while (live()) {
    sound.allow = true;
    try {
      await v.play();
      if (!live()) return;
      if (!adShowing(v)) { // an ad is left playing; the 'ad' flow in the watch tab handles it
        sound.allow = false;
        v.pause();
        if (!await ready(v)) continue;
        if (!live()) return;
      }
      sound.primed = true;
      return send({ type: 'sound-ready' });
    } catch (e) {
      if (e?.name === 'NotAllowedError' && !blocked) {
        blocked = true;
        p.osd('Two-tab sync: click the video once to allow sound', 30000);
        send({ type: 'sound-blocked' });
      }
      await sleep(500);
    }
  }
}

async function soundCmd(msg) {
  const v = sound.v;
  switch (msg.type) {
    case 's-state':
      return { t: v.currentTime, at: clock(), rate: v.playbackRate, paused: v.paused, ended: v.ended, stalled: v.readyState < 3, ad: adShowing(v) };
    case 's-pause':
      sound.allow = false;
      v.pause();
      return true;
    case 's-prepare':
      if (adShowing(v)) { // the ad has to play out before the video can be parked
        sound.allow = true;
        v.play().catch(() => {});
        return 'ad';
      }
      sound.allow = false;
      v.pause();
      if (msg.rate) v.playbackRate = msg.rate;
      if (Math.abs(v.currentTime - msg.t) > 0.02) v.currentTime = msg.t;
      return ready(v);
    case 's-rate':
      v.playbackRate = msg.rate;
      return true;
    case 's-volume':
      v.volume = msg.volume;
      v.muted = msg.muted;
      return true;
    case 's-play':
      sound.allow = true;
      await v.play();
      return true;
  }
}

// ---- Watch tab: follows the sound tab delayMs behind by nudging its own rate.
let ctl = null;

function becomeWatch(p) {
  if (ctl?.video === p.video) return ctl.adopt(p);
  ctl?.stop();
  ctl = makeController(p);
  ctl.start();
}

function makeController(p) {
  const v = p.video;
  const ac = new AbortController();
  const on = (ev, f) => v.addEventListener(ev, f, { signal: ac.signal });
  // `want` is what we're steering toward:
  //   waiting  - for the sound tab or a measurement; the picture stays paused
  //   starting - parking both tabs and starting them (startAt)
  //   playing / paused / ended - following the user
  //   ad       - a YouTube ad is playing in one tab; the other waits
  // Media events that disagree with `want` came from the user or the player, never from us.
  let want = 'waiting', gen = 0, ownSeek = null, loop = 0, busy = false, measuring = false, restarts = [];
  p.paired = true;

  // `speed` is what the user picked; the actual rate is nudged around it. A rate
  // we didn't set (`ownRate`) is the user picking a new speed: the sound tab gets it too.
  let speed = v.playbackRate, ownRate = speed;
  const setRate = r => { v.playbackRate = ownRate = r; };
  const userSpeed = () => {
    if (want === 'ad' || adShowing(v) || v.playbackRate === ownRate) return false;
    speed = ownRate = v.playbackRate;
    toSound({ type: 's-rate', rate: speed });
    return true;
  };
  on('ratechange', userSpeed);
  on('emptied', () => (ownRate = v.playbackRate)); // loading a new source resets the rate; not the user

  // This tab is tab-muted, so its player volume/mute acts as the remote for the sound tab.
  const sendVolume = () => toSound({ type: 's-volume', volume: v.volume, muted: v.muted });
  on('volumechange', sendVolume);

  const fail = text => { c.stop(); send({ type: 'pair-fail', text }); };

  // Freeze both tabs, park the picture at x and the sound delayMs further on, then
  // start them together: by the time that sound leaves the speaker the picture has
  // reached it. `status` shows on the video until both are playing in sync.
  async function startAt(x, status = 'syncing…') {
    if (adShowing(v)) return enterAd(false);
    const g = ++gen;
    const retry = async why => { await sleep(1000); if (g === gen) restart(why, 'resyncing…'); }; // restart's cap ends a truly broken pair
    want = 'starting';
    p.osd(`Two-tab sync: ${status}`, 30000);
    setRate(speed);
    if (!v.paused) v.pause();
    if (Math.abs(v.currentTime - x) > 0.05) { ownSeek = x; v.currentTime = x; }
    const t = Math.min(x + (delayMs / 1000) * speed, (v.duration || Infinity) - 0.1); // at the very end, play() would start over
    const [sOk, wOk] = await Promise.all([toSound({ type: 's-prepare', t, rate: speed }), ready(v)]);
    if (g !== gen) return;
    if (sOk === 'ad') return enterAd(true);
    if (sOk === 'reload') return c.start(); // the sound tab isn't on this video (yet): wait for it
    if (sOk === false) return fail('Two-tab sync off: the sound tab stopped loading');
    if (!wOk) return fail('Two-tab sync off: this tab stopped loading');
    if (sOk !== true) return retry('the sound tab keeps not answering'); // lost reply or error: try again
    sendVolume();
    const r = await toSound({ type: 's-play' });
    if (g !== gen) return;
    if (r !== true) return retry('Chrome keeps blocking the sound tab from playing');
    want = 'playing';
    v.play().catch(() => {});
    p.osd(`Two-tab sync: in sync (${delayMs} ms)`, 1500);
  }

  // Pause both, measure with the mic, then start again from here
  // (or stay paused, if the user had paused).
  async function calibrate() {
    if (measuring) return; // a second Alt+S would forget whether the user had paused
    measuring = true;
    try { await measureNow(); } finally { measuring = false; }
  }
  async function measureNow() {
    const stayPaused = want === 'paused' || want === 'ended';
    const g = ++gen;
    want = 'waiting';
    needMeasure = false; // sw.js clears the stored flag too; this stops tick() repeating it meanwhile
    setRate(speed);
    if (!v.paused) v.pause();
    await toSound({ type: 's-pause' });
    p.osd('Two-tab sync: measuring the delay… (about 5 s)', 30000);
    const ms = await send({ type: 'measure-now' });
    if (g !== gen) return;
    if (ms == null) await sleep(3000); // let the reason (shown by sw.js) be read; keeps the saved delay
    else delayMs = ms;
    if (g !== gen) return;
    if (stayPaused) want = 'paused'; // pressing play restarts both (the 'play' handler)
    else c.start(); // not startAt: the sound tab may still be loading
  }

  // One tab is playing an ad: let it play out, hold the other one.
  function enterAd(inSoundTab) {
    if (want === 'ad') return;
    ++gen;
    want = 'ad';
    setRate(1);
    p.osd('Two-tab sync: waiting for the ad to finish…', 120000);
    if (inSoundTab) v.pause();
    else {
      toSound({ type: 's-pause' });
      v.play().catch(() => {});
    }
  }

  // Restarts the loop triggers itself; too many in 30 s means something fights us.
  function restart(why, status) {
    const now = Date.now();
    restarts = restarts.filter(t => now - t < 30000);
    restarts.push(now);
    if (restarts.length > 4) return fail(`Two-tab sync off: ${why}`);
    startAt(v.currentTime, status);
  }

  async function tick() {
    if (orphaned()) return c.stop();
    if ((want !== 'playing' && want !== 'ad') || busy) return;
    if (want === 'playing' && needMeasure && !measuring) return calibrate(); // speaker changed
    busy = true;
    const s = await toSound({ type: 's-state' });
    busy = false;
    if (want !== 'playing' && want !== 'ad') return;
    if (!s || s.error) return restart('lost the sound tab', 'resyncing…');
    const ad = s.ad || adShowing(v);
    if (want === 'ad') {
      if (!ad) return startAt(v.currentTime);
      // YouTube swaps the ad in with 'emptied', which can leave it paused; ads must play out.
      if (s.ad && s.paused) toSound({ type: 's-prepare', t: s.t });
      if (adShowing(v) && v.paused) v.play().catch(() => {});
      return;
    }
    if (ad) return enterAd(s.ad);
    if (s.ended) return; // sound finishes delayMs before the picture
    if (s.paused) return restart('the site keeps pausing the sound tab', 'resyncing…');
    if (s.stalled) return restart('the sound tab keeps buffering', 'sound loading…');
    if (userSpeed()) return; // picked while we waited for the reply
    if (s.rate !== speed) toSound({ type: 's-rate', rate: speed }); // the site reset it
    const err = s.t + ((clock() - s.at - delayMs) / 1000) * s.rate - v.currentTime; // > 0: picture behind
    if (document.hidden) { setRate(s.rate); return; } // background timers are throttled; steering on them overshoots
    if (Math.abs(err) > 1) return restart(`the picture keeps drifting from the sound (${err.toFixed(1)} s off)`, 'resyncing…');
    setRate(s.rate * (Math.abs(err) < 0.02 ? 1 : 1 + Math.max(-0.1, Math.min(0.1, err))));
    if (readout) p.osd(`err ${err >= 0 ? '+' : ''}${Math.round(err * 1000)} ms · rate ${v.playbackRate.toFixed(3)} · restarts ${restarts.length}`, 1000);
  }

  on('play', () => {
    if (want === 'waiting' || want === 'starting') v.pause();
    else if (want === 'paused' || want === 'ended') startAt(v.currentTime);
  });
  on('pause', () => {
    if (want !== 'playing' || v.ended) return;
    if (adShowing(v)) return enterAd(false);
    want = 'paused';
    toSound({ type: 's-pause' });
  });
  on('seeking', () => {
    if (ownSeek !== null && Math.abs(v.currentTime - ownSeek) < 0.05) return;
    if (adShowing(v)) return;
    // paused: resume re-parks both. waiting: the start that follows uses the new spot.
    if (want === 'playing' || want === 'starting') startAt(v.currentTime);
  });
  on('seeked', () => (ownSeek = null));
  on('waiting', () => {
    if (want !== 'playing') return;
    if (adShowing(v)) return enterAd(false);
    startAt(v.currentTime, 'video loading…');
  });
  on('ended', () => {
    if (want !== 'playing' || adShowing(v)) return;
    want = 'ended';
    toSound({ type: 's-pause' });
  });

  const c = {
    video: v,
    // Pairing started, or the episode changed (sw.js is loading it in the sound tab).
    async start() {
      if (!loop) loop = setInterval(tick, 250);
      const g = ++gen;
      want = 'waiting';
      setRate(speed);
      if (!v.paused) v.pause();
      p.osd('Two-tab sync: loading the sound tab…', 30000);
      let ok = null;
      while (ok === null) {
        ok = (await send({ type: 'pair-wait-sound' })) ?? null;
        if (g !== gen) return;
        if (ok === null) { // Chrome stopped sw.js during a long wait (blocked autoplay): ask again
          await sleep(1000);
          if (g !== gen) return;
          if (orphaned()) return c.stop();
        }
      }
      if (!ok) return fail("Two-tab sync off: the sound tab didn't load");
      if (needMeasure && !measuring) calibrate();
      else startAt(v.currentTime);
    },
    calibrate,
    adopt(q) { p = q; p.paired = true; }, // same video, new player: the site re-inserted it
    stop() {
      if (ctl !== c) return;
      const resume = want === 'waiting' || want === 'starting' || want === 'playing';
      ++gen;
      want = null;
      clearInterval(loop);
      ac.abort();
      v.playbackRate = speed;
      p.paired = false;
      ctl = null;
      if (resume && v.paused) v.play().catch(() => {});
    },
  };
  return c;
}

// ---- Wiring
async function onPlayer(p) {
  // mainVideo() compares sizes, and a video still 0x0 can lose to a preview.
  while (!p.video.offsetWidth) {
    if (orphaned() || !p.video.isConnected) return;
    await sleep(500);
  }
  const role = await send({ type: 'hello' });
  if (p !== mainVideo()) return;
  if (role === 'sound') becomeSound(p);
  else if (role === 'watch') becomeWatch(p);
}
players.forEach(onPlayer); // videos content.js found before this script loaded

chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (msg.type === 'pair-start' || msg.type === 'pair-episode') {
    const p = mainVideo();
    if (!p) return; // not this frame, or the video isn't there yet (its hello will start it)
    if (ctl?.video === p.video) ctl.start();
    else becomeWatch(p);
  } else if (msg.type === 'pair-end') {
    ctl?.stop();
  } else if (msg.type === 'pair-resync') {
    ctl?.calibrate();
  } else if (msg.type?.startsWith('s-') && sound?.v.isConnected && sound.primed) { // unprimed: prime() still owns play/pause
    soundCmd(msg).then(reply, e => reply({ error: e.message }));
    return true;
  }
});
