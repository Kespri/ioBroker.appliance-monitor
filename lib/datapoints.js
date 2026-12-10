'use strict';

const { t } = require('./i18n');

/*
 * Suggestions for the optional datapoints (energy counter, switch, reachability),
 * found in the same device as the power datapoint. Only shown, never written without a click.
 */

const FIELDS = ['energyId', 'switchId', 'reachId', 'pingId', 'offId'];
/** fields "Alle Vorschläge übernehmen" fills; pingId and offId write to the device, only on their own click */
const APPLY_ALL = ['energyId', 'switchId', 'reachId'];

const last = id => String(id).split('.').pop() || '';

/**
 * Device part of a datapoint id: adapter.instance.device (e.g. hm-rpc.1.0001A0B1C2D3E4).
 *
 * @param {string} powerId power datapoint
 * @returns {string} prefix ('' if the id is too short)
 */
function devicePrefix(powerId) {
    const parts = String(powerId || '')
        .trim()
        .split('.');
    if (parts.length < 3) {
        return '';
    }
    return parts.slice(0, Math.min(3, parts.length - 1)).join('.');
}

/** number of equal leading id parts */
function shared(a, b) {
    const x = a.split('.');
    const y = b.split('.');
    let n = 0;
    while (n < x.length && n < y.length && x[n] === y[n]) {
        n++;
    }
    return n;
}

/**
 * Homematic IP actuators report the real relay state in a read-only STATE channel below the virtual channels.
 *
 * @param {string} id candidate (…<n>.STATE)
 * @param {Record<string, any>} objects state objects of the device
 * @returns {boolean} a read-only STATE exists in a lower channel
 */
function readOnlyStateBelow(id, objects) {
    const m = /^(.*)\.(\d+)\.STATE$/.exec(id);
    if (!m) {
        return false;
    }
    for (let ch = Number(m[2]) - 1; ch >= 1; ch--) {
        const o = objects[`${m[1]}.${ch}.STATE`];
        if (o && o.common && o.common.write === false) {
            return true;
        }
    }
    return false;
}

/** score per field; null = not a candidate */
const RULES = {
    energyId(id, o) {
        const c = o.common || {};
        const name = last(id);
        if (c.type && c.type !== 'number') {
            return null;
        }
        if (/today|yesterday|day|month|year|week|reset|start/i.test(name)) {
            return null;
        }
        const unit = String(c.unit || '').toLowerCase();
        const role = String(c.role || '');
        let s = 0;
        if (unit === 'kwh' || unit === 'wh') {
            s += 3;
        }
        if (/^value\.energy|power\.consumption/.test(role)) {
            s += 2;
        }
        if (/^(energy_counter|energy|energy_total|total|energycounter)$/i.test(name)) {
            s += 2;
        }
        return s >= 3 ? s : null;
    },
    switchId(id, o) {
        const c = o.common || {};
        const name = last(id);
        if (c.type && c.type !== 'boolean') {
            return null;
        }
        if (/unreach|online|alive|available|reachable|connected|press|button|error|lowbat|install|pending|config/i.test(name)) {
            return null;
        }
        const role = String(c.role || '');
        const nameOk = /^(state|switch|power|on|relay)$/i.test(name);
        if (!nameOk && !/^switch/.test(role)) {
            return null;
        }
        // Homematic IP: 2.STATE (role state) = real relay state, 3..5.STATE = virtual channels -> equal score, lowest channel wins
        return (nameOk ? 2 : 0) + (/^switch/.test(role) || role === 'state' ? 2 : 0);
    },
    reachId(id, o) {
        const c = o.common || {};
        const name = last(id);
        const role = String(c.role || '');
        if (c.type && c.type !== 'boolean') {
            return null;
        }
        let s = 0;
        if (/^(unreach|online|alive|available|reachable|connected)$/i.test(name)) {
            s += 3;
        }
        if (/unreach|reachable|connected/.test(role)) {
            s += 2;
        }
        return s >= 3 ? s : null;
    },
    pingId(id, o) {
        // Homematic IP plugs: a virtual switch channel (3..5), the highest one is least likely in use;
        // writing "false" there does not switch the relay while channel 3 (OR) holds it
        const c = o.common || {};
        const m = /^hm-rpc\.\d+\.[^.]+\.(\d+)\.STATE$/.exec(id);
        if (!m || (c.type && c.type !== 'boolean') || Number(m[1]) < 4 || c.write === false) {
            return null;
        }
        return Number(m[1]);
    },
    offId(id, o) {
        // a writable switch; Homematic IP: virtual channel 3 (bonus in guess), never the read-only actual state
        const c = o.common || {};
        if (c.write === false) {
            return null;
        }
        return RULES.switchId(id, o);
    },
};

