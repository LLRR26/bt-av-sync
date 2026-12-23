// node test/find-chirp.test.js — chirp detection must find a buried, quieter,
// polarity-flipped chirp at the exact sample, and must score plain noise low.
// Also: which mic is picked, taps matched to beeps, and a stopped audio clock.
const assert = require('assert');
const { makeChirp, findChirp, median, pickMic, matchTap, waitForClock } = require('../measure.js');

const rate = 48000;
const chirp = makeChirp(rate);
let seed = 1;
const noise = () => ((seed = (seed * 16807) % 2147483647) / 2147483647 - 0.5) * 0.4;

const rec = new Float32Array(rate * 2).map(noise);
const at = 1000 + 11117; // search starts at 1000; true lag 11117 samples ≈ 231.6 ms
chirp.forEach((v, i) => (rec[at + i] += -0.3 * v));

const hit = findChirp(rec, chirp, 1000, Math.round(1.2 * rate));
assert.strictEqual(hit.lag, 11117);
assert(hit.score > 0.3, `score ${hit.score}`);

const quiet = findChirp(new Float32Array(rate * 2).map(noise), chirp, 1000, Math.round(1.2 * rate));
assert(quiet.score < 0.1, `noise scored ${quiet.score}`);

assert.strictEqual(median([5, 1, 3]), 3);
assert.strictEqual(median([4, 1, 3, 2]), 2.5);
const mic = (deviceId, label, groupId) => ({ kind: 'audioinput', deviceId, label, groupId });
const headset = [mic('default', 'Default - Headset (XM4) (Bluetooth)', 'b'), mic('h', 'Headset (XM4) (Bluetooth)', 'b')];
const laptop = mic('l', 'Microphone Array (Realtek)', 'l'), cable = mic('v', 'CABLE Output (VB-Audio Virtual Cable)', 'v');
assert.strictEqual(pickMic([...headset, cable, laptop]), 'l', 'laptop mic instead of the headset');
assert.strictEqual(pickMic([...headset, cable]), null, 'nothing usable');
assert.strictEqual(pickMic([mic('default', 'Default - Microphone Array', 'l'), laptop, headset[1]]), undefined, 'default is fine');
assert.strictEqual(pickMic([...headset, laptop], 'h'), 'h', 'user choice wins');
assert.strictEqual(pickMic([...headset, laptop], 'gone'), 'l', 'unplugged choice ignored');

const beeps = [0, 2000, 4000];
assert.deepStrictEqual(matchTap(2600, beeps), { k: 1, late: 600 });
assert.deepStrictEqual(matchTap(3500, beeps), { k: 1, late: 1500 });
assert.deepStrictEqual(matchTap(3950, beeps), { k: 2, late: -50 });
assert.strictEqual(matchTap(9000, beeps), null);

assert.rejects(waitForClock({ currentTime: 1 }, 1.1), /audio stopped/).then(() => console.log('ok: stopped clock'));
console.log('ok', hit, 'noise', quiet.score.toFixed(3));
