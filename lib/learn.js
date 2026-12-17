'use strict';

const { t } = require('./i18n');

/*
 * Quick learning run ("Lernlauf"): the power readings between "start" and "stop" are kept
 * (only the changes the plug reports, bounded) and evaluated once into measurements.
 * The measurements are compared with the current settings every time, so a value that was
 * taken over shows "passt" instead of a suggestion. Nothing is changed automatically.
 */

const MAX_POINTS = 5000; // ~ one report every 30 s for 40 h
const MAX_LEARN_MS = 12 * 3600_000; // auto stop
const MIN_MAIN_MS = 3 * 60_000; // a program phase lasts at least 3 min
const MERGE_GAP_MS = 60_000; // short dips inside an active phase
const MIN_START_MS = 60_000;

const r1 = v => Math.round(v * 10) / 10;
const ceilTo = (v, step) => Math.ceil(v / step) * step;
const floorTo = (v, step) => Math.floor(v / step) * step;
// always seconds, like the fields, so the value can be compared directly
const fmtSec = s => `${Math.round(s)} s`;
const fmtDur = ms => {
    const m = Math.round(ms / 60000);
    return m >= 60 ? `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} min` : `${m} min`;
};

/** @returns {{startTs: number, points: number[][]}} new recording */
function startRecording(ts, power) {
    const rec = { startTs: ts, points: [] };
    if (Number.isFinite(power)) {
        rec.points.push([ts, power]);
    }
    return rec;
}

/**
 * @param {{points: number[][]}} rec recording
 * @param {number} ts time
 * @param {number} w power
 * @returns {boolean} false when the recording is full
 */
function addPoint(rec, ts, w) {
    if (!rec || !Number.isFinite(w) || !Number.isFinite(ts)) {
        return true;
    }
    const last = rec.points[rec.points.length - 1];
    if (last && ts < last[0]) {
        ts = last[0];
    }
    if (last && last[1] === w) {
        return true; // no change
    }
    rec.points.push([ts, w]);
    return rec.points.length < MAX_POINTS;
}

/**
 * Time-weighted pieces: each reading holds until the next one (or endTs).
 *
 * @param {number[][]} points [ts, w]
 * @param {number} endTs end of the recording
 * @returns {{from: number, to: number, w: number}[]} pieces
 */
function pieces(points, endTs) {
    const out = [];
    for (let i = 0; i < points.length; i++) {
        const from = points[i][0];
        const to = i + 1 < points.length ? points[i + 1][0] : Math.max(endTs, from);
        if (to > from) {
            out.push({ from, to, w: points[i][1] });
        }
    }
    return out;
}

/** contiguous ranges where test(w) is true, gaps shorter than mergeGap are bridged */
function ranges(ps, test, mergeGap = 0) {
    const out = [];
    for (const p of ps) {
        if (!test(p.w)) {
            continue;
        }
        const last = out[out.length - 1];
        if (last && p.from - last.to <= mergeGap) {
            last.to = p.to;
        } else {
            out.push({ from: p.from, to: p.to });
        }
    }
    return out;
}

/** time-weighted median of pieces */
function wMedian(ps) {
    if (!ps.length) {
        return NaN;
    }
    const s = [...ps].sort((a, b) => a.w - b.w);
    const total = s.reduce((n, p) => n + (p.to - p.from), 0);
    let acc = 0;
    for (const p of s) {
        acc += p.to - p.from;
        if (acc >= total / 2) {
            return p.w;
        }
    }
    return s[s.length - 1].w;
}

/** cut pieces to a time window */
function clip(ps, from, to) {
    return ps.map(p => ({ from: Math.max(p.from, from), to: Math.min(p.to, to), w: p.w })).filter(p => p.to > p.from);
}

/**
 * Evaluate a recording into measurements (independent of the current settings).
 *
 * @param {{startTs: number, points: number[][]}} rec recording
 * @param {number} endTs stop time
 * @returns {Record<string, any> & {error?: string}} measurements, or only an error text
 */
