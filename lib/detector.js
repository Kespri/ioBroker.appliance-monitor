'use strict';

/** Longest delay setTimeout accepts (about 24.8 days); longer values would fire at once. */
const MAX_DELAY_MS = 2_147_483_647;

/**
 * Delay for a timer: a number from 0 to MAX_DELAY_MS (settings may hold anything).
 *
 * @param {number} ms wanted delay
 * @returns {number} usable delay
 */
const clampDelay = ms => Math.min(MAX_DELAY_MS, Math.max(0, Number(ms) || 0));

const EventEmitter = require('node:events');

/**
 * Internal phases of one appliance.
 *  idle      - nothing happens (off or standby)
 *  starting  - power above start threshold, waiting for confirmation (startDelay)
 *  running   - program confirmed
 *  ending    - power below end threshold, waiting for confirmation (endDelay)
 *  paused    - program interrupted on purpose (plug relay off / control.pause), continues later,
 *              or by a power outage (plug not reachable, pauseSource 'outage', status 'interrupted')
 *  finished  - program done (or aborted), not yet "done" (switched off / confirmed)
 *
 * @typedef {'idle'|'starting'|'running'|'ending'|'paused'|'finished'} Phase
 */
const PHASE = Object.freeze({
    IDLE: 'idle',
    STARTING: 'starting',
    RUNNING: 'running',
    ENDING: 'ending',
    PAUSED: 'paused',
    FINISHED: 'finished',
});

/** @type {Set<Phase>} */
const ACTIVE = new Set([PHASE.STARTING, PHASE.RUNNING, PHASE.ENDING]);

/** Time the plug must report (almost) 0 W in state "finished" before it counts as emptied / switched off. */
const OFF_CONFIRM_MS = 60_000;
/** Adapter down longer than this while a program was running = treated like a power outage (on restore). */
const RESTART_GAP_MS = 3 * 60_000;
/** Energy counter: smallest rise that counts as activity (counters step in 0.1 Wh, one step in 30 s would be 12 W). */
const COUNTER_MIN_WH = 1;
/** End check: last message older than this = radio silence, wait for the next message before reporting "finished". */
const SILENCE_MS = 3 * 60_000;
/** End check: wait at most this long for a message after radio silence, then finish anyway. */
const EVIDENCE_MAX_MS = 30 * 60_000;
/** End check: power value arrived while waiting, the counter of the same message should follow within this time. */
const COUNTER_FOLLOW_MS = 10_000;

/**
 * Event driven start/end detection.
 *
 * Works with sources that only report on change (e.g. Homematic IP plugs):
 * decisions are made with timers, not by counting samples.
 * Start and end times are back-dated to the moment the threshold was crossed,
 * so the confirmation delays do not falsify the runtime.
 *
 * Events:
 *  status  (status: 'off'|'standby'|'running'|'paused'|'interrupted'|'finished'|'aborted')
 *  start   ({ ts })
 *  end     ({ startTs, endTs, durationMs, energyWh, switchedOff, pausedMs, aborted })  durationMs without pauses
 *  paused  ({ ts, source: 'relay'|'manual'|'outage' })
 *  resumed ({ ts, pausedMs, source })                  pausedMs = length of this pause
 *  discard ({ startTs, endTs, durationMs, energyWh })  run shorter than minRunTime
 *  emptied ({ ts, manual })                            finished -> idle
 *  spike   ({ ms, fromFinished })                      power above start threshold, but shorter than the start delay
 *  pause   ({ ms })                                    power below end threshold during a run, but shorter than the end delay
 *  hidden  ({ ts, wh, avgW, gapMs })                   energy counter rose while the reported power was low (lost messages):
 *                                                      the device was still running, the end is postponed
 *
 * Energy counter (optional, updateCounter): plugs like HmIP send power and counter in one message. If messages
 * get lost (weak radio), the next one still carries the counter: its rise reveals what happened in the gap.
 */
