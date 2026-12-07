'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const L = require('../lib/learn');

const MIN = 60_000;

/** off 0.2 W -> on 1.0 W -> washer with a 5 min pause -> finished 1.2 W with one crease turn -> off */
function washerRecording() {
    const t0 = 1_000_000;
    const rec = L.startRecording(t0, 0.2);
    const pts = [
        [2, 1.0], // switched on
        [4, 30], // short spike before the program (40 s)
        [4 + 40 / 60, 1.0],
        [6, 2000], // program
        [25, 150],
        [35, 2.5], // pause 5 min
        [40, 200],
        [80, 500],
        [90, 1.2], // end
        [100, 60], // anti-crease turn 50 s
        [100 + 50 / 60, 1.2],
        [110, 0.2], // switched off
    ];
    for (const [m, w] of pts) {
        assert.ok(L.addPoint(rec, t0 + m * MIN, w));
    }
    return { rec, endTs: t0 + 112 * MIN };
}

test('learn: evaluate a washer cycle', () => {
    const { rec, endTs } = washerRecording();
    const m = L.evaluate(rec, endTs);
    assert.equal(m.error, undefined);
    assert.equal(m.durationS, 84 * 60);
    assert.equal(m.maxW, 2000);
    assert.equal(m.off, 0.2);
    assert.equal(m.on, 1);
    assert.equal(m.fin, 1.2);
    assert.equal(m.idleHigh, 1);
    assert.equal(m.maxPauseS, 300);
    assert.equal(m.maxSpikeS, 40);
    assert.equal(m.maxCreaseS, 50);
});

test('learn: advise against settings, matches marked', () => {
    const { rec, endTs } = washerRecording();
    const m = L.evaluate(rec, endTs);
    const cfg = { startPower: 10, startDelay: 30, endPower: 4, endDelay: 420, standbyPower: 0.8, minRunTime: 300, restartDelay: 30 };
    const a = L.advise(m, cfg);
    assert.equal(a.endDelay.value, 450); // 300 * 1.3 + 60
    assert.equal(a.endDelay.match, true); // 420 s is long enough
    assert.equal(a.standbyPower.value, 0.6);
    assert.equal(a.standbyPower.match, true); // 0.8 between 0.2 and 1.0
    assert.equal(a.startDelay.value, 70); // spike 40 s * 1.5 + 10
    assert.equal(a.startDelay.match, false); // 30 s < 48 s
    assert.equal(a.restartDelay.value, 90);
    assert.equal(a.restartDelay.match, false);
    assert.equal(a.startPower.match, true);
    assert.equal(a.endPower.match, true);
    assert.equal(a.minRunTime.match, true);
    // nothing recorded / no program
    assert.ok(L.evaluate(L.startRecording(0, NaN), 10).error);
    const idle = L.startRecording(0, 1);
    L.addPoint(idle, 60_000, 3);
    assert.match(L.evaluate(idle, 120_000).error, /Kein Programm/);
    assert.deepEqual(L.advise({ error: 'x' }, cfg), {});
});

test('learn: recording keeps only changes and is bounded', () => {
    const rec = L.startRecording(0, 1);
    assert.ok(L.addPoint(rec, 10, 1));
    assert.equal(rec.points.length, 1);
    let ok = true;
    for (let i = 1; ok; i++) {
        ok = L.addPoint(rec, i * 1000, i % 2 ? 5 : 6);
    }
    assert.equal(rec.points.length, L.MAX_POINTS);
});
