'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const A = require('../lib/advisor');
const { resolveDevice } = require('../lib/presets');

const rep = (v, n) => Array.from({ length: n }, () => v);
const dryer = (o = {}) => resolveDevice({ name: 'Tumbler', type: 'dryer', ...o });
const washer = (o = {}) => resolveDevice({ name: 'Waschmaschine', type: 'washer', ...o });

test('no data -> no suggestions', () => {
    assert.deepEqual(A.advise(washer(), A.emptyData()), {});
    assert.deepEqual(A.advise(washer(), undefined), {});
    assert.equal(A.describe({}), '');
});

test('too few samples -> no suggestions', () => {
    const d = { ...A.emptyData(), idle: rep(1.5, 5), finished: rep(3.8, 5), pauses: [600000], durations: [60000] };
    assert.deepEqual(A.advise(dryer(), d), {});
});

test('Aus unter: tumbler off at 1.53 W is counted as finished when Aus unter is 0.8 W', () => {
    // live case: finished 3.8 W, switched off 1.53 W (stays "finished" because 1.53 > 0.8)
    const d = { ...A.emptyData(), idle: rep(1.5, 30), finished: [...rep(3.8, 20), ...rep(1.53, 15)] };
    const s = A.advise(dryer({ standbyPower: 0.8 }), d);
    assert.ok(s.standbyPower);
    assert.ok(s.standbyPower.value > 1.6 && s.standbyPower.value < 3.8, `value ${s.standbyPower.value}`);
    // already between the two levels -> no suggestion
    assert.equal(A.advise(dryer({ standbyPower: 2.5 }), d).standbyPower, undefined);
});

test('Aus unter: levels too close -> no suggestion', () => {
    const d = { ...A.emptyData(), idle: rep(1.1, 30), finished: rep(1.2, 30) };
    assert.equal(A.advise(washer(), d).standbyPower, undefined);
});

test('Ende bestätigen: longest pause too close -> longer value; much too long -> shorter value', () => {
    const d = { ...A.emptyData(), pauses: [200000, 460000, 300000] };
    const s = A.advise(dryer({ endDelay: 300 }), d);
    assert.equal(s.endDelay.value, 660); // 460*1.3+60 = 658 -> 660
    assert.match(s.endDelay.reason, /: 460 s$/);
    // fitting value -> nothing
    assert.equal(A.advise(dryer({ endDelay: 660 }), d).endDelay, undefined);
    // tiny pauses, 30 min delay -> suggest shorter
    const s2 = A.advise(washer({ endDelay: 1800 }), { ...A.emptyData(), pauses: [60000, 30000, 90000] });
    assert.equal(s2.endDelay.value, 180);
    assert.match(s2.endDelay.reason, /unnötig spät/);
    // never below 120 s
    const s3 = A.advise(washer({ endDelay: 900 }), { ...A.emptyData(), pauses: [0, 0, 0] });
    assert.equal(s3.endDelay.value, 120);
});

test('Ende unter: level after end close to the threshold', () => {
    const d = { ...A.emptyData(), finished: rep(3.8, 20) };
    const s = A.advise(washer({ endPower: 4 }), d);
    assert.equal(s.endPower.value, 5.8);
    assert.equal(A.advise(dryer(), d).endPower, undefined); // 15 W is fine
});

test('Start ab / Start bestätigen / Neustart / Mindestlaufzeit', () => {
    const d = {
        ...A.emptyData(),
        idle: [...rep(1, 40), ...rep(9, 10)],
        spikesIdle: [10000, 25000, 28000],
        spikesFinished: [120000, 140000, 90000],
        durations: [40 * 60000, 35 * 60000, 50 * 60000],
    };
    const s = A.advise(washer(), d);
    assert.equal(s.startPower.value, 16); // 9*1.5+2 = 15.5 -> 16
    assert.equal(s.startDelay.value, 60); // 28*1.5+10 = 52 -> 60
    assert.equal(s.restartDelay.value, 230); // 140*1.5+15 = 225 -> 230
    assert.equal(s.minRunTime, undefined); // 300 s < 0.6 * 35 min
    const s2 = A.advise(washer({ minRunTime: 1800 }), d);
    assert.equal(s2.minRunTime.value, 840); // 35 min * 0.4 = 14 min
});

