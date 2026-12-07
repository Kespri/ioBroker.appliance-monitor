'use strict';

// End check with the plug's energy counter (lost power messages, weak radio)

const test = require('node:test');
const assert = require('node:assert/strict');
const { Detector, PHASE } = require('../lib/detector');
const { resolveDevice } = require('../lib/presets');
const { FakeClock } = require('./helpers');

const MIN = 60_000;
const BASE = Date.UTC(2026, 11, 6, 15, 0, 0); // 16:00 local (CET)
const at = hms => {
    const [h, m, s] = hms.split(':').map(Number);
    return BASE + ((h - 16) * 3600 + m * 60 + s) * 1000;
};

// washer as configured live on 06.12.2026
const WASHER = { name: 'Waschmaschine', type: 'washer', startPower: 8, endPower: 4, endDelay: 810, standbyPower: 0.8 };

function setup(overrides = {}) {
    const clock = new FakeClock(at('15:59:00'));
    const det = new Detector(resolveDevice({ ...WASHER, ...overrides }), clock);
    const events = [];
    for (const e of ['start', 'end', 'hidden', 'pause']) {
        det.on(e, i => events.push({ e, i, t: clock.t }));
    }
    /** one plug message: power and counter together (HmIP) */
    const msg = (hms, w, wh) => {
        clock.advanceTo(at(hms));
        if (w !== null) {
            det.update(w, clock.t);
        }
        if (wh !== null && wh !== undefined) {
            det.updateCounter(wh, clock.t);
        }
    };
    return { clock, det, events, msg };
}

const only = (events, name) => events.filter(x => x.e === name);

// History of a HmIP-PSM-CH (POWER / ENERGY_COUNTER), 06.12.2026 16:00-17:05 (60 °C, spin missing)
const RUN = [
    ['16:00:05', 11.25, 126.6],
    ['16:00:45', 11.23, 126.9],
    ['16:02:04', 11.16, 127.7],
    ['16:03:24', 11.06, 128.4],
    ['16:04:43', 11.42, 129.1],
    ['16:12:12', 49.04, 134.1],
    ['16:16:44', 3.15, 137.2],
    ['16:19:45', 1.75, 139.1],
    ['16:24:47', 3.19, 153.5],
    ['16:29:08', 11.34, 155.9],
    ['16:29:55', 11.08, 156.3],
    ['16:30:56', 3.03, 156.9],
    ['16:31:28', 3.08, 157.3],
    ['16:33:33', 1.76, 159.1],
    ['16:38:02', 3.15, 174.6],
    ['16:38:42', 17.91, 174.8],
    ['16:39:46', 11.16, 175.3],
    ['16:40:18', 11.24, 175.5],
    ['16:40:50', 11.18, 175.8],
    ['16:41:22', 11.13, 176.0],
    ['16:42:06', 25.35, 176.3],
    ['16:42:36', 25.02, 176.6],
    ['16:43:12', 38.12, 176.9],
    ['16:43:35', 32.84, 177.1],
    ['16:44:24', 32.56, 177.9],
    ['16:45:41', 19.9, 178.8],
    ['16:46:38', 2.98, 179.5],
    ['16:47:08', 9.67, 179.7],
    ['16:47:39', 3.04, 180.0],
    ['16:48:13', 3.05, 180.3],
    ['16:50:12', 1.74, 182.2],
    ['16:57:03', 1.71, 207.9], // final spin was in the 7 min gap: +25.7 Wh
    ['16:57:33', 2.92, 208.0],
    ['16:58:03', 3.13, 208.1],
    ['16:58:40', 3.02, 208.2],
    ['16:59:11', 1.04, 208.2],
    ['17:04:08', 0.59, 208.3],
    ['17:04:38', 0.25, 208.3],
];

function replay(overrides, withCounter = true) {
    const s = setup(overrides);
    for (const [hms, w, wh] of RUN) {
        s.msg(hms, w, withCounter ? wh : null);
    }
    s.clock.advanceTo(at('17:40:00'));
    return s;
}

