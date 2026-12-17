'use strict';

const { t } = require('./i18n');

/*
 * Threshold suggestions from observed data.
 * Nothing is changed automatically: the adapter only shows the suggestions,
 * the user decides (manually or with the "apply" button).
 */

const LIMITS = Object.freeze({
    idleSamples: 300, // power readings while idle (off / standby)
    finishedSamples: 200, // power readings in state "finished" (below start threshold)
    spikes: 30, // short spikes that did not become a start
    runs: 10, // per-run values (longest pause, duration)
});

/** Minimum data before a suggestion is made */
const MIN = Object.freeze({ runs: 3, idle: 20, finished: 10, spikes: 3 });

/**
 * One suggestion: new value, current value, reason in the current language; source 'learn' = from a learning run.
 *
 * @typedef {{value: number, current: number, reason: string, source?: string, match?: boolean}} Suggestion
 */

const KEYS = ['startPower', 'startDelay', 'endPower', 'endDelay', 'standbyPower', 'minRunTime', 'restartDelay'];
const UNIT = { startPower: 'W', endPower: 'W', standbyPower: 'W', startDelay: 's', endDelay: 's', minRunTime: 's', restartDelay: 's' };

/** @returns {Record<string, any[]>} empty data container */
function emptyData() {
    return { idle: [], finished: [], spikesIdle: [], spikesFinished: [], pauses: [], durations: [] };
}

/**
 * Sanitize a stored data object (from JSON).
 *
 * @param {any} d stored data
 * @returns {Record<string, number[]>} data
 */
function normalizeData(d) {
    const out = emptyData();
    if (d && typeof d === 'object') {
        for (const k of Object.keys(out)) {
            out[k] = Array.isArray(d[k]) ? d[k].map(Number).filter(Number.isFinite) : [];
        }
    }
    return out;
}

/**
 * Append a value to a bounded list.
 *
 * @param {number[]} list list
 * @param {number} v value
 * @param {number} max max length
 */
function push(list, v, max) {
    if (Number.isFinite(v)) {
        list.push(Math.round(v * 100) / 100);
        if (list.length > max) {
            list.splice(0, list.length - max);
        }
    }
}

/**
 * @param {number[]} arr values
 * @param {number} p percentile 0..100
 * @returns {number} value (nearest rank)
 */
function percentile(arr, p) {
    if (!arr.length) {
        return NaN;
    }
    const s = [...arr].sort((a, b) => a - b);
    const i = Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1));
    return s[i];
}

const r1 = v => Math.round(v * 10) / 10;
const ceilTo = (v, step) => Math.ceil(v / step) * step;
const floorTo = (v, step) => Math.floor(v / step) * step;
// always seconds, like the fields, so the value can be compared directly
const fmtSec = s => `${Math.round(s)} s`;

/**
 * Compute suggestions.
 *
 * @param {Record<string, any>} cfg resolved device config (current values)
 * @param {Record<string, number[]>} data collected data
 * @returns {Record<string, Suggestion>} suggestions by config key
 */
