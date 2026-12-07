'use strict';

const { getLanguage } = require('./i18n');

/**
 * Default thresholds per device type.
 * Times in seconds, power in watts.
 * Every value can be overridden per device in the admin UI (empty field = preset).
 */
const PRESETS = {
    washer: {
        label: 'Waschmaschine',
        startPower: 10, // W  - above this the machine is considered "working"
        startDelay: 30, // s  - must stay above startPower this long
        endPower: 4, // W  - below this the program is considered "done"
        endDelay: 420, // s  - must stay below endPower this long (soaking pauses!)
        standbyPower: 0.8, // W  - below this the machine is switched off / door opened
        minRunTime: 300, // s  - shorter runs are ignored (false start)
        restartDelay: 30, // s  - start confirmation while status is "finished"
        startText: '{name} wurde gestartet.',
        endText: '{name} ist fertig. Laufzeit {duration}, Verbrauch {energy}, Kosten {cost}.',
        reminderText: 'Erinnerung: {name} ist seit {sinceEnd} fertig und wurde noch nicht ausgeräumt.',
        abortText: '{name} wurde nach {duration} abgebrochen.',
        soonText: '{name} ist in etwa {remaining} fertig.',
        pauseText: '{name} ist pausiert.',
        resumeText: '{name} läuft weiter.',
        outageText: '{name}: Stromausfall, das Programm ist unterbrochen.',
        outageEndText: '{name} hat wieder Strom und läuft weiter.',
        plugOffText: '{name}: Steckdose ausgeschaltet, um Strom zu sparen.',
    },
    dryer: {
        label: 'Tumbler',
        startPower: 60,
        startDelay: 60,
        endPower: 15,
        endDelay: 300,
        standbyPower: 0.8,
        minRunTime: 600,
        restartDelay: 150, // anti-crease drum turns must not count as new start
        startText: '{name} wurde gestartet.',
        endText: '{name} ist fertig. Laufzeit {duration}, Verbrauch {energy}, Kosten {cost}.',
        reminderText: 'Erinnerung: {name} ist seit {sinceEnd} fertig und wurde noch nicht ausgeräumt.',
        abortText: '{name} wurde nach {duration} abgebrochen.',
        soonText: '{name} ist in etwa {remaining} fertig.',
        pauseText: '{name} ist pausiert.',
        resumeText: '{name} läuft weiter.',
        outageText: '{name}: Stromausfall, das Programm ist unterbrochen.',
        outageEndText: '{name} hat wieder Strom und läuft weiter.',
        plugOffText: '{name}: Steckdose ausgeschaltet, um Strom zu sparen.',
    },
    dishwasher: {
        label: 'Geschirrspüler',
        startPower: 15,
        startDelay: 60,
        endPower: 3,
        endDelay: 900,
        standbyPower: 0.5,
        minRunTime: 900,
        restartDelay: 60,
        startText: '{name} wurde gestartet.',
        endText: '{name} ist fertig. Laufzeit {duration}, Verbrauch {energy}, Kosten {cost}.',
        reminderText: 'Erinnerung: {name} ist seit {sinceEnd} fertig und wurde noch nicht ausgeräumt.',
        abortText: '{name} wurde nach {duration} abgebrochen.',
        soonText: '{name} ist in etwa {remaining} fertig.',
        pauseText: '{name} ist pausiert.',
        resumeText: '{name} läuft weiter.',
        outageText: '{name}: Stromausfall, das Programm ist unterbrochen.',
        outageEndText: '{name} hat wieder Strom und läuft weiter.',
        plugOffText: '{name}: Steckdose ausgeschaltet, um Strom zu sparen.',
    },
    custom: {
        label: 'Gerät',
        startPower: 20,
        startDelay: 30,
        endPower: 5,
        endDelay: 120,
        standbyPower: 0.5,
        minRunTime: 60,
        restartDelay: 30,
        startText: '{name} wurde gestartet.',
        endText: '{name} ist fertig. Laufzeit {duration}, Verbrauch {energy}.',
        reminderText: 'Erinnerung: {name} ist seit {sinceEnd} fertig.',
        abortText: '{name} wurde nach {duration} abgebrochen.',
        soonText: '{name} ist in etwa {remaining} fertig.',
        pauseText: '{name} ist pausiert.',
        resumeText: '{name} läuft weiter.',
        outageText: '{name}: Stromausfall, das Programm ist unterbrochen.',
        outageEndText: '{name} hat wieder Strom und läuft weiter.',
        plugOffText: '{name}: Steckdose ausgeschaltet, um Strom zu sparen.',
    },
};

