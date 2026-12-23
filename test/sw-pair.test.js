// node test/sw-pair.test.js — runs sw.js against a stubbed chrome and checks when
// the watch tab is brought back to the front (only on a matching sound-ready), when the
// load timeout may end the pair, and what happens when either tab goes elsewhere.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const store = { pair: { watch: 1, sound: 2, ep: 'cr:A', soundEp: null, shown: false } };
const updates = [];
const local = {}, timers = new Map();
let onMessage, onUpdated, onStorage, timerId = 0;
// Timers fire only when the test says so.
const setTimeout = (f, ms) => { timers.set(++timerId, { f, ms }); return timerId; };
const clearTimeout = id => timers.delete(id);
const ev = f => ({ addListener: f });
const chrome = {
  offscreen: { hasDocument: async () => true },
  storage: {
    local: { get: async d => ({ ...d, ...local }), set: async o => { Object.assign(local, o); } },
    session: {
      get: async () => ({ pair: store.pair && JSON.parse(JSON.stringify(store.pair)) }),
      set: async o => Object.assign(store, JSON.parse(JSON.stringify(o))),
      remove: async () => { store.pair = null; },
    },
    onChanged: ev(f => (onStorage = f)),
  },
  runtime: { onMessage: ev(f => (onMessage = f)), sendMessage: async () => ({ error: 'no chirps.' }) },
  tabs: {
    onUpdated: ev(f => (onUpdated = f)), onRemoved: ev(() => {}),
    update: async (id, o) => { updates.push({ id, ...o }); },
    sendMessage: async () => {}, remove: async () => {},
  },
};
vm.runInContext(fs.readFileSync(path.join(__dirname, '../sw.js'), 'utf8'), vm.createContext({ chrome, console, setTimeout, clearTimeout, Promise, URL }));

const msg = (type, tab, more) => new Promise(r => { onMessage({ type, ...more }, { tab }, r); });
const tick = () => new Promise(r => setImmediate(r));
const activated = () => updates.filter(u => u.active && u.id === 1);
const url = id => `https://www.crunchyroll.com/watch/${id}/x`;

(async () => {
  await onUpdated(2, { status: 'complete' }, { url: url('A') }); // document load: the player isn't there yet
  assert.strictEqual(activated().length, 0, 'complete does not show the watch tab');

  await msg('sound-ready', { id: 2, url: url('B') }); // sound tab still on another episode
  assert.strictEqual(activated().length, 0, 'wrong episode does not show the watch tab');
  assert.strictEqual(store.pair.shown, false);

  await msg('sound-ready', { id: 9, url: url('A') }); // not the sound tab
  assert.strictEqual(activated().length, 0, 'other tab ignored');

  await msg('sound-ready', { id: 2, url: url('A') });
  assert.strictEqual(activated().length, 1, 'sound-ready shows the watch tab');
  assert(updates.some(u => u.id === 2 && u.muted === false), 'sound tab unmuted');
  assert.strictEqual(store.pair.shown, true);

  await msg('sound-ready', { id: 2, url: url('A') });
  assert.strictEqual(activated().length, 1, 'only once');

  await msg('sound-blocked', { id: 2 }); // autoplay refused: sound tab comes forward again
  assert(updates.some(u => u.id === 2 && u.active), 'sound tab brought forward');
  assert.strictEqual(store.pair.shown, false);

  // Blocked: no timeout however long the click takes. Then the click answers the waiting watch tab.
  Object.assign(store.pair, { soundEp: null });
  let answer = msg('pair-wait-sound', { id: 1 });
  await tick();
  assert.strictEqual(timers.size, 0, 'no timeout while the user has to click');
  await msg('sound-ready', { id: 2, url: url('A') });
  assert.strictEqual(await answer, true);

  // A new episode during a slow load gets one fresh timer, not the old one.
  store.pair.soundEp = null;
  answer = msg('pair-wait-sound', { id: 1 });
  await tick();
  const [old] = timers.keys();
  await onUpdated(1, { url: url('B') }, { url: url('B') });
  assert(!timers.has(old) && timers.size === 1, 'timer restarted for the new episode');
  await msg('sound-ready', { id: 2, url: url('B') });
  assert.strictEqual(await answer, true);
  assert.strictEqual(timers.size, 0);

  // The sound tab autoplays on to C: muted, and reloaded with B when it's next needed.
  updates.length = 0;
  await onUpdated(2, { url: url('C') }, { url: url('C') });
  assert.deepStrictEqual(updates, [{ id: 2, muted: true }]);
  assert.strictEqual(await msg('to-sound', { id: 1 }, { msg: { type: 's-prepare' } }), 'reload');
  answer = msg('pair-wait-sound', { id: 1 });
  await tick();
  assert.strictEqual(updates.at(-1).url, url('B'), 'sound tab brought back');
  await msg('sound-ready', { id: 2, url: url('B') });
  assert.strictEqual(await answer, true);

  // Alt+T on some other page leaves the pair alone; a navigation still under way does too.
  await msg('pair-toggle', { id: 9, url: 'https://example.com/' });
  await onUpdated(1, { status: 'loading' }, { url: url('B') });
  assert(store.pair, 'pair kept');
  await onUpdated(1, { status: 'loading' }, { id: 1 }); // left for a site we may not see
  assert.strictEqual(store.pair, null, 'leaving the site ends the pair');

  store.pair = { watch: 1, sound: 2, ep: 'cr:A', soundEp: 'cr:A', shown: true };
  await onStorage({ enabled: { newValue: false } });
  await tick();
  assert.strictEqual(store.pair, null, 'switching off ends the pair');

  // Speakers: a new one starts from the default, a known one from its own delay.
  Object.assign(local, { speaker: 'BT', speakers: { BT: 350 }, delayMs: 350 });
  await msg('speaker', undefined, { name: 'Laptop' });
  assert.strictEqual(local.delayMs, 200);
  await msg('speaker', undefined, { name: 'BT' });
  assert.strictEqual(local.delayMs, 350);
  await msg('measure-now', { id: 1 });
  assert(/no chirps\. Not measured, using 350 ms/.test(local.notice.text), local.notice.text);
  Object.assign(local, { speaker: '', speakers: {}, delayMs: 270 });
  await msg('speaker', undefined, { name: 'BT' });
  assert.strictEqual(local.delayMs, 270, 'a delay tuned before mic access is kept');
  console.log('ok');
  process.exit(0);
})().catch(e => { console.error(e.message); process.exit(1); });