test('run 06.12.: without counter the end comes too early (16:47:39, spin missed)', () => {
    const { events } = replay({}, false);
    const end = only(events, 'end');
    assert.equal(end.length, 1);
    assert.equal(end[0].i.endTs, at('16:47:39'));
});

test('run 06.12.: counter reveals the final spin, end 16:57:03, energy like the counter', () => {
    const { events } = replay({});
    assert.equal(only(events, 'start').length, 1);
    assert.equal(only(events, 'start')[0].i.ts, at('16:00:05'));
    const end = only(events, 'end');
    assert.equal(end.length, 1);
    assert.equal(end[0].i.endTs, at('16:57:03'));
    assert.equal(Math.round(end[0].i.durationMs / MIN), 57);
    // counter 126.6 -> 207.9 Wh until the end
    assert.ok(Math.abs(end[0].i.energyWh - 81.3) < 1.5, `energy ${end[0].i.energyWh}`);
    const hidden = only(events, 'hidden');
    assert.ok(
        hidden.some(h => h.i.ts === at('16:57:03') && Math.round(h.i.avgW) === 225),
        JSON.stringify(hidden.map(h => h.i)),
    );
    // 16:24:47 (172 W in the gap) and 16:38:02 (207 W) were seen too
    assert.ok(hidden.some(h => h.i.ts === at('16:24:47')));
    assert.ok(hidden.some(h => h.i.ts === at('16:38:02')));
});

test('run 06.12.: switched off per device -> old behaviour', () => {
    const { events } = replay({ counterCheck: false });
    assert.equal(only(events, 'end')[0].i.endTs, at('16:47:39'));
});

test('counter steps of 0.1 Wh do not count as activity', () => {
    const { events, msg, clock, det } = setup({ endDelay: 120 });
    msg('16:00:00', 500, 100);
    msg('16:20:00', 500, 266);
    msg('16:21:00', 2, 266.5);
    msg('16:21:30', 2.1, 266.6); // 0.1 Wh in 30 s = 12 W, but below the minimum rise
    msg('16:22:00', 2.2, 266.7);
    clock.advanceTo(at('16:30:00'));
    assert.equal(only(events, 'hidden').length, 0);
    assert.equal(only(events, 'end')[0].i.endTs, at('16:21:00'));
    assert.equal(det.phase, PHASE.FINISHED);
});

test('short silence (under 3 min) at the end: normal end', () => {
    const { events, msg, clock } = setup({ endDelay: 120 });
    msg('16:00:00', 500, 100);
    msg('16:20:00', 500, 266);
    msg('16:21:00', 2, 266.5);
    // no message: end delay over at 16:23, last message older than 3 min only from 16:24
    clock.advanceTo(at('16:23:30'));
    assert.equal(only(events, 'end').length, 1, 'silence of 2.5 min: normal end');
});

test('radio silence longer than 3 min: no end until a message proves it', () => {
    const { events, msg, clock, det } = setup({ endDelay: 300 });
    msg('16:00:00', 500, 100);
    msg('16:20:00', 500, 266);
    msg('16:21:00', 2, 266.5);
    clock.advanceTo(at('16:35:00')); // end delay over at 16:26, silent since 16:21
    assert.equal(only(events, 'end').length, 0);
    assert.equal(det.status, 'running');
    msg('16:35:00', 2, 266.9); // 0.4 Wh in 14 min = quiet
    assert.equal(only(events, 'end').length, 1);
    assert.equal(only(events, 'end')[0].i.endTs, at('16:21:00'));
});

test('radio silence: power value without counter -> finishes shortly after', () => {
    const { events, msg, clock } = setup({ endDelay: 300 });
    msg('16:00:00', 500, 100);
    msg('16:20:00', 500, 266);
    msg('16:21:00', 2, 266.5);
    clock.advanceTo(at('16:35:00'));
    msg('16:35:00', 2.1, null);
    assert.equal(only(events, 'end').length, 0);
    clock.advanceTo(at('16:35:15'));
    assert.equal(only(events, 'end').length, 1);
});

