'use strict';

const { getLanguage } = require('./i18n');

/**
 * Words and units used to build durations, energy, money and times.
 * Every entry can be overridden in the admin (tab "Wörter & Einheiten").
 * Templates use {n} for the number; short durations use {m}, {h}, {mm}.
 *
 * @typedef {object} Words
 * @property {string} hourOne "{n} hour"
 * @property {string} hourMany "{n} hours"
 * @property {string} minuteOne "{n} minute"
 * @property {string} minuteMany "{n} minutes"
 * @property {string} lessThanMinute text below one minute
 * @property {string} joiner between hours and minutes
 * @property {string} shortMin "{m} min"
 * @property {string} shortHours "{h}:{mm} h"
 * @property {string} wh "{n} watt-hours"
 * @property {string} kwh "{n} kilowatt-hours"
 * @property {string} decimal decimal separator
 * @property {string} timeFormat "24h" or "12h"
 * @property {string} dateFormat tokens DD, MM, YYYY, YY
 */

/** @type {Readonly<Words>} */
const DEFAULT_WORDS = Object.freeze({
    hourOne: '{n} Stunde',
    hourMany: '{n} Stunden',
    minuteOne: '{n} Minute',
    minuteMany: '{n} Minuten',
    lessThanMinute: 'weniger als 1 Minute',
    joiner: ' ', // between hours and minutes, e.g. " e " in Italian
    shortMin: '{m} min',
    shortHours: '{h}:{mm} h',
    wh: '{n} Wattstunden',
    kwh: '{n} Kilowattstunden',
    decimal: ',',
    timeFormat: '24h', // or "12h"
    dateFormat: 'DD.MM.', // tokens DD, MM, YYYY, YY
});

/**
 * English defaults (system language not German)
 *
 * @type {Readonly<Words>}
 */
const DEFAULT_WORDS_EN = Object.freeze({
    ...DEFAULT_WORDS,
    hourOne: '{n} hour',
    hourMany: '{n} hours',
    minuteOne: '{n} minute',
    minuteMany: '{n} minutes',
    lessThanMinute: 'less than 1 minute',
    wh: '{n} watt-hours',
    kwh: '{n} kilowatt-hours',
    decimal: '.',
    dateFormat: 'DD/MM',
});

/**
 * Default money words per currency code: main unit and sub unit (used below 1).
 *
 * @type {Readonly<Record<string, {main: string, sub: string}>>}
 */
const CURRENCY_WORDS = Object.freeze({
    CHF: { main: '{n} Franken', sub: '{n} Rappen' },
    EUR: { main: '{n} Euro', sub: '{n} Cent' },
    GBP: { main: '{n} Pfund', sub: '{n} Pence' },
    USD: { main: '{n} Dollar', sub: '{n} Cent' },
});
/** @type {Readonly<Record<string, {main: string, sub: string}>>} */
const CURRENCY_WORDS_EN = Object.freeze({
    CHF: { main: '{n} francs', sub: '{n} centimes' },
    EUR: { main: '{n} euros', sub: '{n} cents' },
    GBP: { main: '{n} pounds', sub: '{n} pence' },
    USD: { main: '{n} dollars', sub: '{n} cents' },
});

/** @returns {Readonly<typeof DEFAULT_WORDS>} default words in the current language */
const defaultWords = () => (getLanguage() === 'de' ? DEFAULT_WORDS : DEFAULT_WORDS_EN);
/** @returns {Readonly<typeof CURRENCY_WORDS>} money words in the current language */
const currencyWords = () => (getLanguage() === 'de' ? CURRENCY_WORDS : CURRENCY_WORDS_EN);

/** Currency signs as used in the ioBroker system settings -> code */
const CURRENCY_SIGNS = Object.freeze({ '€': 'EUR', $: 'USD', '£': 'GBP', 'FR.': 'CHF', FR: 'CHF', 'SFR.': 'CHF', SFR: 'CHF' });

/**
 * @param {string} c currency code or sign
 * @returns {string} upper-case code ('' if empty)
 */
const currencyCode = c => {
    const u = String(c || '')
        .trim()
        .toUpperCase();
    return CURRENCY_SIGNS[u] || u;
};

const nonEmpty = v => typeof v === 'string' && v.trim() !== '';

/**
 * Replace {key} in a template; unknown keys stay untouched.
 *
 * @param {string} tpl template
 * @param {Record<string, string|number>} vars values
 * @returns {string} result
 */
function fill(tpl, vars) {
    return String(tpl).replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m));
}

/**
 * Create a formatter with (partially) overridden words.
 *
 * @param {Partial<typeof DEFAULT_WORDS> & {currency?: string, costMain?: string, costSub?: string}} [opts] overrides; empty strings = default
 * @returns {{duration: (ms: number) => string, durationShort: (ms: number) => string, energy: (wh: number) => string, cost: (amount: number) => string, time: (ts: number) => string, date: (ts: number) => string, number: (v: number, digits?: number) => string, words: Record<string, string>}} formatter
 */
