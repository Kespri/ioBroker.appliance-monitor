'use strict';

/**
 * Language of texts the adapter creates itself (default messages, units, logs, admin replies).
 * German if the ioBroker system language is German, English otherwise.
 * Datapoint names are written in both languages ({ en, de }).
 */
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
 * Pick the text for the current language.
 *
 * @param {string} de German text
 * @param {string} en English text
 * @returns {string} text
 */
const t = (de, en) => (lang === 'de' ? de : en);

/**
 * Datapoint name in both languages.
 *
 * @param {string} de German name
 * @param {string} en English name
 * @returns {{en: string, de: string}} ioBroker multilingual name
 */
const name = (de, en) => ({ en, de });

module.exports = { setLanguage, getLanguage, t, name };