/**
 * Best datapoint per field in the device of the power datapoint.
 *
 * @param {string} powerId power datapoint
 * @param {Record<string, any>} objects state objects of the device (id -> object)
 * @returns {Record<string, {id: string, more: string[]} | null>} per field
 */
function guess(powerId, objects) {
    /** @type {Record<string, {id: string, more: string[]} | null>} */
    const out = {};
    const pid = String(powerId || '').trim();
    for (const f of FIELDS) {
        const list = [];
        for (const [id, o] of Object.entries(objects || {})) {
            if (id === pid || !o || (o.type && o.type !== 'state')) {
                continue;
            }
            let s = RULES[f](id, o);
            if (s !== null && f === 'pingId' && !readOnlyStateBelow(id, objects)) {
                continue; // only with a read-only status channel below (HmIP layout), never a real relay channel
            }
            if (s !== null && f === 'offId' && /\.3\.STATE$/.test(id) && readOnlyStateBelow(id, objects)) {
                s += 5; // Homematic IP: channel 3 is the usual switch channel (2 = read-only actual state)
            }
            if (s !== null) {
                // the energy counter normally sits in the same channel as the power
                const near = f === 'energyId' ? shared(id, pid) : 0;
                list.push({ id, s: s * 10 + near });
            }
        }
        list.sort((a, b) => b.s - a.s || a.id.localeCompare(b.id, 'en', { numeric: true }));
        out[f] = list.length ? { id: list[0].id, more: list.slice(1, 3).map(x => x.id) } : null;
    }
    return out;
}

const EXPLAIN_DE = {
    energyId: 'genauerer Verbrauch pro Lauf und Schutz vor falschem „fertig“, wenn Leistungswerte verloren gehen; leer = aus der Leistung berechnet',
    switchId: 'Steckdose während des Laufs ausgeschaltet = Pause (Solar, Nachtstrom)',
    reachId: 'nicht erreichbar während des Laufs = unterbrochen (Stromausfall), kein falsches „fertig“',
    pingId: 'Wirkt nur mit Erreichbarkeits-Datenpunkt. Nur einen Datenpunkt wählen, der nichts schaltet, z. B. HmIP-PSM: virtueller Kanal 4 oder 5.',
    offId: 'Schaltet die Steckdose aus, z. B. HmIP-PSM: Kanal 3. Wieder einschalten musst du selbst (App, Taster, Skript).',
};
const EXPLAIN_EN = {
    energyId: 'more accurate consumption per run and protection against a false “finished” when power values get lost; empty = calculated from the power',
    switchId: 'plug switched off during the run = pause (solar, night tariff)',
    reachId: 'unreachable during the run = interrupted (power outage), no false “finished”',
    pingId: 'Works only with a reachability datapoint. Choose a datapoint that switches nothing, e.g. HmIP-PSM: virtual channel 4 or 5.',
    offId: 'Switches the plug off, e.g. HmIP-PSM: channel 3. You switch it back on yourself (app, button, script).',
};

/**
 * @param {string} field datapoint field
 * @returns {string} explanation in the current language
 */
const explain = field => t(EXPLAIN_DE, EXPLAIN_EN)[field];

/**
 * Admin sends never saved fields as the text "undefined".
 *
 * @param {any} v value from jsonData
 * @returns {string} cleaned value
 */
function clean(v) {
    const s = String(v ?? '').trim();
    return s === 'undefined' || s === 'null' ? '' : s;
}

module.exports = { FIELDS, APPLY_ALL, EXPLAIN: EXPLAIN_DE, EXPLAIN_EN, explain, devicePrefix, guess, clean };