class Detector extends EventEmitter {
    /**
     * @param {Record<string, any>} cfg resolved device configuration (see presets.resolveDevice)
     * @param {{now?: () => number, setTimeout?: Function, clearTimeout?: Function}} [clock] injectable clock for tests
     */
    constructor(cfg, clock = {}) {
        super();
        this.cfg = cfg;
        this.now = clock.now || Date.now;
        this._setTimeout = clock.setTimeout || ((fn, ms) => globalThis.setTimeout(fn, ms));
        this._clearTimeout = clock.clearTimeout || (t => globalThis.clearTimeout(t));

        /** @type {Phase} */
        this.phase = PHASE.IDLE;
        /** @type {Phase} phase before "starting" (idle or finished) */
        this.prevPhase = PHASE.IDLE;
        this.power = null;
        this.lastTs = null;
        this.candTs = null; // threshold crossed upwards
        this.startTs = null; // confirmed start (= candTs)
        this.energyWh = 0; // integrated energy since candTs
        this.endCandTs = null; // threshold crossed downwards
        this.endCandEnergyWh = 0;
        this.finishedTs = null;
        this.maxPauseMs = 0; // longest pause of the current run (for suggestions)
        this.pausedMs = 0; // sum of wanted pauses of the current run
        this.pauseStartTs = null;
        this.pauseSource = null; // 'relay' | 'manual' | 'outage'
        this.reachable = true; // plug reachable (reachability datapoint)
        this.restoreGapMs = 0; // restore: time the adapter was down while a program was running
        this.aborted = false; // finished phase: run was aborted
        this.relayOn = null; // last known relay state of the plug (null = unknown / not configured)
        /** @type {((info: Record<string, any>) => boolean) | null} decides at the end whether a switched-off run counts as aborted */
        this.abortCheck = null;
        this.lastMsgTs = null; // last value received from the plug (power or counter)
        this.counterWh = null; // last energy counter value (Wh)
        this.counterTs = null;
        this.counterRefWh = null; // integrated energy at the last counter value (same run only)
        this.counterRefCand = null; // candTs of the run counterRefWh belongs to
        this.awaitSince = null; // end delay over, waiting for a message after radio silence

        this._timer = null;
        this._offTimer = null;
        this._lastStatus = null;
    }

    // ------------------------------------------------------------------ public

    /**
     * Feed a new power value.
     *
     * @param {number} power watts
     * @param {number} [ts] timestamp of the value (ms)
     */
    update(power, ts) {
        const p = Number(power);
        if (!Number.isFinite(p)) {
            return;
        }
        let t = Number.isFinite(ts) ? Number(ts) : this.now();
        if (this.lastTs !== null && t < this.lastTs) {
            t = this.lastTs; // out of order -> treat as "now"
        }
        this._integrate(t);
        this.power = p;
        this.lastTs = t;
        this.lastMsgTs = t;
        this._evaluate(t);
        if (this.awaitSince !== null && this.phase === PHASE.ENDING) {
            // first message after radio silence: the counter of the same message decides, if it does not come: finish
            this._arm(COUNTER_FOLLOW_MS, () => this._finishNow());
        }
        this._emitStatus();
    }