function advise(cfg, data) {
    const d = normalizeData(data);
    /** @type {Record<string, Suggestion>} */
    const out = {};
    const add = (key, value, reason) => {
        if (Number.isFinite(value) && value !== cfg[key]) {
            out[key] = { value, current: cfg[key], reason };
        }
    };

    const haveIdle = d.idle.length >= MIN.idle;
    const haveFin = d.finished.length >= MIN.finished;
    const idleHigh = haveIdle ? percentile(d.idle, 95) : NaN;
    const fin = haveFin ? percentile(d.finished, 50) : NaN;

    // --- Aus unter: between "switched off" and "finished (still on)".
    // If "Aus unter" is too low, the switched-off level shows up as "finished",
    // so both pools are combined for the lower level.
    const lowFin = d.finished.filter(v => v < cfg.endPower);
    if (haveIdle && lowFin.length >= MIN.finished) {
        const off = percentile([...d.idle, ...lowFin], 10);
        const on = percentile(lowFin, 75);
        if (on > off + 0.5 && (off <= 0 || on / off >= 1.3)) {
            const ok = cfg.standbyPower > off && cfg.standbyPower < on;
            if (!ok) {
                add('standbyPower', r1((off + on) / 2), t(`ausgeschaltet ${r1(off)} W, nach dem Ende eingeschaltet ${r1(on)} W`, `switched off ${r1(off)} W, switched on after the end ${r1(on)} W`));
            }
        }
    }

    // --- Ende unter: must be clearly above the level after the end
    if (haveFin && fin >= cfg.endPower * 0.8) {
        const v = Math.max(r1(fin * 1.5), r1(fin + 2));
        if (v < cfg.startPower) {
            add('endPower', v, t(`nach dem Ende misst die Steckdose ${r1(fin)} W`, `after the end the plug measures ${r1(fin)} W`));
        }
    }

    // --- Ende bestätigen: longer than the longest pause inside a program
    if (d.pauses.length >= MIN.runs) {
        const recent = d.pauses.slice(-5);
        const maxP = Math.max(...recent) / 1000;
        const ideal = Math.max(120, ceilTo(maxP * 1.3 + 60, 30)); // HmIP reports about every 30 s
        const tooTight = cfg.endDelay < maxP * 1.15 + 30;
        const tooSlow = cfg.endDelay > ideal * 2.5 && cfg.endDelay - ideal > 300;
        if (tooTight || tooSlow) {
            add(
                'endDelay',
                ideal,
                t(`längste Pause in den letzten ${recent.length} Läufen: ${fmtSec(maxP)}`, `longest pause in the last ${recent.length} runs: ${fmtSec(maxP)}`) +
                    (tooSlow ? t(' – das Ende wird sonst unnötig spät gemeldet', ' – otherwise the end is reported too late') : ''),
            );
        }
    }

    // --- Start ab: clearly above everything seen while idle
    if (haveIdle && idleHigh >= cfg.startPower * 0.7) {
        const v = Math.ceil(idleHigh * 1.5 + 2);
        if (cfg.endPower < v) {
            add('startPower', v, t(`im Ruhezustand wurden bis ${r1(idleHigh)} W gemessen`, `up to ${r1(idleHigh)} W measured while idle`));
        }
    }

    // --- Start bestätigen: longer than short spikes while idle
    if (d.spikesIdle.length >= MIN.spikes) {
        const maxS = Math.max(...d.spikesIdle) / 1000;
        if (maxS >= cfg.startDelay * 0.8) {
            add('startDelay', ceilTo(maxS * 1.5 + 10, 10), t(`längste kurze Spitze ohne Programmstart: ${fmtSec(maxS)}`, `longest short spike without program start: ${fmtSec(maxS)}`));
        }
    }

    // --- Neustart bestätigen: longer than anti-crease drum turns
    if (d.spikesFinished.length >= MIN.spikes) {
        const maxS = Math.max(...d.spikesFinished) / 1000;
        if (maxS >= cfg.restartDelay * 0.8) {
            add('restartDelay', ceilTo(maxS * 1.5 + 15, 10), t(`längste Bewegung nach dem Ende (Knitterschutz): ${fmtSec(maxS)}`, `longest movement after the end (anti-crease): ${fmtSec(maxS)}`));
        }
    }

    // --- Mindestlaufzeit: well below the shortest real run
    if (d.durations.length >= MIN.runs) {
        const shortest = Math.min(...d.durations) / 1000;
        if (cfg.minRunTime > shortest * 0.6) {
            add('minRunTime', Math.max(60, floorTo(shortest * 0.4, 60)), t(`kürzester echter Lauf: ${fmtSec(shortest)}`, `shortest real run: ${fmtSec(shortest)}`));
        }
    }

    return out;
}

