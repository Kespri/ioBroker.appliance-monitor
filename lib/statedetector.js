'use strict';

const { Detector, PHASE } = require('./detector');

/**
 * Values of a status datapoint (appliances without measuring plug, e.g. HomeConnect).
 * Default = HomeConnect "BSH.Common.Status.OperationState" (values like "BSH.Common.EnumType.OperationState.Run").
 * Each entry is compared with the whole value and with its last part after a dot, case-insensitive.
 */
const STATE_DEFAULTS = Object.freeze({
    stateRun: 'Run',
    statePause: 'Pause, ActionRequired',
    stateFinished: 'Finished',
    stateAbort: 'Aborting, Error',
    stateOff: 'Inactive, Ready, Off',
});

const KINDS = Object.freeze({ stateRun: 'run', statePause: 'pause', stateFinished: 'finished', stateAbort: 'abort', stateOff: 'off' });

/**
 * @param {any} v list from the admin (text, comma separated)
 * @returns {string[]} lower case entries
 */
function list(v) {
    return String(v ?? '')
        .split(/[,;\n]/)
        .map(x => x.trim().toLowerCase())
        .filter(Boolean);
}

/**
 * Value lists of a device (empty field = default).
 *
 * @param {Record<string, any>} cfg device config
 * @returns {Record<string, string[]>} key (stateRun …) -> entries
 */
function stateLists(cfg) {
    /** @type {Record<string, string[]>} */
    const out = {};
    for (const k of Object.keys(KINDS)) {
        const own = list(cfg && cfg[k]);
        out[k] = own.length ? own : list(STATE_DEFAULTS[k]);
    }
    return out;
}

/**
 * @param {any} value value of the status datapoint
 * @param {Record<string, string[]>} lists from stateLists
 * @returns {'run'|'pause'|'finished'|'abort'|'off'|'other'} meaning
 */
function classify(value, lists) {
    if (value === null || value === undefined) {
        return 'other';
    }
    const full = String(value).trim().toLowerCase();
    const last = full.includes('.') ? full.slice(full.lastIndexOf('.') + 1) : full;
    for (const [k, kind] of Object.entries(KINDS)) {
        if (lists[k].some(e => e === full || e === last)) {
            return /** @type {any} */ (kind);
        }
    }
    return 'other';
}

/**
 * Same events as the power detector (start, paused, resumed, end, emptied, status), but driven by a status
 * datapoint of the appliance. No thresholds and delays: the appliance says what it does.
 * Energy only from an energy counter (energyId), otherwise 0.
 */
class StateDetector extends Detector {
    /**
     * @param {Record<string, any>} cfg resolved device configuration
     * @param {object} [clock] injectable clock for tests
     */
    constructor(cfg, clock) {
        super(cfg, clock);
        this.lists = stateLists(cfg);
        this.kind = null; // meaning of the last value
    }

    /**
     * New value of the status datapoint.
     *
     * @param {any} value raw value
     * @param {number} [ts] timestamp
     */
    update(value, ts) {
        let t = Number.isFinite(ts) ? Number(ts) : this.now();
        if (this.lastTs !== null && t < this.lastTs) {
            t = this.lastTs;
        }
        this.lastTs = t;
        const kind = classify(value, this.lists);
        this.kind = kind;
        const active = this.phase === PHASE.RUNNING || this.phase === PHASE.PAUSED;
        switch (kind) {
            case 'run':
                if (this.phase === PHASE.IDLE || this.phase === PHASE.FINISHED) {
                    this._startAt(t);
                } else if (this.phase === PHASE.PAUSED && this.pauseSource === 'manual') {
                    this._resume(t);
                }
                break;
            case 'pause':
                if (this.phase === PHASE.RUNNING) {
                    this._pause('manual', t);
                }
                break;
            case 'finished':
                if (active) {
                    this._endAt(t, false);
                }
                break;
            case 'abort':
                if (active) {
                    this._endAt(t, true);
                }
                break;
            case 'off':
                if (active) {
                    // switched off without "finished" = aborted
                    this._endAt(t, true);
                } else if (this.phase === PHASE.FINISHED && this.cfg.finishReset !== 'manual') {
                    this.phase = PHASE.IDLE;
                    this.finishedTs = null;
                    this.aborted = false;
                    this.emit('emptied', { ts: t, manual: false });
                }
                break;
            default:
                break;
        }
        this._emitStatus();
    }

    /** @returns {'off'|'standby'|'running'|'paused'|'interrupted'|'finished'|'aborted'} status for the user */
    get status() {
        if (this.phase === PHASE.IDLE) {
            return this.kind === 'other' ? 'standby' : 'off';
        }
        return super.status;
    }

    /** @returns {number} no power values: energy only from the energy counter */
    currentEnergyWh() {
        return 0;
    }

    /** @returns {Record<string, any>} snapshot with the meaning of the last value */
    snapshot() {
        return { ...super.snapshot(), kind: this.kind };
    }

    /** @param {Record<string, any>} s snapshot */
    restore(s) {
        super.restore(s);
        if (s && typeof s.kind === 'string') {
            this.kind = s.kind;
        }
    }

    // no power: "switched off" comes from the status datapoint
    _checkOff() {}

    _startAt(t) {
        this._clear();
        this.prevPhase = PHASE.IDLE;
        this.phase = PHASE.RUNNING;
        this.candTs = t;
        this.startTs = t;
        this.energyWh = 0;
        this.finishedTs = null;
        this.maxPauseMs = 0;
        this.pausedMs = 0;
        this.pauseStartTs = null;
        this.pauseSource = null;
        this.aborted = false;
        this.startedFromFinished = false;
        this.emit('start', { ts: t });
    }

    _endAt(t, abort) {
        this._clear();
        if (this.phase === PHASE.PAUSED && this.pauseStartTs !== null) {
            this.pausedMs += Math.max(0, t - this.pauseStartTs);
        }
        this._complete(t, 0, abort, abort);
    }
}

module.exports = { StateDetector, STATE_DEFAULTS, stateLists, classify };