    /**
     * Feed a new value of the plug's energy counter (optional).
     * The rise since the previous value shows the mean power in between, even if power values got lost.
     *
     * @param {number} wh counter in Wh
     * @param {number} [ts] timestamp of the value (ms)
     */
    updateCounter(wh, ts) {
        const v = Number(wh);
        if (!Number.isFinite(v)) {
            return;
        }
        let t = Number.isFinite(ts) ? Number(ts) : this.now();
        if (this.lastTs !== null && t < this.lastTs) {
            t = this.lastTs;
        }
        const on = this.cfg.counterCheck !== false;
        const prev = this.counterWh;
        const prevTs = this.counterTs;
        this._integrate(t);
        this.lastMsgTs = t;
        const ending = this.phase === PHASE.ENDING;
        if (prev !== null && prevTs !== null && v >= prev && t > prevTs) {
            const delta = v - prev;
            // energy the reported power did not show (lost messages): add it to the run
            if (on && ACTIVE.has(this.phase) && this.counterRefCand !== null && this.counterRefCand === this.candTs) {
                const hidden = delta - (this.energyWh - this.counterRefWh);
                if (hidden > 0) {
                    this.energyWh += hidden;
                }
            }
            const avgW = (delta * 3.6e6) / (t - prevTs);
            if (on && ending && delta >= COUNTER_MIN_WH && avgW >= this.cfg.endPower) {
                // still running in the gap: the end candidate moves to this message
                const pauseMs = Math.max(0, prevTs - this.endCandTs);
                this.maxPauseMs = Math.max(this.maxPauseMs, pauseMs);
                this.emit('pause', { ms: pauseMs });
                this.emit('hidden', { ts: t, wh: delta, avgW, gapMs: t - prevTs });
                this.endCandTs = t;
                this.endCandEnergyWh = this.energyWh;
                this.awaitSince = null;
                this._arm(this.cfg.endDelay * 1000, () => this._finish());
            } else if (ending && this.awaitSince !== null) {
                this._finishNow(); // the counter covers the silent time: nothing happened
            }
        } else if (ending && this.awaitSince !== null) {
            this._finishNow(); // counter reset (power loss): no evidence possible
        }
        this.counterWh = v;
        this.counterTs = t;
        this.counterRefWh = this.energyWh;
        this.counterRefCand = ACTIVE.has(this.phase) ? this.candTs : null;
        this._emitStatus();
    }

    /** Laundry taken out / acknowledged by the user. */
    confirm() {
        if (this.phase === PHASE.FINISHED || (this.phase === PHASE.STARTING && this.prevPhase === PHASE.FINISHED)) {
            if (this.phase === PHASE.FINISHED) {
                this.phase = PHASE.IDLE;
            }
            this.prevPhase = PHASE.IDLE;
            this._clearOff();
            this.finishedTs = null;
            this.aborted = false;
            this.emit('emptied', { ts: this.now(), manual: true });
            this._emitStatus();
        }
    }

    /**
     * Relay state of the plug changed. Off during a run = wanted pause, on again = continue.
     *
     * @param {boolean} on relay on
     * @param {number} [ts] timestamp
     */
    setRelay(on, ts) {
        this.relayOn = !!on;
        const t = Number.isFinite(ts) ? Number(ts) : this.now();
        if (!on && (this.phase === PHASE.RUNNING || this.phase === PHASE.ENDING)) {
            this._pause('relay', t);
        } else if (on && this.phase === PHASE.PAUSED && this.pauseSource === 'relay') {
            this._resume(t);
        }
    }

    /**
     * Reachability of the plug changed (UNREACH, online, alive ...).
     * Not reachable during a run = interrupted (power outage); reachable again = the run continues.
     *
     * @param {boolean} ok plug reachable
     * @param {number} [ts] timestamp
     */
    setReachable(ok, ts) {
        this.reachable = !!ok;
        if (!(this._outageMaxMs() > 0)) {
            return; // outage detection off
        }
        const t = Number.isFinite(ts) ? Number(ts) : this.now();
        if (!ok && (this.phase === PHASE.RUNNING || this.phase === PHASE.ENDING)) {
            this._pause('outage', t);
        } else if (ok && this.phase === PHASE.PAUSED && this.pauseSource === 'outage') {
            this._resume(t);
        }
    }

    /**
     * Pause / continue from outside (control.pause).
     *
     * @param {boolean} on pause
     */
    setPause(on) {
        const t = this.now();
        if (on && (this.phase === PHASE.RUNNING || this.phase === PHASE.ENDING)) {
            this._pause('manual', t);
        } else if (!on && this.phase === PHASE.PAUSED) {
            if (this.relayOn === false) {
                this.pauseSource = 'relay'; // relay still off: stays paused until it is switched on
                return;
            }
            this._resume(t);
        }
    }

