'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Detector } = require('../lib/detector');
const { resolveDevice } = require('../lib/presets');
const { FakeClock } = require('./helpers');

const MIN = 60_000;

function setup(type, overrides = {}) {
    const clock = new FakeClock();
    const cfg = resolveDevice({ name: 'X', type, ...overrides });
    const det = new Detector(cfg, clock);
    const events = [];
    for (const e of ['start', 'end', 'discard', 'emptied', 'status', 'paused', 'resumed']) {
        det.on(e, i => events.push({ e, i, t: clock.t }));
    }
    /** feed: list of [minutesFromNow, watts] */
    const feed = list => {
        const t0 = clock.t;
        for (const [m, w] of list) {
            clock.advanceTo(t0 + m * MIN);
            det.update(w, clock.t);
        }
    };
    return { clock, det, events, feed, cfg };
}

const only = (events, name) => events.filter(x => x.e === name);

test('washer: normal program with soaking pauses gives exactly one start and one end', () => {
    const { det, events, feed, clock } = setup('washer');
    feed([
        [0, 1.1],
        [1, 2100], // heating
        [15, 2050],
        [20, 150], // washing
        [30, 2.5], // soaking pause 5 min (< endDelay 7 min)
        [35, 180],
        [60, 3.0], // pause 6 min
        [66, 400], // spin
        [80, 1.2], // done, standby
    ]);
    clock.advance(10 * MIN);
    assert.equal(only(events, 'start').length, 1);
    assert.equal(only(events, 'end').length, 1);
    const end = only(events, 'end')[0].i;
    // back-dated: start at minute 1, end at minute 80
    assert.equal(Math.round(end.durationMs / MIN), 79);
    assert.ok(end.energyWh > 500, `energy ${end.energyWh}`);
    assert.equal(det.status, 'finished');
});

test('washer: power drop to 0 at end -> emptied after 1 min when emptiedOnPowerOff', () => {
    const { det, events, feed, clock } = setup('washer');
    feed([
        [0, 1],
        [1, 2000],
        [40, 0.0],
    ]);
    clock.advance(8 * MIN);
    assert.equal(only(events, 'end').length, 1);
    assert.equal(only(events, 'end')[0].i.switchedOff, true);
    assert.equal(only(events, 'emptied').length, 1);
    assert.equal(det.status, 'off');
});

test('washer: emptiedOnPowerOff=false keeps "finished" until confirm()', () => {
    const { det, events, feed, clock } = setup('washer', { emptiedOnPowerOff: false });
    feed([
        [0, 1],
        [1, 2000],
        [40, 0.0],
    ]);
    clock.advance(30 * MIN);
    assert.equal(det.status, 'finished');
    det.confirm();
    assert.equal(det.status, 'off');
    assert.equal(only(events, 'emptied')[0].i.manual, true);
});

test('short spike below startDelay is not a start', () => {
    const { events, feed, clock } = setup('washer');
    feed([
        [0, 1],
        [1, 300],
        [1.2, 1], // 12 s
    ]);
    clock.advance(10 * MIN);
    assert.equal(only(events, 'start').length, 0);
});

test('run shorter than minRunTime is discarded', () => {
    const { events, feed, clock } = setup('washer');
    feed([
        [0, 1],
        [1, 300],
        [3, 1], // 2 minutes only (min 5)
    ]);
    clock.advance(10 * MIN);
    assert.equal(only(events, 'start').length, 1);
    assert.equal(only(events, 'end').length, 0);
    assert.equal(only(events, 'discard').length, 1);
});

test('dryer: anti-crease drum turns after the end do not start a new run', () => {
    const { det, events, feed, clock } = setup('dryer');
    const seq = [
        [0, 1.5],
        [1, 2400],
        [60, 2300],
        [90, 300], // cool down
        [100, 8], // end
    ];
    // anti-crease: every 5 min a 40 s drum turn at 250 W, for 60 minutes
    for (let m = 110; m < 170; m += 5) {
        seq.push([m, 250], [m + 40 / 60, 8]);
    }
    feed(seq);
    clock.advance(10 * MIN);
    assert.equal(only(events, 'start').length, 1);
    assert.equal(only(events, 'end').length, 1);
    assert.equal(det.status, 'finished');
});

test('new real program while finished starts a new run', () => {
    const { events, feed, clock } = setup('washer');
    feed([
        [0, 1],
        [1, 2000],
        [40, 1.2],
        [60, 2000], // next load
        [100, 1.2],
    ]);
    clock.advance(10 * MIN);
    assert.equal(only(events, 'start').length, 2);
    assert.equal(only(events, 'end').length, 2);
});

