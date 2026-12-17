// node test/sw-pair.test.js — runs sw.js against a stubbed chrome and checks when
// the watch tab is brought back to the front (only on a matching sound-ready).
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const store = { pair: { watch: 1, sound: 2, ep: 'cr:A', soundEp: null, shown: false } };
const updates = [];
let onMessage, onUpdated;
const ev = f => ({ addListener: f });
const chrome = {
  offscreen: { hasDocument: async () => true },
  storage: {
    local: { get: async d => d, set: async () => {} },
    session: {
      get: async () => ({ pair: store.pair && JSON.parse(JSON.stringify(store.pair)) }),
      set: async o => Object.assign(store, JSON.parse(JSON.stringify(o))),
      remove: async () => { store.pair = null; },
    },
    onChanged: ev(() => {}),
  },
  runtime: { onMessage: ev(f => (onMessage = f)) },
  tabs: {
    onUpdated: ev(f => (onUpdated = f)), onRemoved: ev(() => {}),
    update: async (id, o) => { updates.push({ id, ...o }); },
    sendMessage: async () => {}, remove: async () => {},
  },
};
vm.runInContext(fs.readFileSync(path.join(__dirname, '../sw.js'), 'utf8'), vm.createContext({ chrome, console, setTimeout, clearTimeout, Promise, URL }));

const msg = (type, tab) => new Promise(r => { onMessage({ type }, { tab }, r); });
const activated = () => updates.filter(u => u.active && u.id === 1);
const url = id => `https://www.crunchyroll.com/watch/${id}/x`;

(async () => {
  await onUpdated(2, { status: 'complete' }); // document load: the player isn't there yet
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
  console.log('ok');
  process.exit(0);
})().catch(e => { console.error(e.message); process.exit(1); });