function evaluate(rec, endTs) {
    const ps = pieces(rec?.points || [], endTs);
    if (!ps.length) {
        return { error: t('Keine Messwerte aufgezeichnet.', 'No measurements recorded.') };
    }
    const maxW = Math.max(...ps.map(p => p.w));
    if (maxW < 10) {
        return { error: t(`Kein Programm erkannt (höchste Leistung ${r1(maxW)} W).`, `No program detected (highest power ${r1(maxW)} W).`) };
    }
    // "active" = clearly running; washer pauses (pump off) and the level after the end are far below
    const act = Math.max(5, Math.min(maxW * 0.05, 20));
    const segs = ranges(ps, w => w >= act, MERGE_GAP_MS);
    const long = segs.filter(s => s.to - s.from >= MIN_MAIN_MS);
    if (!long.length) {
        return { error: t('Kein Programm erkannt (keine Phase länger als 3 Minuten).', 'No program detected (no phase longer than 3 minutes).') };
    }
    const first = segs.find(s => s.to - s.from >= MIN_START_MS && s.from <= long[0].from) || long[0];
    const mainStart = first.from;
    const mainEnd = long[long.length - 1].to;
    const spikesBefore = segs.filter(s => s.to <= mainStart).map(s => (s.to - s.from) / 1000);
    const spikesAfter = segs.filter(s => s.from >= mainEnd).map(s => (s.to - s.from) / 1000);

    const low = w => w < act;
    const pre = clip(ps, rec.startTs, mainStart).filter(p => low(p.w));
    const post = clip(ps, mainEnd, endTs).filter(p => low(p.w));
    const all = [...pre, ...post];
    const off = all.length ? Math.min(...all.map(p => p.w)) : NaN;
    const idleHigh = pre.length ? Math.max(...pre.map(p => p.w)) : NaN;
    // level after the end while still switched on (without the switched-off part)
    const onAfter = post.filter(p => !Number.isFinite(off) || p.w > off * 1.3 + 0.3);
    const fin = onAfter.length ? wMedian(onAfter) : post.length ? wMedian(post) : NaN;
    const onLevels = [fin, ...pre.filter(p => !Number.isFinite(off) || p.w > off * 1.3 + 0.3).map(p => p.w)].filter(Number.isFinite);
    const on = onLevels.length ? Math.min(...onLevels) : NaN;
    const switchedOff = Number.isFinite(off) && Number.isFinite(on) && on > off + 0.5 && (off <= 0 || on / off >= 1.3);

    // pauses inside the program: below the learned "Ende unter"
    const base = Math.max(Number.isFinite(fin) ? fin : 0, Number.isFinite(idleHigh) ? idleHigh : 0);
    const endW = Math.max(r1(base * 1.5), r1(base + 2));
    const pauses = ranges(clip(ps, mainStart, mainEnd), w => w < endW).map(s => (s.to - s.from) / 1000);

    return {
        startTs: rec.startTs,
        endTs,
        mainStart,
        mainEnd,
        durationS: Math.round((mainEnd - mainStart) / 1000),
        maxW: r1(maxW),
        act: r1(act),
        off: Number.isFinite(off) ? r1(off) : null,
        on: switchedOff ? r1(on) : null,
        idleHigh: Number.isFinite(idleHigh) ? r1(idleHigh) : null,
        fin: Number.isFinite(fin) ? r1(fin) : null,
        maxPauseS: pauses.length ? Math.round(Math.max(...pauses)) : 0,
        maxSpikeS: spikesBefore.length ? Math.round(Math.max(...spikesBefore)) : null,
        maxCreaseS: spikesAfter.length ? Math.round(Math.max(...spikesAfter)) : null,
    };
}

/**
 * Compare measurements with the current settings.
 *
 * @param {Record<string, any>} m measurements from evaluate()
 * @param {Record<string, any>} cfg current device settings
 * @returns {Record<string, {value: number, current: number, reason: string, match: boolean}>} per config key
 */
function advise(m, cfg) {
    /** @type {Record<string, {value: number, current: number, reason: string, match: boolean}>} */
    const out = {};
    if (!m || m.error) {
        return out;
    }
    const put = (key, value, ok, reason) => {
        if (Number.isFinite(value)) {
            out[key] = { value, current: cfg[key], reason, match: !!ok || value === cfg[key] };
        }
    };
    const base = Math.max(m.fin ?? 0, m.idleHigh ?? 0);
    const haveLevel = m.fin !== null || m.idleHigh !== null;

    if (haveLevel) {
        const endV = Math.max(r1(base * 1.5), r1(base + 2));
        const startV = Math.max(Math.ceil(base * 1.5 + 2), Math.ceil(endV + 1));
        const lvl = [
            m.idleHigh !== null ? t(`vor dem Start bis ${m.idleHigh} W`, `up to ${m.idleHigh} W before the start`) : '',
            m.fin !== null ? t(`gemessen nach dem Ende: ${m.fin} W`, `measured after the end: ${m.fin} W`) : '',
        ]
            .filter(Boolean)
            .join(', ');
        put('startPower', startV, cfg.startPower > base * 1.2 && cfg.startPower < m.maxW * 0.5, lvl);
        if (m.fin !== null) {
            put('endPower', endV, cfg.endPower > m.fin * 1.2 && cfg.endPower < cfg.startPower, t(`gemessen nach dem Ende: ${m.fin} W`, `measured after the end: ${m.fin} W`));
        }
    }
    if (m.on !== null && m.off !== null) {
        put(
            'standbyPower',
            r1((m.off + m.on) / 2),
            cfg.standbyPower > m.off && cfg.standbyPower < m.on,
            t(`ausgeschaltet ${m.off} W, eingeschaltet ${m.on} W`, `switched off ${m.off} W, switched on ${m.on} W`),
        );
    }
    {
        const p = m.maxPauseS || 0;
        const ideal = Math.max(120, ceilTo(p * 1.3 + 60, 30));
        const ok = cfg.endDelay >= p * 1.15 + 30 && !(cfg.endDelay > ideal * 2.5 && cfg.endDelay - ideal > 300);
        put('endDelay', ideal, ok, p ? t(`längste Pause im Programm ${fmtSec(p)}`, `longest pause in the program ${fmtSec(p)}`) : t('keine Pause im Programm', 'no pause in the program'));
    }
    if (m.maxSpikeS !== null) {
        put(
            'startDelay',
            ceilTo(m.maxSpikeS * 1.5 + 10, 10),
            cfg.startDelay >= m.maxSpikeS * 1.2,
            t(`längste kurze Spitze vor dem Start ${fmtSec(m.maxSpikeS)}`, `longest short spike before the start ${fmtSec(m.maxSpikeS)}`),
        );
    }
    if (m.maxCreaseS !== null) {
        put(
            'restartDelay',
            ceilTo(m.maxCreaseS * 1.5 + 15, 10),
            cfg.restartDelay >= m.maxCreaseS * 1.2,
            t(`längste Bewegung nach dem Ende ${fmtSec(m.maxCreaseS)}`, `longest movement after the end ${fmtSec(m.maxCreaseS)}`),
        );
    }
    put('minRunTime', Math.max(60, floorTo(m.durationS * 0.4, 60)), cfg.minRunTime <= m.durationS * 0.6, t(`Programm dauerte ${fmtSec(m.durationS)}`, `program took ${fmtSec(m.durationS)}`));
    return out;
}

module.exports = { startRecording, addPoint, evaluate, advise, fmtDur, MAX_POINTS, MAX_LEARN_MS };