test('snapshot/restore continues an "ending" phase with the remaining time', () => {
    const a = setup('washer');
    a.feed([
        [0, 1],
        [1, 2000],
        [40, 1.2],
    ]);
    a.clock.advance(3 * MIN); // 3 of 7 minutes waited
    const snap = JSON.parse(JSON.stringify(a.det.snapshot()));
    a.det.destroy();

    const clock = new FakeClock(a.clock.t + 30_000); // restart takes 30 s
    const det = new Detector(a.cfg, clock);
    const ends = [];
    det.on('end', i => ends.push(i));
    det.restore(snap);
    assert.equal(det.status, 'running');
    clock.advance(3 * MIN);
    assert.equal(ends.length, 0);
    clock.advance(1 * MIN);
    assert.equal(ends.length, 1);
    assert.equal(Math.round(ends[0].durationMs / MIN), 39);
});

test('status off/standby/running/finished', () => {
    const { det, feed, clock } = setup('washer');
    feed([[0, 0]]);
    assert.equal(det.status, 'off');
    feed([[1, 1.2]]);
    assert.equal(det.status, 'standby');
    feed([[1, 2000]]);
    clock.advance(1 * MIN);
    assert.equal(det.status, 'running');
});

test('presets: empty fields fall back, numbers with comma are accepted, bad hysteresis is fixed', () => {
    const c = resolveDevice({ type: 'dryer', startPower: '', endPower: '12,5', endDelay: 'abc' });
    assert.equal(c.startPower, 60);
    assert.equal(c.endPower, 12.5);
    assert.equal(c.endDelay, 300);
    const d = resolveDevice({ type: 'washer', startPower: 5, endPower: 9 });
    assert.equal(d.endPower, 5);
    assert.equal(resolveDevice({ type: 'unknown' }).type, 'custom');
});

// ------------------------------------------------------------------ 0.6.0 pause / abort / finishReset

/** feed absolute minutes (from t0) with watts, optional relay change */
function at(s, t0, m, fn) {
    s.clock.advanceTo(t0 + m * MIN);
    fn(s.clock.t);
}

test('relay off during a run = pause, on again = same run; duration without the pause', () => {
    const s = setup('washer');
    const { det, events, clock } = s;
    const t0 = clock.t;
    at(s, t0, 0, t => det.update(1, t));
    at(s, t0, 1, t => det.update(2000, t));
    at(s, t0, 30, t => det.update(0, t)); // power drops first ...
    at(s, t0, 30.5, t => det.setRelay(false, t)); // ... relay state a moment later
    assert.equal(det.status, 'paused');
    assert.equal(only(events, 'paused')[0].i.source, 'relay');
    assert.equal(only(events, 'paused')[0].i.ts, t0 + 30 * MIN); // counted from the power drop
    at(s, t0, 100, () => {});
    assert.equal(only(events, 'end').length, 0, 'no end while paused');
    assert.equal(Math.round(det.elapsed() / MIN), 29, 'elapsed frozen');
    at(s, t0, 210, t => det.setRelay(true, t));
    at(s, t0, 210.1, t => det.update(2000, t));
    assert.equal(det.status, 'running');
    assert.equal(Math.round(only(events, 'resumed')[0].i.pausedMs / MIN), 180);
    at(s, t0, 250, t => det.update(1.2, t));
    clock.advance(10 * MIN);
    assert.equal(only(events, 'start').length, 1);
    const end = only(events, 'end');
    assert.equal(end.length, 1);
    assert.equal(Math.round(end[0].i.durationMs / MIN), 69); // 249 min - 180 min pause
    assert.equal(Math.round(end[0].i.pausedMs / MIN), 180);
    assert.equal(end[0].i.aborted, false);
    assert.equal(det.status, 'finished');
});

test('manual pause (control.pause): stays paused while the power is low, continues on setPause(false) or power', () => {
    const s = setup('washer');
    const { det, events, clock } = s;
    const t0 = clock.t;
    at(s, t0, 0, t => det.update(1, t));
    at(s, t0, 1, t => det.update(2000, t));
    at(s, t0, 20, () => det.setPause(true));
    assert.equal(det.status, 'paused');
    assert.equal(only(events, 'paused')[0].i.source, 'manual');
    at(s, t0, 20.2, t => det.update(1, t));
    at(s, t0, 60, () => {});
    assert.equal(det.status, 'paused');
    at(s, t0, 60, () => det.setPause(false));
    assert.equal(only(events, 'resumed').length, 1);
    at(s, t0, 61, t => det.update(2000, t));
    assert.equal(det.status, 'running');
    // power back during a manual pause continues as well
    at(s, t0, 70, () => det.setPause(true));
    at(s, t0, 75, t => det.update(2000, t));
    assert.equal(det.status, 'running');
    assert.equal(only(events, 'resumed').length, 2);
});