    /** @returns {'off'|'standby'|'running'|'paused'|'interrupted'|'finished'|'aborted'} status for the user */
    get status() {
        switch (this.phase) {
            case PHASE.RUNNING:
            case PHASE.ENDING:
                return 'running';
            case PHASE.PAUSED:
                return this.pauseSource === 'outage' ? 'interrupted' : 'paused';
            case PHASE.FINISHED:
                return this.aborted ? 'aborted' : 'finished';
            case PHASE.STARTING:
                if (this.prevPhase === PHASE.FINISHED) {
                    return this.aborted ? 'aborted' : 'finished';
                }
            // falls through
            default:
                return this.power !== null && this.power >= this.cfg.standbyPower && this.power > 0 ? 'standby' : 'off';
        }
    }

    /** @returns {boolean} true while a program is running */
    get running() {
        return this.phase === PHASE.RUNNING || this.phase === PHASE.ENDING;
    }

    /** @returns {boolean} true while paused */
    get paused() {
        return this.phase === PHASE.PAUSED;
    }

    /** @returns {number} ms since confirmed start without pauses (frozen while paused), 0 if not running */
    elapsed() {
        if (!(this.running || this.paused) || !this.startTs) {
            return 0;
        }
        const until = this.paused ? this.pauseStartTs : this.now();
        return Math.max(0, until - this.startTs - this.pausedMs);
    }

    /** @returns {number} energy of the current run in Wh (live) */
    currentEnergyWh() {
        if (this.phase === PHASE.PAUSED) {
            return this.energyWh;
        }
        if (!ACTIVE.has(this.phase) || this.lastTs === null) {
            return 0;
        }
        const t = this.now();
        return this.energyWh + (t > this.lastTs ? (this.power * (t - this.lastTs)) / 3.6e6 : 0);
    }

    /** @returns {Record<string, any>} serialisable state, survives adapter restarts */
    snapshot() {
        return {
            phase: this.phase,
            prevPhase: this.prevPhase,
            power: this.power,
            lastTs: this.lastTs,
            candTs: this.candTs,
            startTs: this.startTs,
            energyWh: this.energyWh,
            endCandTs: this.endCandTs,
            endCandEnergyWh: this.endCandEnergyWh,
            finishedTs: this.finishedTs,
            maxPauseMs: this.maxPauseMs,
            pausedMs: this.pausedMs,
            pauseStartTs: this.pauseStartTs,
            pauseSource: this.pauseSource,
            aborted: this.aborted,
            lastMsgTs: this.lastMsgTs,
            counterWh: this.counterWh,
            counterTs: this.counterTs,
            counterRefWh: this.counterRefWh,
            counterRefCand: this.counterRefCand,
            awaitSince: this.awaitSince,
            savedTs: this.now(),
        };
    }