test('radio silence: the message after the gap shows activity -> end postponed', () => {
    const { events, msg, clock } = setup({ endDelay: 300 });
    msg('16:00:00', 500, 100);
    msg('16:20:00', 500, 266);
    msg('16:21:00', 2, 266.5);
    clock.advanceTo(at('16:35:00'));
    msg('16:35:00', 2, 300); // 33.5 Wh in 14 min = 144 W: spin in the gap
    assert.equal(only(events, 'end').length, 0);
    assert.equal(only(events, 'hidden').length, 1);
    msg('16:37:00', 1.5, 300.1);
    clock.advanceTo(at('16:41:00'));
    assert.equal(only(events, 'end')[0].i.endTs, at('16:35:00'));
});

test('radio silence: waits at most 30 min, then finishes anyway', () => {
    const { events, msg, clock } = setup({ endDelay: 300 });
    msg('16:00:00', 500, 100);
    msg('16:20:00', 500, 266);
    msg('16:21:00', 2, 266.5);
    clock.advanceTo(at('16:55:00'));
    assert.equal(only(events, 'end').length, 0);
    clock.advanceTo(at('16:56:01')); // 16:26 + 30 min
    assert.equal(only(events, 'end').length, 1);
    assert.equal(only(events, 'end')[0].i.endTs, at('16:21:00'));
});

test('device switched off (below standby): no waiting despite silence', () => {
    const { events, msg, clock } = setup({ endDelay: 300 });
    msg('16:00:00', 500, 100);
    msg('16:20:00', 500, 266);
    msg('16:21:00', 0.2, 266.5);
    clock.advanceTo(at('16:26:01'));
    assert.equal(only(events, 'end').length, 1);
});

test('without counter values: no waiting despite silence', () => {
    const { events, msg, clock } = setup({ endDelay: 300 });
    msg('16:00:00', 500, null);
    msg('16:21:00', 2, null);
    clock.advanceTo(at('16:26:01'));
    assert.equal(only(events, 'end').length, 1);
});

test('counter reset (power loss) while waiting: finishes, new base value', () => {
    const { events, msg, clock, det } = setup({ endDelay: 300 });
    msg('16:00:00', 500, 100);
    msg('16:20:00', 500, 266);
    msg('16:21:00', 2, 266.5);
    clock.advanceTo(at('16:35:00'));
    msg('16:35:00', null, 0.3);
    assert.equal(only(events, 'end').length, 1);
    assert.equal(only(events, 'hidden').length, 0);
    assert.equal(det.counterWh, 0.3);
});

test('hidden energy is added to the run (plausible against the counter)', () => {
    const { events, msg, clock } = setup({ endDelay: 120 });
    msg('16:00:00', 20, 100);
    msg('16:10:00', 20, 103.3); // reported 20 W = 3.3 Wh
    msg('16:30:00', 20, 503.3); // 400 Wh in 20 min (heating unseen), reported power stayed 20 W
    msg('16:31:00', 1, 503.6);
    clock.advanceTo(at('16:40:00'));
    const e = only(events, 'end')[0].i;
    assert.ok(Math.abs(e.energyWh - 403.6) < 1, `energy ${e.energyWh}`);
});

test('snapshot / restore keeps counter base and waiting state', () => {
    const { msg, clock, det } = setup({ endDelay: 300 });
    msg('16:00:00', 500, 100);
    msg('16:20:00', 500, 266);
    msg('16:21:00', 2, 266.5);
    clock.advanceTo(at('16:28:00'));
    assert.ok(det.awaitSince !== null);
    const snap = JSON.parse(JSON.stringify(det.snapshot()));
    const clock2 = new FakeClock(at('16:29:00'));
    const det2 = new Detector(resolveDevice({ ...WASHER, endDelay: 300 }), clock2);
    const ends = [];
    det2.on('end', i => ends.push(i));
    det2.restore(snap);
    assert.equal(det2.counterWh, 266.5);
    assert.equal(det2.awaitSince, snap.awaitSince);
    det2.update(2, at('16:30:00'));
    det2.updateCounter(266.7, at('16:30:00'));
    assert.equal(ends.length, 1);
    assert.equal(ends[0].endTs, at('16:21:00'));
});