test('setPause(false) while the relay is still off keeps the pause until the relay is on', () => {
    const s = setup('washer');
    const { det, clock } = s;
    const t0 = clock.t;
    at(s, t0, 0, t => det.update(1, t));
    at(s, t0, 1, t => det.update(2000, t));
    at(s, t0, 20, () => det.setPause(true));
    at(s, t0, 21, t => det.setRelay(false, t));
    at(s, t0, 22, () => det.setPause(false));
    assert.equal(det.status, 'paused');
    assert.equal(det.pauseSource, 'relay');
    at(s, t0, 40, t => det.setRelay(true, t));
    assert.equal(det.status, 'running');
});

test('pause longer than maxPauseHours = aborted; status "aborted" until confirmed (manual)', () => {
    const s = setup('washer', { maxPauseHours: 2, finishReset: 'manual' });
    const { det, events, clock } = s;
    const t0 = clock.t;
    at(s, t0, 0, t => det.update(1, t));
    at(s, t0, 1, t => det.update(2000, t));
    at(s, t0, 40, t => det.update(0, t));
    at(s, t0, 40, t => det.setRelay(false, t));
    clock.advance(119 * MIN);
    assert.equal(only(events, 'end').length, 0);
    clock.advance(2 * MIN);
    const end = only(events, 'end');
    assert.equal(end.length, 1);
    assert.equal(end[0].i.aborted, true);
    assert.equal(end[0].i.endTs, t0 + 40 * MIN);
    assert.equal(Math.round(end[0].i.durationMs / MIN), 39);
    assert.equal(det.status, 'aborted');
    clock.advance(60 * MIN);
    assert.equal(det.status, 'aborted');
    det.confirm();
    assert.equal(det.status, 'off');
});

test('maxPauseHours 0 = no limit; abortCheck decides about normal ends', () => {
    const s = setup('washer', { maxPauseHours: 0 });
    const { det, events, clock } = s;
    det.abortCheck = info => info.switchedOff;
    const t0 = clock.t;
    at(s, t0, 0, t => det.update(1, t));
    at(s, t0, 1, t => det.update(2000, t));
    at(s, t0, 40, t => det.setRelay(false, t));
    clock.advance(48 * 60 * MIN);
    assert.equal(det.status, 'paused');
    at(s, t0, 48 * 60 + 50, t => det.setRelay(true, t));
    at(s, t0, 48 * 60 + 50, t => det.update(2000, t));
    at(s, t0, 48 * 60 + 60, t => det.update(0, t));
    clock.advance(8 * MIN);
    assert.equal(only(events, 'end')[0].i.aborted, true);
    // auto mode: plug is off -> aborted status ends like finished
    clock.advance(2 * MIN);
    assert.equal(det.status, 'off');
});

test('finishReset: manual keeps finished when switched off, auto ends it; relay off while finished is no pause', () => {
    for (const [mode, expected] of [
        ['manual', 'finished'],
        ['auto', 'off'],
    ]) {
        const s = setup('washer', { finishReset: mode });
        const { det, events, clock } = s;
        const t0 = clock.t;
        at(s, t0, 0, t => det.update(1, t));
        at(s, t0, 1, t => det.update(2000, t));
        at(s, t0, 40, t => det.update(1.2, t));
        clock.advance(8 * MIN);
        assert.equal(det.status, 'finished');
        at(s, t0, 60, t => det.setRelay(false, t));
        at(s, t0, 60, t => det.update(0, t));
        clock.advance(5 * MIN);
        assert.equal(only(events, 'paused').length, 0, mode);
        assert.equal(det.status, expected, mode);
    }
    // old checkbox still works when finishReset is missing
    assert.equal(resolveDevice({ type: 'washer', emptiedOnPowerOff: false }).finishReset, 'manual');
    assert.equal(resolveDevice({ type: 'washer', emptiedOnPowerOff: true }).finishReset, 'auto');
    assert.equal(resolveDevice({ type: 'washer' }).finishReset, 'auto');
    assert.equal(resolveDevice({ type: 'washer', finishReset: 'manual', emptiedOnPowerOff: true }).finishReset, 'manual');
});

test('presets 0.6.0: maxPauseHours default 12, reminder per device empty = null, pause/resume texts', () => {
    const c = resolveDevice({ type: 'washer', reminderInterval: '', reminderCount: '2' });
    assert.equal(c.maxPauseHours, 12);
    assert.equal(c.reminderInterval, null);
    assert.equal(c.reminderCount, 2);
    assert.equal(c.pauseText, '{name} ist pausiert.');
    assert.equal(c.resumeText, '{name} läuft weiter.');
    assert.equal(c.msgPauseText, '{name} ist pausiert.');
    assert.equal(resolveDevice({ type: 'dryer', maxPauseHours: '0' }).maxPauseHours, 0);
});