function createFormatter(opts = {}) {
    const w = { ...defaultWords() };
    for (const k of Object.keys(DEFAULT_WORDS)) {
        const v = opts[k];
        if (k === 'joiner') {
            // a single space is a valid value, so do not trim here
            if (typeof v === 'string' && v !== '') {
                w.joiner = v;
            }
        } else if (nonEmpty(v)) {
            w[k] = String(v).trim();
        }
    }
    w.timeFormat = String(w.timeFormat).toLowerCase() === '12h' ? '12h' : '24h';

    // shown as entered (e.g. "€"); words looked up by code; empty = amount without unit
    const currency = String(opts.currency ?? '').trim();
    const code = currencyCode(currency);
    const cw = currencyWords()[code] || (currency ? { main: `{n} ${currency}`, sub: '' } : { main: '{n}', sub: '' });
    const costMain = nonEmpty(opts.costMain) ? String(opts.costMain).trim() : cw.main;
    // costSub: explicit "-" disables the sub unit
    let costSub = nonEmpty(opts.costSub) ? String(opts.costSub).trim() : cw.sub;
    if (costSub === '-') {
        costSub = '';
    }

    const number = (v, digits = 2) => (Number(v) || 0).toFixed(digits).replace('.', w.decimal);

    return {
        words: { ...w, costMain, costSub, currency },
        number,

        duration(ms) {
            const totalMin = Math.round(Math.max(0, Number(ms) || 0) / 60000);
            if (totalMin < 1) {
                return w.lessThanMinute;
            }
            const h = Math.floor(totalMin / 60);
            const m = totalMin % 60;
            const parts = [];
            if (h) {
                parts.push(fill(h === 1 ? w.hourOne : w.hourMany, { n: h }));
            }
            if (m) {
                parts.push(fill(m === 1 ? w.minuteOne : w.minuteMany, { n: m }));
            }
            return parts.join(w.joiner);
        },

        durationShort(ms) {
            const totalMin = Math.round(Math.max(0, Number(ms) || 0) / 60000);
            if (totalMin < 60) {
                return fill(w.shortMin, { m: totalMin, n: totalMin });
            }
            const h = Math.floor(totalMin / 60);
            const m = totalMin % 60;
            return fill(w.shortHours, { h, m, mm: String(m).padStart(2, '0') });
        },

        energy(wh) {
            const v = Math.max(0, Number(wh) || 0);
            if (v < 100) {
                return fill(w.wh, { n: Math.round(v) });
            }
            return fill(w.kwh, { n: number(v / 1000, 2) });
        },

        cost(amount) {
            const v = Math.max(0, Number(amount) || 0);
            if (costSub && v < 1) {
                return fill(costSub, { n: Math.round(v * 100) });
            }
            return fill(costMain, { n: number(v, 2) });
        },

        date(ts) {
            const d = new Date(ts);
            return w.dateFormat
                .replace(/YYYY/g, String(d.getFullYear()))
                .replace(/YY/g, String(d.getFullYear()).slice(-2))
                .replace(/MM/g, String(d.getMonth() + 1).padStart(2, '0'))
                .replace(/DD/g, String(d.getDate()).padStart(2, '0'));
        },

        time(ts) {
            const d = new Date(ts);
            const mm = String(d.getMinutes()).padStart(2, '0');
            if (w.timeFormat === '12h') {
                const h = d.getHours() % 12 || 12;
                return `${h}:${mm} ${d.getHours() < 12 ? 'AM' : 'PM'}`;
            }
            return `${String(d.getHours()).padStart(2, '0')}:${mm}`;
        },
    };
}

// defaults of the current language, kept as plain functions for convenience
const formatDuration = ms => createFormatter().duration(ms);
const formatDurationShort = ms => createFormatter().durationShort(ms);
const formatEnergy = wh => createFormatter().energy(wh);
const formatCost = (amount, currency) => createFormatter({ currency }).cost(amount);
const formatTime = ts => createFormatter().time(ts);

/**
 * Replace {placeholders}. Unknown placeholders are left empty, double spaces removed.
 *
 * @param {string} template text with {name}, {duration}, ...
 * @param {Record<string, string|number>} vars values
 * @returns {string} final text
 */
function render(template, vars) {
    return String(template || '')
        .replace(/\{(\w+)\}/g, (_, k) => (vars[k] !== undefined && vars[k] !== null ? String(vars[k]) : ''))
        .replace(/[ \t]{2,}/g, ' ')
        .replace(/[ \t]+([.,!?])/g, '$1')
        .trim();
}

/**
 * Is the given time inside the window "HH:MM".."HH:MM" (window may cross midnight)?
 *
 * @param {string} from start "22:00"
 * @param {string} to end "07:00"
 * @param {Date} [date] point in time
 * @returns {boolean} true if inside; false if window is empty/invalid
 */
function inTimeWindow(from, to, date = new Date()) {
    const parse = s => {
        const m = /^(\d{1,2}):(\d{2})$/.exec(String(s || '').trim());
        return m ? Number(m[1]) * 60 + Number(m[2]) : null;
    };
    const f = parse(from);
    const t = parse(to);
    if (f === null || t === null || f === t) {
        return false;
    }
    const n = date.getHours() * 60 + date.getMinutes();
    return f < t ? n >= f && n < t : n >= f || n < t;
}

/**
 * Milliseconds until the next local clock time "HH:MM" (always in the future, at most 24 h).
 *
 * @param {string} hhmm time "07:00"
 * @param {Date} [date] now
 * @returns {number | null} ms, null if the time is invalid
 */
function msUntilTime(hhmm, date = new Date(Date.now())) {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || '').trim());
    if (!m) {
        return null;
    }
    const next = new Date(date.getTime());
    next.setHours(Number(m[1]), Number(m[2]), 0, 0);
    if (next.getTime() <= date.getTime()) {
        next.setDate(next.getDate() + 1);
    }
    return next.getTime() - date.getTime();
}

module.exports = {
    DEFAULT_WORDS,
    DEFAULT_WORDS_EN,
    CURRENCY_WORDS,
    defaultWords,
    currencyCode,
    createFormatter,
    formatDuration,
    formatDurationShort,
    formatEnergy,
    formatCost,
    formatTime,
    render,
    inTimeWindow,
    msUntilTime,
};