test('helpers: describe, hint, applyToRow, push, normalizeData', () => {
    const s = { endDelay: { value: 660, current: 300, reason: 'x' } };
    assert.equal(A.describe(s), 'Ende bestätigen nach: 660 s statt 300 s (x)');
    assert.equal(A.hint(s, 'endDelay'), '💡 Vorschlag: 660 s (x)');
    assert.equal(A.hint(s, 'startPower'), '');
    assert.deepEqual(A.applyToRow({ name: 'T', endDelay: '', startPower: 50 }, s), { name: 'T', endDelay: 660, startPower: 50 });
    const l = [];
    for (let i = 0; i < 5; i++) {
        A.push(l, i, 3);
    }
    assert.deepEqual(l, [2, 3, 4]);
    assert.deepEqual(A.normalizeData({ idle: [1, 'x', 2], pauses: 'bad' }).idle, [1, 2]);
    assert.deepEqual(A.normalizeData({ pauses: 'bad' }).pauses, []);
});

test('fieldInfo: default of the device type, plus suggestion', () => {
    assert.equal(A.fieldInfo('washer', 'startPower', null), 'Standard: 10');
    assert.equal(A.fieldInfo('dryer', 'startPower', {}), 'Standard: 60');
    assert.equal(A.fieldInfo('nonsense', 'startPower', null), 'Standard: 20');
    assert.equal(A.fieldInfo('washer', 'minRunTime', null), 'Standard: 300 – kürzere Läufe werden ignoriert');
    assert.equal(A.fieldInfo('dryer', 'endDelay', { endDelay: { value: 660, reason: 'x' } }), 'Standard: 300 · 💡 Vorschlag: 660 s (x)');
    assert.equal(A.fieldInfo('washer', 'foo', null), '');
});

// Tumbler data from a real installation (3 runs, no pauses, ~3.7 W after the end)
const dryerData = () => ({
    ...A.emptyData(),
    idle: [...rep(0, 286), ...rep(3.87, 14)],
    finished: [3.8, 3.75, 4.88, 3.32, 4.29, 3.98, ...rep(3.7, 57)],
    pauses: [0, 0, 0],
    durations: [4099791, 6341216, 4704862],
});

test('ranges: sensible span per field, lower end never the raw measurement', () => {
    const r = A.ranges(dryer({ standbyPower: 2.5 }), dryerData());
    assert.deepEqual(r.endPower, { lo: 9, hi: 59, runs: 3 });
    assert.deepEqual(r.startPower, { lo: 16, runs: 3 });
    assert.deepEqual(r.endDelay, { lo: 120, hi: 420, runs: 3 });
    assert.deepEqual(r.minRunTime, { hi: 2400, runs: 3 });
    assert.equal(r.standbyPower.lo, 0.1);
    assert.ok(r.standbyPower.hi < 3.32, 'below the lowest readings after the end');
    assert.ok(r.startDelay.note && r.restartDelay.note);
});

test('ranges: wait while runs or readings are missing', () => {
    const r = A.ranges(dryer(), { ...dryerData(), pauses: [0], durations: [4099791] });
    for (const k of A.KEYS) {
        assert.equal(r[k].wait, true, k);
    }
    const r2 = A.ranges(dryer(), { ...dryerData(), finished: [3.7] });
    assert.deepEqual(r2.endPower, { wait: true, runs: 3 });
});

test('ranges: appliance that drops to 0 W right after the end never collects readings – any value fits', () => {
    // washer on a Shelly: 6 runs, 0 W while idle, "finished" ends within a minute, 5 readings of 0 W in total
    const data = { ...A.emptyData(), idle: rep(0, 300), finished: rep(0, 5), pauses: rep(0, 6), durations: rep(7_500_000, 6) };
    const r = A.ranges({ standbyPower: 10, startPower: 10, endPower: 4 }, data);
    assert.equal(r.endPower.note, 'Gerät geht nach dem Ende direkt aus, jeder Wert passt');
    assert.equal(r.standbyPower.note, r.endPower.note);
    assert.equal(A.fieldInfo('washer', 'endPower', {}, null, r, 4), 'Standard: 4 · ✅ passt (6 Läufe, Gerät geht nach dem Ende direkt aus, jeder Wert passt)');
    // no readings at all (off within the first minute) counts the same; below 3 runs still waits
    assert.ok(A.ranges({ standbyPower: 10, startPower: 10, endPower: 4 }, { ...data, finished: [] }).endPower.note);
    assert.deepEqual(A.ranges({ standbyPower: 10, startPower: 10, endPower: 4 }, { ...data, durations: rep(7_500_000, 2) }).endPower, { wait: true, runs: 2 });
    // readings above standby after the end (dryer with anti-crease) take the normal path
    assert.equal(A.ranges(dryer({ standbyPower: 2.5 }), dryerData()).endPower.note, undefined);
});