    /**
     * Restore a snapshot and re-arm timers with the remaining time.
     *
     * @param {Record<string, any>} s snapshot
     */
    restore(s) {
        if (!s || !Object.values(PHASE).includes(s.phase)) {
            return;
        }
        Object.assign(this, {
            phase: s.phase,
            prevPhase: s.prevPhase === PHASE.FINISHED ? PHASE.FINISHED : PHASE.IDLE,
            power: Number.isFinite(s.power) ? s.power : null,
            lastTs: Number.isFinite(s.lastTs) ? s.lastTs : null,
            candTs: s.candTs ?? null,
            startTs: s.startTs ?? null,
            energyWh: Number(s.energyWh) || 0,
            endCandTs: s.endCandTs ?? null,
            endCandEnergyWh: Number(s.endCandEnergyWh) || 0,
            finishedTs: s.finishedTs ?? null,
            maxPauseMs: Number(s.maxPauseMs) || 0,
            pausedMs: Number(s.pausedMs) || 0,
            pauseStartTs: s.pauseStartTs ?? null,
            pauseSource: ['relay', 'manual', 'outage'].includes(s.pauseSource) ? s.pauseSource : null,
            aborted: !!s.aborted,
            lastMsgTs: Number.isFinite(s.lastMsgTs) ? s.lastMsgTs : null,
            counterWh: Number.isFinite(s.counterWh) ? s.counterWh : null,
            counterTs: Number.isFinite(s.counterTs) ? s.counterTs : null,
            counterRefWh: Number.isFinite(s.counterRefWh) ? s.counterRefWh : null,
            counterRefCand: Number.isFinite(s.counterRefCand) ? s.counterRefCand : null,
            awaitSince: Number.isFinite(s.awaitSince) ? s.awaitSince : null,
        });
        const now = this.now();
        // adapter (ioBroker, whole house) was down while a program was running: treat the gap like an outage
        const gap = Number.isFinite(s.savedTs) ? now - s.savedTs : 0;
        const maxO = this._outageMaxMs();
        if (maxO > 0 && gap > RESTART_GAP_MS && (this.phase === PHASE.RUNNING || this.phase === PHASE.ENDING)) {
            if (gap > maxO) {
                // too long: the program is over
                this._complete(s.savedTs, this.energyWh, true, true);
                this._lastStatus = this.status;
                return;
            }
            this.restoreGapMs = gap;
            this.pausedMs += gap; // not part of the runtime
            if (this.endCandTs !== null) {
                this.endCandTs += gap; // the end delay starts over where it was, not elapsed during the outage
            }
            if (this.lastTs !== null) {
                this.lastTs += gap; // no energy for the outage time
            }
        }
        if (this.phase === PHASE.STARTING) {
            const delay = this._startDelayMs();
            this._arm(Math.max(0, delay - (now - this.candTs)), () => this._confirmStart());
        } else if (this.phase === PHASE.ENDING) {
            this._arm(Math.max(0, this.cfg.endDelay * 1000 - (now - this.endCandTs)), () => this._finish());
        } else if (this.phase === PHASE.PAUSED) {
            this._armMaxPause(now);
        } else if (this.phase === PHASE.FINISHED) {
            this._checkOff();
        }
        this._lastStatus = this.status;
    }

    /** Stop all timers (adapter unload). */
    destroy() {
        this._clear();
        this._clearOff();
        this.removeAllListeners();
    }

    // ----------------------------------------------------------------- private

    _startDelayMs() {
        return (this.prevPhase === PHASE.FINISHED ? this.cfg.restartDelay : this.cfg.startDelay) * 1000;
    }

    _integrate(t) {
        if (ACTIVE.has(this.phase) && this.lastTs !== null && this.power !== null && t > this.lastTs) {
            this.energyWh += (this.power * (t - this.lastTs)) / 3.6e6;
            this.lastTs = t;
        }
    }

    _evaluate(t) {
        const { startPower, endPower } = this.cfg;
        const p = this.power;

        switch (this.phase) {
            case PHASE.IDLE:
            case PHASE.FINISHED:
                if (p >= startPower) {
                    this.prevPhase = this.phase;
                    this.phase = PHASE.STARTING;
                    this.candTs = t;
                    this.energyWh = 0;
                    this._clearOff();
                    const delay = this._startDelayMs();
                    if (delay <= 0) {
                        this._confirmStart();
                    } else {
                        this._arm(delay, () => this._confirmStart());
                    }
                } else if (this.phase === PHASE.FINISHED) {
                    this._checkOff();
                }
                break;

            case PHASE.STARTING:
                if (p < startPower) {
                    // only a spike (e.g. anti-crease drum turn) -> back to where we were
                    this._clear();
                    this.emit('spike', { ms: Math.max(0, t - this.candTs), fromFinished: this.prevPhase === PHASE.FINISHED });
                    this.phase = this.prevPhase;
                    this.candTs = null;
                    this.energyWh = 0;
                    if (this.phase === PHASE.FINISHED) {
                        this._checkOff();
                    }
                }
                break;

            case PHASE.RUNNING:
                if (p < endPower) {
                    this.phase = PHASE.ENDING;
                    this.endCandTs = t;
                    this.endCandEnergyWh = this.energyWh;
                    this._arm(this.cfg.endDelay * 1000, () => this._finish());
                }
                break;

            case PHASE.PAUSED:
                // power is back -> the program continues (relay state may come later)
                if (p >= endPower) {
                    this._resume(t);
                }
                break;

            case PHASE.ENDING:
                if (p >= endPower) {
                    // only a pause (soaking, cooling ...) -> keep running
                    this._clear();
                    const pauseMs = Math.max(0, t - this.endCandTs);
                    this.maxPauseMs = Math.max(this.maxPauseMs, pauseMs);
                    this.emit('pause', { ms: pauseMs });
                    this.phase = PHASE.RUNNING;
                    this.endCandTs = null;
                    this.awaitSince = null;
                }
                break;
        }
    }