/**
 * Sensible range per threshold, from the same data and rules as advise().
 * The lower end is what advise() would suggest (never the raw measurement: that only invites a too tight value),
 * the upper end is where advise() would call the value too high. Shown under the field when there is no suggestion.
 *
 * @param {Record<string, any>} cfg resolved device config (current values)
 * @param {Record<string, number[]>} data collected data
 * @returns {Record<string, {lo?: number, hi?: number, note?: string, runs: number, wait?: boolean}>} per config key
 */
function ranges(cfg, data) {
    const d = normalizeData(data);
    const runs = d.durations.length;
    /** @type {Record<string, {lo?: number, hi?: number, note?: string, runs: number, wait?: boolean}>} */
    const out = {};
    const enoughRuns = runs >= MIN.runs;
    const set = (key, ok, v) => {
        if (!ok) {
            out[key] = { wait: true, runs };
        } else if (!(v.lo > v.hi)) {
            out[key] = { ...v, runs };
        }
    };
    const haveIdle = d.idle.length >= MIN.idle;
    const haveFin = d.finished.length >= MIN.finished;
    // the appliance drops below standby right after the end (plug reports 0 W): "finished" ends within a minute, so
    // there is nothing to measure and never will be; any value fits (shown as ✅ instead of waiting forever)
    const offAfterEnd = enoughRuns && d.finished.every(v => v <= 0 || v < cfg.standbyPower);
    const offNote = t('Gerät geht nach dem Ende direkt aus, jeder Wert passt', 'appliance switches off right after the end, any value fits');

    // Aus unter: between "switched off" and "finished (still on)"; only if both levels are clearly apart
    const lowFin = d.finished.filter(v => v < cfg.endPower);
    if (offAfterEnd) {
        set('standbyPower', true, { note: offNote });
    } else if (haveIdle && lowFin.length >= MIN.finished && enoughRuns) {
        const off = percentile([...d.idle, ...lowFin], 10);
        const on = percentile(lowFin, 75);
        if (on > off + 0.5 && (off <= 0 || on / off >= 1.3)) {
            // upper end with margin below the usual readings after the end, so they do not count as "off"
            // (25th percentile: single readings while switching off must not pull it down)
            // margin = 20 % of the gap between "off" and the usual level after the end (not of the level itself:
            // with a standby draw of 0.2 W and 1 W after the end, a fixed factor would be too strict)
            const usual = percentile(lowFin, 25);
            set('standbyPower', true, { lo: r1(Math.floor(off * 10) / 10 + 0.1), hi: r1(Math.floor((usual - (usual - off) * 0.2) * 10) / 10) });
        }
    } else {
        set('standbyPower', false);
    }

    // Ende unter: from the suggested minimum up to below "Start ab"
    if (offAfterEnd) {
        set('endPower', true, { note: offNote });
    } else if (haveFin && enoughRuns) {
        // readings after the end scatter (anti-crease, display): a tight value delays the end. So the lower end is
        // generous when there is room up to "Start ab", but never below the safe minimum (washers need low values)
        const fin = percentile(d.finished, 50);
        const p95 = percentile(d.finished, 95);
        const hi = cfg.startPower - (cfg.startPower >= 10 ? 1 : 0.1);
        const safe = Math.ceil(Math.max(fin * 1.5, fin + 2, p95 * 1.2) * 10) / 10;
        const generous = Math.ceil(Math.max(fin * 2, fin + 5, p95 * 1.5));
        set('endPower', true, { lo: r1(Math.ceil(Math.max(safe, Math.min(generous, hi / 2)) * 10) / 10), hi });
    } else {
        set('endPower', false);
    }

    // Start ab: from the suggested minimum, above "Ende unter"
    if (haveIdle && enoughRuns) {
        const idleHigh = percentile(d.idle, 95);
        set('startPower', true, { lo: Math.max(Math.ceil(idleHigh * 1.5 + 2), Math.floor(cfg.endPower) + 1) });
    } else {
        set('startPower', false);
    }

    // Ende bestätigen: from the suggested value up to "too slow"
    if (d.pauses.length >= MIN.runs) {
        const maxP = Math.max(...d.pauses.slice(-5)) / 1000;
        const ideal = Math.max(120, ceilTo(maxP * 1.3 + 60, 30));
        set('endDelay', true, { lo: ideal, hi: Math.max(ideal * 2.5, ideal + 300) });
    } else {
        set('endDelay', false);
    }

    // Mindestlaufzeit: up to 60 % of the shortest run
    if (enoughRuns) {
        set('minRunTime', true, { hi: floorTo((Math.min(...d.durations) / 1000) * 0.6, 60) });
    } else {
        set('minRunTime', false);
    }

    // Start / Neustart bestätigen: only short spikes count; none measured is fine as well
    const spikeRange = (key, spikes, add, none) => {
        if (spikes.length >= MIN.spikes) {
            set(key, true, { lo: ceilTo((Math.max(...spikes) / 1000) * 1.5 + add, 10) });
        } else {
            set(key, enoughRuns, { note: none });
        }
    };
    spikeRange('startDelay', d.spikesIdle, 10, t('kaum kurze Spitzen ohne Start gemessen', 'hardly any short spikes without a start'));
    spikeRange('restartDelay', d.spikesFinished, 15, t('kaum Bewegungen nach dem Ende gemessen', 'hardly any movements after the end'));
    return out;
}