test('fieldInfo: ✅ inside the range, ℹ️ outside, ⏳ without data, suggestion first', () => {
    const r = A.ranges(dryer({ standbyPower: 2.5 }), dryerData());
    assert.equal(A.fieldInfo('dryer', 'endPower', {}, null, r, 15), 'Standard: 15 · ✅ passt (3 Läufe, sinnvoll 9–59 W)');
    assert.equal(A.fieldInfo('dryer', 'endPower', {}, null, r, 6), 'Standard: 15 · ℹ️ sinnvoll 9–59 W (3 Läufe)');
    assert.equal(A.fieldInfo('dryer', 'endPower', {}, null, r), 'Standard: 15 · ✅ passt (3 Läufe, sinnvoll 9–59 W)', 'empty field = default');
    assert.equal(A.fieldInfo('dryer', 'endDelay', {}, null, r, 300), 'Standard: 300 · ✅ passt (3 Läufe, sinnvoll 120–420 s)');
    assert.equal(A.fieldInfo('dryer', 'startPower', {}, null, r, 60), 'Standard: 60 · ✅ passt (3 Läufe, sinnvoll ab 16 W)');
    assert.equal(A.fieldInfo('dryer', 'restartDelay', {}, null, r, 150), 'Standard: 150 – im Status Fertig (Knitterschutz) · ✅ passt (3 Läufe, kaum Bewegungen nach dem Ende gemessen)');
    const w = A.ranges(dryer(), { ...dryerData(), durations: [4099791] });
    assert.equal(A.fieldInfo('dryer', 'minRunTime', {}, null, w, 600), 'Standard: 600 – kürzere Läufe werden ignoriert · ⏳ noch zu wenig Daten (1 von 3 Läufen)');
    // a suggestion or a learning-run match wins over the range
    assert.equal(A.fieldInfo('dryer', 'endDelay', { endDelay: { value: 660, reason: 'x' } }, null, r, 300), 'Standard: 300 · 💡 Vorschlag: 660 s (x)');
    assert.match(A.fieldInfo('dryer', 'endPower', {}, { endPower: 'y' }, r, 15), /✅ Lernlauf/);
});

test('ranges: washer with a low end threshold keeps the safe minimum, no push to a higher value', () => {
    const cfg = washer({ startPower: 8, endDelay: 420 });
    const d = {
        ...A.emptyData(),
        idle: [...rep(0, 285), ...rep(0.28, 15)],
        finished: [1.06, 1.06, 0.18, ...rep(1.08, 29), 0.57, ...rep(3.18, 21), 0, 1.04, 1.04, 1.04, 0.59, 0.25],
        pauses: [195717, 220758, 48269, 743188, 70442],
        durations: [6678873, 5263182, 1148951, 2854272, 8544406],
    };
    assert.equal(A.fieldInfo('washer', 'endPower', {}, null, A.ranges(cfg, d), 4), 'Standard: 4 · ✅ passt (5 Läufe, sinnvoll 4–7.9 W)');
    // single readings while switching off (0.2-0.6 W) must not push "Aus unter" below the usual 1.1 W after the end
    assert.equal(A.fieldInfo('washer', 'standbyPower', {}, null, A.ranges(cfg, d), 0.8), 'Standard: 0.8 · ✅ passt (5 Läufe, sinnvoll 0.1–0.8 W)');
    // live data: standby draw 0.2-0.3 W, about 1 W after the end
    const live = {
        ...d,
        idle: [0.98, 1.0, ...rep(0.18, 267), 3.18, ...rep(0.28, 30)],
        finished: [0, ...rep(0.98, 64), 0.2, 0.24, ...rep(1.08, 40), 0.57, 0.59, ...rep(3.18, 21), 0.25],
    };
    assert.equal(A.fieldInfo('washer', 'standbyPower', {}, null, A.ranges(cfg, live), 0.8), 'Standard: 0.8 · ✅ passt (5 Läufe, sinnvoll 0.2–0.8 W)');
    // times in seconds, like the field
    assert.equal(A.fieldInfo('washer', 'minRunTime', {}, null, A.ranges(cfg, d), 300), 'Standard: 300 – kürzere Läufe werden ignoriert · ✅ passt (5 Läufe, sinnvoll bis 660 s)');
});