test('snapshot/restore while paused keeps the pause and the maximum', () => {
    const s = setup('washer', { maxPauseHours: 1 });
    const t0 = s.clock.t;
    at(s, t0, 0, t => s.det.update(1, t));
    at(s, t0, 1, t => s.det.update(2000, t));
    at(s, t0, 30, t => s.det.setRelay(false, t));
    const snap = JSON.parse(JSON.stringify(s.det.snapshot()));
    s.det.destroy();
    const clock = new FakeClock(s.clock.t + 20 * MIN);
    const det = new Detector(s.cfg, clock);
    const ends = [];
    det.on('end', i => ends.push(i));
    det.restore(snap);
    assert.equal(det.status, 'paused');
    clock.advance(39 * MIN);
    assert.equal(ends.length, 0);
    clock.advance(2 * MIN);
    assert.equal(ends.length, 1);
    assert.equal(ends[0].aborted, true);
});

test('outage: plug not reachable in a pause -> interrupted, no false end; reachable again -> same run continues', () => {
    const { det, events, feed, clock } = setup('washer', { outageMax: 720 });
    feed([
        [0, 1.1],
        [1, 2000],
        [30, 2.5], // pause
    ]);
    clock.advance(MIN);
    det.setReachable(false, clock.t); // circuit breaker / outage
    assert.equal(det.status, 'interrupted');
    assert.equal(only(events, 'paused')[0].i.source, 'outage');
    clock.advance(60 * MIN); // much longer than endDelay
    assert.equal(only(events, 'end').length, 0);
    det.setReachable(true, clock.t);
    assert.equal(only(events, 'resumed')[0].i.source, 'outage');
    feed([
        [1, 400],
        [20, 1.2],
    ]);
    clock.advance(10 * MIN);
    assert.equal(only(events, 'start').length, 1);
    const end = only(events, 'end');
    assert.equal(end.length, 1);
    assert.equal(end[0].i.aborted, false);
    // runtime without the outage (pause backdated to the power drop at minute 30)
    assert.equal(Math.round(end[0].i.durationMs / MIN), 111 - 1 - 61); // end 111, start 1, interrupted 30..91
});

test('outage: longer than the limit -> aborted; limit 0 = outage detection off', () => {
    const a = setup('washer', { outageMax: 30 });
    a.feed([
        [0, 1.1],
        [1, 2000],
        [20, 1500],
    ]);
    a.det.setReachable(false, a.clock.t);
    a.clock.advance(31 * MIN);
    const end = only(a.events, 'end');
    assert.equal(end.length, 1);
    assert.equal(end[0].i.aborted, true);
    assert.equal(a.det.status, 'aborted');

    const b = setup('washer', { outageMax: 0 });
    b.feed([
        [0, 1.1],
        [1, 2000],
    ]);
    b.clock.advance(MIN);
    b.det.setReachable(false, b.clock.t);
    assert.equal(b.det.status, 'running');
});

test('outage: adapter down while running -> gap does not count, end delay is not used up', () => {
    const a = setup('washer', { outageMax: 720 });
    a.feed([
        [0, 1.1],
        [1, 2000],
        [30, 2.5], // pause, end delay running
    ]);
    a.clock.advance(2 * MIN);
    const snap = a.det.snapshot();
    a.det.destroy();

    const b = setup('washer', { outageMax: 720 });
    b.clock.advanceTo(a.clock.t + 60 * MIN); // one hour without power
    b.det.restore(snap);
    assert.equal(b.det.restoreGapMs, 60 * MIN);
    assert.equal(b.det.status, 'running');
    b.clock.advance(4 * MIN); // 2 + 4 < 7 min end delay
    assert.equal(only(b.events, 'end').length, 0);
    b.feed([[0, 300]]); // the program continues
    b.feed([[20, 1.2]]);
    b.clock.advance(10 * MIN);
    const end = only(b.events, 'end');
    assert.equal(end.length, 1);
    assert.equal(Math.round(end[0].i.durationMs / MIN), 1 + 29 + 2 + 4 + 20 - 1 + 0); // without the hour

    // too long -> aborted at the moment of the last save
    const c = setup('washer', { outageMax: 30 });
    c.clock.advanceTo(a.clock.t + 60 * MIN);
    c.det.restore(snap);
    assert.equal(only(c.events, 'end')[0].i.aborted, true);
});