/**
 * Text for a range from ranges(): ✅ when the value lies inside, ℹ️ otherwise, ⏳ while data is missing.
 *
 * @param {string} key config key
 * @param {{lo?: number, hi?: number, note?: string, runs: number, wait?: boolean} | undefined} r range
 * @param {number} value value in the field
 * @returns {string} text or ''
 */
function rangeText(key, r, value) {
    if (!r) {
        return '';
    }
    if (r.wait) {
        return r.runs < MIN.runs
            ? t(`⏳ noch zu wenig Daten (${r.runs} von ${MIN.runs} Läufen)`, `⏳ not enough data yet (${r.runs} of ${MIN.runs} runs)`)
            : t('⏳ noch zu wenig Messwerte', '⏳ not enough readings yet');
    }
    const runs = t(`${r.runs} Läufe`, `${r.runs} runs`);
    if (r.note) {
        return `✅ ${t('passt', 'fits')} (${runs}, ${r.note})`;
    }
    const isSec = UNIT[key] === 's';
    const f = v => (isSec ? fmtSec(v) : `${v} W`);
    let span;
    if (r.lo !== undefined && r.hi !== undefined) {
        span = `${r.lo}–${r.hi} ${UNIT[key]}`;
    } else if (r.lo !== undefined) {
        span = t(`ab ${f(r.lo)}`, `from ${f(r.lo)}`);
    } else {
        span = t(`bis ${f(r.hi)}`, `up to ${f(r.hi)}`);
    }
    const inside = Number.isFinite(value) && (r.lo === undefined || value >= r.lo) && (r.hi === undefined || value <= r.hi);
    return inside ? `✅ ${t('passt', 'fits')} (${runs}, ${t('sinnvoll', 'sensible')} ${span})` : `ℹ️ ${t('sinnvoll', 'sensible')} ${span} (${runs})`;
}

/**
 * One line per suggestion, for the text state and the admin.
 *
 * @param {Record<string, Suggestion>} sug suggestions
 * @param {Record<string, string>} labels key -> label
 * @param {boolean} [english] English words only, without the translated reason (for the log)
 * @returns {string} text ('' if none)
 */
