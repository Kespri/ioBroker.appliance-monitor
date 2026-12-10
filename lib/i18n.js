'use strict';

const { NAMES } = require('./objnames');

/**
 * Language of texts the adapter creates itself (default messages, units, logs, admin replies).
 * German if the ioBroker system language is German, English otherwise.
 * Datapoint names are written in all 11 languages (German and English here, the rest in lib/objnames.js).
 */
/** @type {'de'|'en'} */
let lang = 'de';

/**
 * @param {string} [l] ioBroker system language (system.config common.language)
 * @returns {'de'|'en'} language used
 */
function setLanguage(l) {
    lang = String(l || '').toLowerCase() === 'de' ? 'de' : 'en';
    return lang;
}

/** @returns {'de'|'en'} current language */
const getLanguage = () => lang;

/**
 * Pick the text for the current language (also works for tables of texts).
 *
 * @template T
 * @param {T} de German text
 * @param {T} en English text
 * @returns {T} text
 */
const t = (de, en) => (lang === 'de' ? de : en);

/**
 * Datapoint name in all languages ioBroker recommends: German and English from the caller, the others from
 * lib/objnames.js (looked up by the English text). {0}, {1} … are replaced by the extra arguments; an argument
 * may itself be a multilingual name, then the matching language is used.
 *
 * @param {string} de German name
 * @param {string} en English name (key into the translation table)
 * @param {...(string|number|ioBroker.Translated)} args values for {0}, {1} …
 * @returns {ioBroker.Translated} ioBroker multilingual name
 */
const name = (de, en, ...args) => {
    /** @type {Record<string, string>} */
    const out = { en, de, ...(NAMES[en] || {}) };
    if (args.length) {
        for (const l of Object.keys(out)) {
            out[l] = out[l].replace(/\{(\d)\}/g, (_, i) => {
                const a = args[Number(i)];
                return a && typeof a === 'object' ? (a[l] ?? a.en) : String(a);
            });
        }
    }
    return /** @type {ioBroker.Translated} */ (out);
};

module.exports = { setLanguage, getLanguage, t, name };
