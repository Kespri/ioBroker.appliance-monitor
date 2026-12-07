'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { FakeClock } = require('./helpers');
const { StateDetector, classify, stateLists } = require('../lib/statedetector');

const MIN = 60_000;
const HC = 'BSH.Common.EnumType.OperationState.';

function make(cfg = {}) {
    const clock = new FakeClock();
    const det = new StateDetector({ minRunTime: 300, maxPauseHours: 12, finishReset: 'auto', ...cfg }, clock);
    const ev = [];
    for (const e of ['start', 'end', 'paused', 'resumed', 'emptied', 'discard']) {
        det.on(e, i => ev.push([e, i]));
    }
    return { clock, det, ev };
}

test('classify: HomeConnect defaults, whole value or last part, own lists, numbers', () => {
    const l = stateLists({});
    assert.equal(classify(`${HC}Run`, l), 'run');
    assert.equal(classify('run', l), 'run');
    assert.equal(classify(`${HC}ActionRequired`, l), 'pause');
    assert.equal(classify(`${HC}Finished`, l), 'finished');
    assert.equal(classify(`${HC}Aborting`, l), 'abort');
    assert.equal(classify(`${HC}Ready`, l), 'off');
    assert.equal(classify(`${HC}DelayedStart`, l), 'other');
    assert.equal(classify(null, l), 'other');
    // e.g. Miele: numbers
    const m = stateLists({ stateRun: '5', stateFinished: '7', stateOff: '1, 2' });
    assert.equal(classify(5, m), 'run');
    assert.equal(classify('7', m), 'finished');
    assert.equal(classify(1, m), 'off');
    assert.equal(classify('Run', m), 'other'); // own list replaces the default
});

test('state source: start, pause, continue, finished, door opened = emptied; durations without pause', () => {
    const { clock, det, ev } = make();
    det.update(`${HC}Ready`, clock.t);
    assert.equal(det.status, 'off');
    det.update(`${HC}DelayedStart`, clock.t);
    assert.equal(det.status, 'standby');
    const t0 = clock.t;
    det.update(`${HC}Run`, t0);
    assert.equal(det.status, 'running');
    clock.advance(30 * MIN);
    det.update(`${HC}Pause`, clock.t);
    assert.equal(det.status, 'paused');
    clock.advance(10 * MIN);
    det.update(`${HC}Run`, clock.t);
    clock.advance(50 * MIN);
    assert.equal(det.elapsed(), 80 * MIN);
    det.update(`${HC}Finished`, clock.t);
    assert.equal(det.status, 'finished');
    const end = ev.find(([e]) => e === 'end')[1];
    assert.equal(end.durationMs, 80 * MIN);
    assert.equal(end.pausedMs, 10 * MIN);
    assert.equal(end.aborted, false);
    assert.deepEqual(
        ev.map(([e]) => e),
        ['start', 'paused', 'resumed', 'end'],
    );
    det.update(`${HC}Ready`, clock.t + MIN);
    assert.equal(det.status, 'off');
    assert.deepEqual(ev.at(-1)[0], 'emptied');
});

test('state source: aborting / switched off while running = aborted; manual finish reset; short run discarded; restore', () => {
    let { clock, det, ev } = make();
    det.update(`${HC}Run`, clock.t);
    clock.advance(20 * MIN);
    det.update(`${HC}Aborting`, clock.t);
    assert.equal(det.status, 'aborted');
    assert.equal(ev.at(-1)[1].aborted, true);

    ({ clock, det, ev } = make({ finishReset: 'manual' }));
    det.update(`${HC}Run`, clock.t);
    clock.advance(20 * MIN);
    det.update(`${HC}Inactive`, clock.t); // switched off without "finished"
    assert.equal(det.status, 'aborted');
    det.update(`${HC}Run`, clock.t);
    clock.advance(20 * MIN);
    det.update(`${HC}Finished`, clock.t);
    det.update(`${HC}Ready`, clock.t);
    assert.equal(det.status, 'finished'); // manual: only "Erledigt" ends it
    det.confirm();
    assert.equal(ev.at(-1)[0], 'emptied');

    ({ clock, det, ev } = make());
    det.update(`${HC}Run`, clock.t);
    clock.advance(2 * MIN);
    det.update(`${HC}Finished`, clock.t);
    assert.equal(ev.at(-1)[0], 'discard'); // shorter than minRunTime

    // restart while running
    ({ clock, det, ev } = make());
    det.update(`${HC}Run`, clock.t);
    clock.advance(10 * MIN);
    const snap = det.snapshot();
    const again = new StateDetector({ minRunTime: 300, maxPauseHours: 12 }, clock);
    again.restore(snap);
    assert.equal(again.status, 'running');
    assert.equal(again.kind, 'run');
    assert.equal(again.currentEnergyWh(), 0);
});