    _confirmStart() {
        this._timer = null;
        if (this.phase !== PHASE.STARTING) {
            return;
        }
        this._integrate(this.now());
        this.phase = PHASE.RUNNING;
        const fromFinished = this.prevPhase === PHASE.FINISHED;
        this.prevPhase = PHASE.IDLE;
        this.startTs = this.candTs;
        this.finishedTs = null;
        this.maxPauseMs = 0;
        this.pausedMs = 0;
        this.pauseStartTs = null;
        this.pauseSource = null;
        this.aborted = false;
        this.startedFromFinished = fromFinished;
        this.emit('start', { ts: this.startTs });
        // power may already be low again (very short start delay)
        if (this.power < this.cfg.endPower) {
            this._evaluate(this.now());
        }
        this._emitStatus();
    }

    _finish() {
        this._timer = null;
        if (this.phase !== PHASE.ENDING) {
            return;
        }
        const now = this.now();
        if (this._silent(now)) {
            // radio silence: the gap may hide a running phase, wait for the next message (its counter decides)
            if (this.awaitSince === null) {
                this.awaitSince = now;
            }
            const left = this.awaitSince + EVIDENCE_MAX_MS - now;
            if (left > 0) {
                this._arm(left, () => this._finishNow());
                return;
            }
        }
        this._finishNow();
    }

    /**
     * End delay over, but no message from the plug for a while although the device is on (power at least standby)?
     * Only with an energy counter: without it a later message could not prove anything.
     *
     * @param {number} now current time
     * @returns {boolean} wait for the next message before finishing
     */
    _silent(now) {
        return (
            this.cfg.counterCheck !== false &&
            this.counterWh !== null &&
            this.lastMsgTs !== null &&
            now - this.lastMsgTs > SILENCE_MS &&
            this.power !== null &&
            this.power >= this.cfg.standbyPower &&
            this.power > 0
        );
    }

    _finishNow() {
        this._timer = null;
        if (this.phase !== PHASE.ENDING) {
            return;
        }
        this.awaitSince = null;
        this._integrate(this.now());
        this._complete(this.endCandTs, this.endCandEnergyWh, this.power < this.cfg.standbyPower || this.power <= 0, false);
    }

    /**
     * End of a run (normal end, switched off or pause too long).
     *
     * @param {number} endTs end time
     * @param {number} energyWh energy until the end
     * @param {boolean} switchedOff device switched off at the end
     * @param {boolean} forceAbort pause exceeded the maximum -> aborted
     */
    _complete(endTs, energyWh, switchedOff, forceAbort) {
        const info = {
            startTs: this.startTs,
            endTs,
            durationMs: Math.max(0, endTs - this.startTs - this.pausedMs),
            energyWh: Math.max(0, energyWh),
            switchedOff,
            pausedMs: this.pausedMs,
            maxPauseMs: this.maxPauseMs,
            fromFinished: !!this.startedFromFinished,
            aborted: false,
        };
        this.candTs = null;
        this.endCandTs = null;
        this.awaitSince = null;
        this.energyWh = 0;
        this.pausedMs = 0;
        this.pauseStartTs = null;
        this.pauseSource = null;

        if (info.durationMs < this.cfg.minRunTime * 1000) {
            this.phase = PHASE.IDLE;
            this.startTs = null;
            this.emit('discard', info);
        } else {
            info.aborted = forceAbort || (typeof this.abortCheck === 'function' && !!this.abortCheck(info));
            this.phase = PHASE.FINISHED;
            this.prevPhase = PHASE.IDLE;
            this.aborted = info.aborted;
            this.finishedTs = info.endTs;
            this.emit('end', info);
            this._checkOff();
        }
        this._emitStatus();
    }