/** English default texts (system language not German); custom devices get the shorter variants */
const EN_TEXTS = {
    startText: '{name} has started.',
    endText: '{name} is finished. Runtime {duration}, consumption {energy}, cost {cost}.',
    reminderText: 'Reminder: {name} has been finished for {sinceEnd} and is not emptied yet.',
    abortText: '{name} was aborted after {duration}.',
    soonText: '{name} will be finished in about {remaining}.',
    pauseText: '{name} is paused.',
    resumeText: '{name} is running again.',
    outageText: '{name}: power outage, the program is interrupted.',
    outageEndText: '{name} has power again and continues.',
    plugOffText: '{name}: plug switched off to save power.',
};
const EN_TEXTS_CUSTOM = { ...EN_TEXTS, endText: '{name} is finished. Runtime {duration}, consumption {energy}.', reminderText: 'Reminder: {name} has been finished for {sinceEnd}.' };

/**
 * Default text of a device type in the current language.
 *
 * @param {string} type device type
 * @param {string} key text key (startText, ...)
 * @returns {string} text
 */
function presetText(type, key) {
    if (getLanguage() === 'de') {
        return (PRESETS[type] || PRESETS.custom)[key];
    }
    return (type === 'custom' || !PRESETS[type] ? EN_TEXTS_CUSTOM : EN_TEXTS)[key];
}

const NUMERIC_KEYS = ['startPower', 'startDelay', 'endPower', 'endDelay', 'standbyPower', 'minRunTime', 'restartDelay'];
const TEXT_KEYS = ['startText', 'endText', 'reminderText', 'abortText', 'soonText', 'pauseText', 'resumeText', 'outageText', 'outageEndText', 'plugOffText'];
/** Pause longer than this (hours) -> aborted; 0 = no limit */
const DEFAULT_MAX_PAUSE_HOURS = 12;
/** Power outage: a run stays "interrupted" this long (minutes), then it is aborted; 0 = outage detection off */
const DEFAULT_OUTAGE_MAX = 720;
const OUTAGE_MAX_LIMIT = 2880;
/** reachability datapoint: which value means "not reachable" */
const REACH_MODES = ['auto', 'true', 'false'];
/** message (WhatsApp & Co.) variant of each text key */
const msgKey = k => `msg${k.charAt(0).toUpperCase()}${k.slice(1)}`;
const MSG_TEXT_KEYS = TEXT_KEYS.map(msgKey);
const hasText = v => typeof v === 'string' && v.trim() !== '';

/**
 * Merge the device configuration from the admin UI with the type preset.
 * Empty / invalid numbers fall back to the preset.
 *
 * Texts:
 *   speech  = device text  > global text  > preset
 *   message = device message text > device text > global message text > global text > preset
 *
 * @param {Record<string, any>} dev device row from native.devices
 * @param {Record<string, any>} [globals] global default texts (same keys: startText, msgStartText, ...)
 * @returns {Record<string, any>} complete device configuration
 */
/**
 * Value typed in the admin for a datapoint: true/false, number or text; empty = false.
 *
 * @param {any} raw value
 * @returns {boolean|number|string} value to write
 */
function parseValue(raw) {
    if (typeof raw === 'boolean' || typeof raw === 'number') {
        return raw;
    }
    const t = String(raw ?? '').trim();
    if (t === '' || t.toLowerCase() === 'false') {
        return false;
    }
    if (t.toLowerCase() === 'true') {
        return true;
    }
    const n = Number(t.replace(',', '.'));
    return Number.isFinite(n) ? n : t;
}

/** @param {any} raw value from the admin @returns {number} number or NaN (empty) */
const num = raw => (raw === '' || raw === null || raw === undefined ? NaN : Number(String(raw).replace(',', '.')));

