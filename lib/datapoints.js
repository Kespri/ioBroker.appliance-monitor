'use strict';

const { t } = require('./i18n');

/*
 * Suggestions for the optional datapoints (energy counter, switch, reachability), searched next to the power
 * datapoint: first its own folder, then one folder up (there only datapoints that carry the device name, or
 * anything inside a technical device like hm-rpc.1.<serial>). Further away nothing is suggested: a wrong
 * suggestion is worse than none. Only shown, never written without a click.
 */

const FIELDS = ['energyId', 'switchId', 'reachId', 'pingId', 'offId'];
/** fields "Alle Vorschläge übernehmen" fills; pingId and offId write to the device, only on their own click */
const APPLY_ALL = ['energyId', 'switchId', 'reachId'];

const last = id => String(id).split('.').pop() || '';

/** channel folder of a technical device: hm-rpc …<serial>.6, Shelly Relay0, Tasmota/MQTT …relay.0 */
const CHANNEL = /^(\d+|(relay|channel|output)\d*|(ch|out|switch|port)\d+)$/i;
/** generic words in datapoint names that say nothing about the device */
const GENERIC = new Set(['power', 'leistung', 'watt', 'w', 'p', 'act', 'actual', 'current', 'value', 'state', 'status', 'energy', 'load', 'total', 'consumption', 'meter']);

/**
 * Words of an id part or a name, lower case: "Schalter-Trockner" -> ["schalter", "trockner"].
 *
 * @param {string} s id part
 * @returns {string[]} words with at least 3 letters, no plain numbers
 */
function words(s) {
    return String(s || '')
        .toLowerCase()
        .split(/[.\-_ #]+/)
        .filter(w => w.length >= 3 && !/^\d+$/.test(w));
}

/**
 * Does the candidate carry all words of the device name ("Trockner" in "Waschküche.Schalter-Trockner.State")?
 * Compound words count: "trocknerschalter" matches "trockner".
 *
 * @param {string[]} need words of the device folder
 * @param {string} rel candidate id below the search prefix
 * @returns {boolean} match
 */
function carries(need, rel) {
    const have = words(rel);
    return need.every(n => have.some(h => h === n || h.startsWith(n) || h.endsWith(n)));
}

/**
 * Where to look for the optional datapoints, nearest first.
 *
 * Level 0: the folder of the power datapoint (alias.0.Haus.EG.Waschküche.Trockner, hm-rpc.1.<serial>.6).
 * Level 1: one folder up. If the power lies in a channel folder (a number, Relay0 …) the whole device counts; if it
 * lies in a named folder (Trockner) only datapoints that carry that name, because the folder above may hold the whole
 * room. Nothing beyond: the further away, the less likely a match belongs to this plug.
 *
 * @param {string} powerId power datapoint
 * @returns {{prefix: string, need: string[] | null}[]} search levels; need = words the candidate must carry
 */
function levels(powerId) {
    const parts = String(powerId || '')
        .trim()
        .split('.');
    /** @type {{prefix: string, need: string[] | null}[]} */
    const out = [];
    if (parts.length < 4) {
        return out; // adapter.instance.state: no device folder
    }
    out.push({ prefix: parts.slice(0, -1).join('.'), need: null });
    if (parts.length >= 5) {
        const up = parts.slice(0, -2).join('.');
        const folder = parts[parts.length - 2];
        if (CHANNEL.test(folder)) {
            out.push({ prefix: up, need: null }); // channel of a device: the whole device counts
        } else {
            const need = words(folder);
            if (need.length) {
                out.push({ prefix: up, need }); // named device folder: one up only with its name
            }
        }
    }
    return out;
}

/**
 * Widest prefix to load the objects for guess(): the outermost search level ('' if the id is too short).
 *
 * @param {string} powerId power datapoint
 * @returns {string} prefix
 */
function devicePrefix(powerId) {
    const lv = levels(powerId);
    return lv.length ? lv[lv.length - 1].prefix : '';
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
 * Best datapoint per field next to the power datapoint, nearest level first (see levels()).
 *
 * @param {string} powerId power datapoint
 * @param {Record<string, any>} objects state objects around the power datapoint (id -> object)
 * @returns {Record<string, {id: string, more: string[]} | null>} per field; more = alternatives of the same level
 */
function guess(powerId, objects) {
    /** @type {Record<string, {id: string, more: string[]} | null>} */
    const out = {};
    const pid = String(powerId || '').trim();
    const own = words(last(pid)).filter(w => !GENERIC.has(w)); // device words in the power name (Trockner_Power)
    const lv = levels(pid);
    for (const f of FIELDS) {
        out[f] = null;
        for (const { prefix, need } of lv) {
            const list = [];
            for (const [id, o] of Object.entries(objects || {})) {
                if (id === pid || !o || (o.type && o.type !== 'state') || !id.startsWith(`${prefix}.`)) {
                    continue;
                }
                const rel = id.slice(prefix.length + 1);
                if (need && !carries(need, rel)) {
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
                    // nearest wins: same channel as the power, then a shared device word in the name
                    const near = shared(id, pid);
                    const word = own.length && carries(own, last(id)) ? 1 : 0;
                    list.push({ id, s: s * 10 + near + word });
                }
            }
            if (list.length) {
                list.sort((a, b) => b.s - a.s || a.id.localeCompare(b.id, 'en', { numeric: true }));
                out[f] = { id: list[0].id, more: list.slice(1, 3).map(x => x.id) };
                break;
            }
        }
    }
    return out;
}

/**
 * Target of an alias datapoint (common.alias.id, read side), '' if none.
 *
 * @param {any} obj state object
 * @returns {string} target id
 */
function aliasTarget(obj) {
    const a = obj && obj.common && obj.common.alias;
    const id = a && (typeof a.id === 'string' ? a.id : a.id && a.id.read);
    return typeof id === 'string' ? id.trim() : '';
}

/**
 * Fill empty fields from the guess on the alias target. Found target datapoints are mapped back to an alias
 * pointing at them (from the alias objects) where one exists, otherwise the real id is suggested.
 *
 * @param {Record<string, {id: string, more: string[]} | null>} g guess on the alias power datapoint
 * @param {Record<string, {id: string, more: string[]} | null>} gt guess on the target power datapoint
 * @param {Record<string, any>} aliasObjects alias objects loaded for g
 * @returns {Record<string, {id: string, more: string[]} | null>} merged guess
 */
function mergeAlias(g, gt, aliasObjects) {
    /** @type {Record<string, string>} */
    const back = {};
    for (const [id, o] of Object.entries(aliasObjects || {})) {
        const tgt = aliasTarget(o);
        if (tgt && !back[tgt]) {
            back[tgt] = id;
        }
    }
    const map = id => back[id] || id;
    /** @type {Record<string, {id: string, more: string[]} | null>} */
    const out = { ...g };
    for (const f of FIELDS) {
        if (!out[f] && gt && gt[f]) {
            out[f] = { id: map(gt[f].id), more: gt[f].more.map(map) };
        }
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

module.exports = { FIELDS, APPLY_ALL, EXPLAIN: EXPLAIN_DE, EXPLAIN_EN, explain, levels, devicePrefix, guess, aliasTarget, mergeAlias, clean };
