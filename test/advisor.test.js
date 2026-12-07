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
    assert.match(s.endDelay.reason, /7:40 min/);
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