    /** In state finished: plug at ~0 W for a while -> door opened / machine switched off. */
    _checkOff() {
        if (this.cfg.finishReset === 'manual' || (this.cfg.finishReset === undefined && this.cfg.emptiedOnPowerOff === false)) {
            return;
        }
        const off = this.power !== null && (this.power < this.cfg.standbyPower || this.power <= 0);
        if (!off) {
            this._clearOff();
            return;
        }
        if (this._offTimer) {
            return;
        }
        this._offTimer = this._setTimeout(() => {
            this._offTimer = null;
            if (this.phase === PHASE.FINISHED && (this.power < this.cfg.standbyPower || this.power <= 0)) {
                this.phase = PHASE.IDLE;
                this.finishedTs = null;
                this.aborted = false;
                this.emit('emptied', { ts: this.now(), manual: false });
                this._emitStatus();
            }
        }, OFF_CONFIRM_MS);
    }

    _pause(source, t) {
        this._integrate(t);
        // the power usually drops a moment before the relay state arrives: count the pause from there
        const from = this.phase === PHASE.ENDING && this.endCandTs !== null && t - this.endCandTs <= 120_000 ? this.endCandTs : t;
        this._clear();
        this.phase = PHASE.PAUSED;
        this.pauseStartTs = from;
        this.pauseSource = source;
        this.endCandTs = null;
        this.awaitSince = null;
        this._armMaxPause(t);
        this.emit('paused', { ts: from, source });
        this._emitStatus();
    }

    _resume(t) {
        if (this.phase !== PHASE.PAUSED) {
            return;
        }
        this._clear();
        const ms = Math.max(0, t - this.pauseStartTs);
        const source = this.pauseSource;
        this.pausedMs += ms;
        this.pauseStartTs = null;
        this.pauseSource = null;
        this.phase = PHASE.RUNNING;
        if (this.lastTs !== null) {
            this.lastTs = Math.max(this.lastTs, t);
        }
        this.emit('resumed', { ts: t, pausedMs: ms, source });
        if (this.power !== null && this.power < this.cfg.endPower) {
            this._evaluate(t);
        }
        this._emitStatus();
    }

    /** @param {number} now current time */
    _armMaxPause(now) {
        // outage: own limit (minutes); wanted pause: maxPauseHours
        const max = this.pauseSource === 'outage' ? this._outageMaxMs() : Number(this.cfg.maxPauseHours) * 3_600_000;
        if (!(max > 0) || this.pauseStartTs === null) {
            return;
        }
        this._arm(Math.max(0, this.pauseStartTs + max - now), () => {
            this._timer = null;
            if (this.phase === PHASE.PAUSED) {
                const endTs = this.pauseStartTs;
                this._complete(endTs, this.energyWh, true, true);
                this._emitStatus();
            }
        });
    }

    /** @returns {number} outage limit in ms, 0 = outage detection off */
    _outageMaxMs() {
        const m = Number(this.cfg.outageMax);
        return Number.isFinite(m) && m > 0 ? m * 60_000 : 0;
    }

    _arm(ms, fn) {
        this._clear();
        this._timer = this._setTimeout(fn, clampDelay(ms));
    }

    _clear() {
        if (this._timer) {
            this._clearTimeout(this._timer);
            this._timer = null;
        }
    }

    _clearOff() {
        if (this._offTimer) {
            this._clearTimeout(this._offTimer);
            this._offTimer = null;
        }
    }

    _emitStatus() {
        const s = this.status;
        if (s !== this._lastStatus) {
            this._lastStatus = s;
            this.emit('status', s);
        }
    }
}

module.exports = { clampDelay, MAX_DELAY_MS, Detector, PHASE, OFF_CONFIRM_MS, RESTART_GAP_MS, COUNTER_MIN_WH, SILENCE_MS, EVIDENCE_MAX_MS };