function resolveDevice(dev, globals = {}) {
    const preset = PRESETS[dev.type] || PRESETS.custom;
    const out = { ...dev, type: PRESETS[dev.type] ? dev.type : 'custom' };
    for (const k of NUMERIC_KEYS) {
        const raw = dev[k];
        const n = raw === '' || raw === null || raw === undefined ? NaN : Number(String(raw).replace(',', '.'));
        out[k] = Number.isFinite(n) && n >= 0 ? n : preset[k];
    }
    for (const k of TEXT_KEYS) {
        const m = msgKey(k);
        const speech = [dev[k], globals[k]].find(hasText);
        const message = [dev[m], dev[k], globals[m], globals[k]].find(hasText);
        out[k] = speech ? speech.trim() : presetText(out.type, k);
        out[m] = message ? message.trim() : out[k];
    }
    // "Fertig-Status beenden": auto (switch off or confirm) / manual (confirm only); old checkbox emptiedOnPowerOff
    out.finishReset = dev.finishReset === 'manual' || dev.finishReset === 'auto' ? dev.finishReset : dev.emptiedOnPowerOff === false ? 'manual' : 'auto';
    const mp = num(dev.maxPauseHours);
    out.maxPauseHours = Number.isFinite(mp) && mp >= 0 ? mp : DEFAULT_MAX_PAUSE_HOURS;
    // reminder per device: empty = global value (null)
    for (const k of ['reminderInterval', 'reminderCount']) {
        const n = num(dev[k]);
        out[k] = Number.isFinite(n) && n >= 0 ? n : null;
    }
    // energy counter also checks the end (lost power messages); on unless switched off explicitly
    out.counterCheck = !(dev.counterCheck === false || dev.counterCheck === 'false');
    out.switchId = typeof dev.switchId === 'string' ? dev.switchId.trim() : '';
    // liveness query during radio silence: datapoint + value (text "false"/"true"/number/text, empty = false)
    out.pingId = typeof dev.pingId === 'string' ? dev.pingId.trim() : '';
    out.pingValue = parseValue(dev.pingValue);
    // power saving: switch the plug off after this many minutes in status "off" (empty/0 = never)
    out.offId = typeof dev.offId === 'string' ? dev.offId.trim() : '';
    out.offValue = parseValue(dev.offValue);
    const oa = num(dev.offAfterMin);
    out.offAfterMin = Number.isFinite(oa) && oa > 0 ? oa : 0;
    // power outage: reachability datapoint, per device limit (empty = global value, null)
    out.reachId = typeof dev.reachId === 'string' ? dev.reachId.trim() : '';
    out.reachMode = REACH_MODES.includes(dev.reachMode) ? dev.reachMode : 'auto';
    const om = num(dev.outageMax);
    out.outageMax = Number.isFinite(om) && om >= 0 ? Math.min(om, OUTAGE_MAX_LIMIT) : null;
    // source: power of a measuring plug (default) or status datapoint of the appliance (e.g. HomeConnect)
    out.source = dev.source === 'state' ? 'state' : 'power';
    out.stateId = typeof dev.stateId === 'string' ? dev.stateId.trim() : '';
    out.remainingId = typeof dev.remainingId === 'string' ? dev.remainingId.trim() : '';
    out.remainingUnit = dev.remainingUnit === 'min' ? 'min' : 's';
    // sanity: hysteresis must make sense
    if (out.endPower > out.startPower) {
        out.endPower = out.startPower;
    }
    if (out.standbyPower > out.endPower) {
        out.standbyPower = out.endPower;
    }
    return out;
}

/**
 * Global outage limit from the admin (tab Allgemein).
 *
 * @param {any} raw value
 * @returns {number} minutes (0..2880), default 720
 */
function globalOutageMax(raw) {
    const n = num(raw);
    return Number.isFinite(n) && n >= 0 ? Math.min(n, OUTAGE_MAX_LIMIT) : DEFAULT_OUTAGE_MAX;
}

/**
 * Does this value of the reachability datapoint mean "not reachable"?
 *
 * @param {string} id datapoint id
 * @param {string} mode auto | true | false (value that means "not reachable")
 * @param {any} val state value
 * @returns {boolean | null} true = not reachable, null = unknown value
 */
function isUnreachable(id, mode, val) {
    if (val === null || val === undefined || val === '') {
        return null;
    }
    const on = val === true || val === 1 || /^(true|on|1)$/i.test(String(val).trim());
    // auto: UNREACH (Homematic) -> true = gone; online / alive / available ... -> true = there
    const unreachValue = mode === 'true' ? true : mode === 'false' ? false : /unreach/i.test(id);
    return on === unreachValue;
}

module.exports = {
    PRESETS,
    presetText,
    resolveDevice,
    globalOutageMax,
    isUnreachable,
    NUMERIC_KEYS,
    TEXT_KEYS,
    MSG_TEXT_KEYS,
    msgKey,
    DEFAULT_MAX_PAUSE_HOURS,
    DEFAULT_OUTAGE_MAX,
    OUTAGE_MAX_LIMIT,
};