function describe(sug, labels = t(LABELS_DE, LABELS_EN), english = false) {
    const tr = (de, en) => (english ? en : t(de, en));
    return KEYS.filter(k => sug[k])
        .map(
            k =>
                `${labels[k] || k}: ${sug[k].value} ${UNIT[k]} ${tr('statt', 'instead of')} ${sug[k].current} ${UNIT[k]} (${sug[k].source === 'learn' ? tr('Lernlauf: ', 'learning run: ') : ''}${english ? 'see admin' : sug[k].reason})`,
        )
        .join('\n');
}

/**
 * Short hint for one field (shown under the field in the admin).
 *
 * @param {Record<string, Suggestion>} sug suggestions
 * @param {string} key config key
 * @returns {string} hint or ''
 */
function hint(sug, key) {
    const s = sug && sug[key];
    return s ? `💡 ${s.source === 'learn' ? t('Lernlauf', 'Learning run') : t('Vorschlag', 'Suggestion')}: ${s.value} ${UNIT[key]} (${s.reason})` : '';
}

const EXTRA_DE = { minRunTime: 'kürzere Läufe werden ignoriert', restartDelay: 'im Status Fertig (Knitterschutz)' };
const EXTRA_EN = { minRunTime: 'shorter runs are ignored', restartDelay: 'in status finished (anti-crease)' };

/**
 * Text under a threshold field in the admin: default of the device type, plus a suggestion if any.
 *
 * @param {string} type device type (washer, dryer, dishwasher, custom)
 * @param {string} key config key
 * @param {Record<string, any> | null} sug suggestions of the device
 * @param {Record<string, string> | null} [matches] learning run: key -> reason, where the setting already fits
 * @param {Record<string, any> | null} [range] ranges() of the device (automatic suggestions)
 * @param {number} [value] value in the field (unsaved changes count)
 * @returns {string} text
 */
function fieldInfo(type, key, sug, matches, range, value) {
    const { PRESETS } = require('./presets');
    const preset = PRESETS[type] || PRESETS.custom;
    if (!KEYS.includes(key)) {
        return '';
    }
    const extra = t(EXTRA_DE, EXTRA_EN)[key];
    const parts = [`${t('Standard', 'Default')}: ${preset[key]}${extra ? ` – ${extra}` : ''}`];
    const h = hint(sug, key);
    if (h) {
        parts.push(h);
    } else if (matches && matches[key]) {
        parts.push(t(`✅ Lernlauf: deckt sich mit dem eingestellten Wert (${matches[key]})`, `✅ Learning run: matches the set value (${matches[key]})`));
    } else if (range && range[key]) {
        const txt = rangeText(key, range[key], Number.isFinite(value) ? value : preset[key]);
        if (txt) {
            parts.push(txt);
        }
    }
    return parts.join(' · ');
}

/**
 * Copy of a device row with all suggestions applied.
 *
 * @param {Record<string, any>} row device row from native.devices
 * @param {Record<string, {value: number}>} sug suggestions
 * @returns {Record<string, any>} new row
 */
function applyToRow(row, sug) {
    const out = { ...row };
    for (const k of KEYS) {
        if (sug && sug[k]) {
            out[k] = sug[k].value;
        }
    }
    return out;
}

const LABELS_DE = {
    startPower: 'Start ab',
    startDelay: 'Start bestätigen nach',
    endPower: 'Ende unter',
    endDelay: 'Ende bestätigen nach',
    standbyPower: 'Aus unter',
    minRunTime: 'Mindestlaufzeit',
    restartDelay: 'Neustart bestätigen nach',
};
const LABELS_EN = {
    startPower: 'Start above',
    startDelay: 'Confirm start after',
    endPower: 'End below',
    endDelay: 'Confirm end after',
    standbyPower: 'Off below',
    minRunTime: 'Minimum runtime',
    restartDelay: 'Confirm restart after',
};
const LABELS = LABELS_DE;

module.exports = { advise, ranges, rangeText, describe, hint, fieldInfo, applyToRow, emptyData, normalizeData, push, percentile, LIMITS, MIN, KEYS, UNIT, LABELS, LABELS_DE, LABELS_EN };
