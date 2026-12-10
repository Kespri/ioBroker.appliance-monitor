'use strict';

const { t } = require('./i18n');

/*
 * Recipient tables for the message services (one table per service, one row per recipient).
 * Row: { enabled, name, instance, to, devices }
 *   to      = recipient in the format of the service ('' = default of the instance)
 *   devices = device names (list); '*' ("Alle" in the admin) or empty = all devices
 * Services that need a key per phone (CallMeBot: WhatsApp, Signal) use one adapter instance per person.
 */

const SERVICES = [
    { key: 'whatsapp', label: 'WhatsApp', adapter: 'whatsapp-cmb', legacyTo: ['whatsappPhone'] },
    { key: 'telegram', label: 'Telegram', adapter: 'telegram', legacyTo: ['telegramUser'] },
    { key: 'pushover', label: 'Pushover', adapter: 'pushover', legacyTo: ['pushoverDevice'] },
    { key: 'signal', label: 'Signal', adapter: 'signal-cmb', legacyTo: ['signalPhone'] },
    { key: 'email', label: 'E-Mail', adapter: 'email', legacyTo: ['emailTo'] },
    { key: 'matrix', label: 'Matrix', adapter: 'matrix-org', legacyTo: [] },
    { key: 'discord', label: 'Discord', adapter: 'discord', legacyTo: ['discordUserId'] },
    { key: 'pushsafer', label: 'Pushsafer', adapter: 'pushsafer', legacyTo: [] },
    { key: 'ntfy', label: 'ntfy', adapter: 'ntfy-client', legacyTo: [] },
];

/** services added after 0.10 (never had single fields) */
const NEW_SERVICES = ['pushsafer', 'ntfy'];

const listKey = svc => `${svc}Recipients`;

/** value of the option "Alle" in "Nur für Geräte" */
const ALL = '*';
/** devices of a row as stored: empty -> [ALL], so the admin shows "Alle" instead of an empty field */
const normDevices = d => {
    const l = deviceList(d);
    return l.length ? l : [ALL];
};

/** Events with own settings (config keys pushoverPrio<Event>, pushoverSound<Event>, pushoverTtl<Event>, pushsaferPrio<Event>, ntfyPrio<Event>) */
const PUSHOVER_EVENTS = ['start', 'end', 'reminder', 'abort', 'soon', 'pause', 'resume', 'outage', 'outageEnd', 'plugOff'];
const cap = e => e.charAt(0).toUpperCase() + e.slice(1);
const str = v => (v === undefined || v === null ? '' : String(v).trim());
const isSet = v => str(v) !== '';

/**
 * Services with general settings and optional settings per event (checkbox <svc>PerEvent).
 * custom(): settings per event that differ from "as general" (also from the defaults up to 0.15.0).
 */
const PER_EVENT = {
    pushover: {
        flag: 'pushoverPerEvent',
        custom: n =>
            PUSHOVER_EVENTS.some(e => {
                const p = n[`pushoverPrio${cap(e)}`];
                return (isSet(p) && Number(p) !== (e === 'abort' ? 1 : 0)) || isSet(n[`pushoverSound${cap(e)}`]) || Number(n[`pushoverTtl${cap(e)}`]) > 0;
            }),
    },
    pushsafer: { flag: 'pushsaferPerEvent', custom: n => PUSHOVER_EVENTS.some(e => isSet(n[`pushsaferPrio${cap(e)}`])) },
    ntfy: { flag: 'ntfyPerEvent', custom: n => PUSHOVER_EVENTS.some(e => isSet(n[`ntfyPrio${cap(e)}`])) },
};

/**
 * @param {Record<string, any>} cfg adapter config
 * @param {string} svc pushover | pushsafer | ntfy
 * @returns {boolean} settings per event are used (checkbox; not saved yet = derived from the values)
 */
function perEvent(cfg, svc) {
    const p = PER_EVENT[svc];
    const c = cfg || {};
    return c[p.flag] === undefined ? p.custom(c) : !!c[p.flag];
}

/**
 * Value of one event: own value if "per event" is on and the field is set, otherwise the general value.
 *
 * @param {Record<string, any>} c adapter config
 * @param {string} svc service key
 * @param {string} key field name without event ("pushoverPrio")
 * @param {string | undefined} event event key
 * @returns {any} own value or undefined
 */
function eventValue(c, svc, key, event) {
    return event && perEvent(c, svc) && isSet(c[`${key}${cap(event)}`]) ? c[`${key}${cap(event)}`] : undefined;
}

/**
 * Priority, sound and emergency settings of one event.
 * General values (pushoverPriority, pushoverSound, pushoverTtl); with "Erweiterte Einstellungen" a set event field wins.
 * "abort" gets at least priority 1 unless it has its own value.
 *
 * @param {Record<string, any>} cfg adapter config
 * @param {string} [event] event key
 * @returns {{priority: number, sound: string, retry: number, expire: number, ttl: number}} settings
 */
function pushoverOptions(cfg, event) {
    const c = cfg || {};
    const toPrio = v => {
        const n = Math.round(Number(v));
        return isSet(v) && Number.isFinite(n) ? Math.min(2, Math.max(-2, n)) : null;
    };
    let priority = toPrio(eventValue(c, 'pushover', 'pushoverPrio', event));
    if (priority === null) {
        priority = toPrio(c.pushoverPriority) ?? 0;
        if (event === 'abort') {
            priority = Math.max(priority, 1);
        }
    }
    const sound = str(eventValue(c, 'pushover', 'pushoverSound', event)) || str(c.pushoverSound);
    // Pushover limits for priority 2: retry at least 30 s, expire at most 3 h
    const retry = Math.max(30, Math.round(Number(c.pushoverRetry) || 60));
    const expire = Math.min(10800, Math.max(retry, Math.round(Number(c.pushoverExpire) || 3600)));
    // time to live: Pushover deletes the message on the phones after ttl seconds (0 = keep; ignored for priority 2)
    const own = eventValue(c, 'pushover', 'pushoverTtl', event);
    const t = Math.round(Number(own !== undefined ? own : c.pushoverTtl));
    const ttl = Number.isFinite(t) && t > 0 && priority !== 2 ? t : 0;
    return { priority, sound, retry, expire, ttl };
}

/**
 * 0.16.0: general values + checkbox "Erweiterte Einstellungen" (runs once, decided by the missing new keys;
 * they are not in io-package, so js-controller does not add them before the start).
 * The checkbox is set where settings per event were changed; values equal to the old defaults become "as general".
 *
 * @param {Record<string, any>} native instance settings
 * @returns {Record<string, any> | null} keys to set, null = nothing to do
 */
function migrateEventOptions(native) {
    const n = native || {};
    const set = {};
    if (n.pushoverPriority === undefined) {
        set.pushoverPriority = 0;
        set.pushoverTtl = 0;
        for (const e of PUSHOVER_EVENTS) {
            const k = `pushoverPrio${cap(e)}`;
            if (isSet(n[k]) && Number(n[k]) === (e === 'abort' ? 1 : 0)) {
                set[k] = '';
            }
            if (n[`pushoverTtl${cap(e)}`] !== undefined && !(Number(n[`pushoverTtl${cap(e)}`]) > 0)) {
                set[`pushoverTtl${cap(e)}`] = '';
            }
        }
    }
    for (const [svc, p] of Object.entries(PER_EVENT)) {
        if (n[p.flag] === undefined) {
            set[p.flag] = perEvent(n, svc);
        }
    }
    return Object.keys(set).length ? set : null;
}

/**
 * ntfy sends the title as HTTP header: only plain ASCII is allowed there (emoji make the send fail,
 * umlauts arrive garbled). The ntfy server decodes RFC 2047 encoded headers.
 *
 * @param {string} s title
 * @returns {string} header value
 */
function headerText(s) {
    const t = String(s ?? '');
    // printable ASCII only (space to ~)
    return /^[\x20-\x7e]*$/.test(t) ? t : `=?UTF-8?B?${Buffer.from(t, 'utf8').toString('base64')}?=`;
}

/**
 * Device filter of a row: list from the admin (multiple select) or text (comma separated, up to 0.11.0).
 *
 * @param {any} devices value
 * @returns {string[]} device names
 */
function deviceList(devices) {
    const list = Array.isArray(devices) ? devices : str(devices).split(/[,;]/);
    return list.map(x => str(x)).filter(Boolean);
}

/**
 * Row with all fields (the admin page counts missing fields as a change).
 *
 * @param {Record<string, any>} [r] row
 * @returns {{enabled: boolean, name: string, instance: string, to: string, devices: string[]}} row
 */
function fullRow(r = {}) {
    return { enabled: r.enabled !== false, name: str(r.name), instance: str(r.instance), to: str(r.to), devices: deviceList(r.devices) };
}

/** old single fields of a service (up to 0.10) */
function legacyKeys(s) {
    if (NEW_SERVICES.includes(s.key)) {
        return [];
    }
    return [`${s.key}Instance`, ...s.legacyTo, ...(s.key === 'discord' ? ['discordServerId', 'discordChannelId'] : [])];
}

/**
 * Old single fields (up to 0.10) -> one row per service, then the old fields are removed (runs once).
 * Decided by the old fields, not by a missing table: js-controller adds new native keys
 * (here the empty tables) from io-package before the adapter starts.
 *
 * @param {Record<string, any>} native instance settings
 * Also turns the device filter of existing rows from text into a list.
 *
 * @returns {{set: Record<string, any[]>, remove: string[]} | null} changes, null = nothing to do
 */
function migrate(native) {
    const n = native || {};
    /** @type {Record<string, any[]>} */
    const set = {};
    const remove = [];
    for (const s of SERVICES) {
        const old = legacyKeys(s).filter(k => n[k] !== undefined);
        const table = n[listKey(s.key)];
        if (!old.length) {
            // 0.11.0: "Nur Geräte" was text -> list; 0.12.2: empty -> "Alle"
            if (Array.isArray(table) && table.some(r => r && (!Array.isArray(r.devices) || !r.devices.length))) {
                set[listKey(s.key)] = table.map(r => ({ ...r, devices: normDevices(r && r.devices) }));
            }
            continue;
        }
        remove.push(...old);
        if (Array.isArray(table) && table.length) {
            set[listKey(s.key)] = table.map(r => ({ ...r, devices: normDevices(r && r.devices) })); // already filled: keep it
            continue;
        }
        const inst = str(n[`${s.key}Instance`]);
        let to = s.legacyTo.length ? str(n[s.legacyTo[0]]) : '';
        if (s.key === 'discord' && str(n.discordServerId) && str(n.discordChannelId)) {
            to = `${str(n.discordServerId)}/${str(n.discordChannelId)}`;
        }
        // a configured but disabled service keeps its row: the service checkbox decides
        set[listKey(s.key)] = n[`${s.key}Enabled`] || (inst && to) ? [{ ...fullRow({ name: '', instance: inst || `${s.adapter}.0`, to }), devices: [ALL] }] : [];
    }
    return remove.length || Object.keys(set).length ? { set, remove } : null;
}

/**
 * @param {string | string[]} devices row filter (list or comma separated)
 * @param {string} [device] device name ('' = no device, e.g. a test message: always sent)
 * @returns {boolean} true if the row gets messages of this device
 */
function forDevice(devices, device) {
    const list = deviceList(devices).map(x => x.toLowerCase());
    return !list.length || list.includes(ALL) || !device || list.includes(String(device).trim().toLowerCase());
}

/**
 * Active rows of one service that get messages of this device.
 *
 * @param {Record<string, any>} cfg adapter config
 * @param {string} svc service key
 * @param {string} [device] device name
 * @returns {Array<ReturnType<typeof fullRow>>} rows
 */
function rowsFor(cfg, svc, device) {
    if (!cfg[`${svc}Enabled`]) {
        return [];
    }
    const rows = Array.isArray(cfg[listKey(svc)]) ? cfg[listKey(svc)] : [];
    return rows.map(fullRow).filter(r => r.enabled && r.instance && forDevice(r.devices, device));
}

/**
 * Message object for sendTo(instance, 'send', ...).
 *
 * @param {string} svc service key
 * @param {ReturnType<typeof fullRow>} row recipient row
 * @param {{text: string, title: string, event?: string, cfg?: Record<string, any>, html?: string, parseMode?: string, pushoverHtml?: boolean, markdown?: boolean}} m message
 *   (cfg: Pushover priority and sound; html/parseMode/pushoverHtml: layout from lib/format.js)
 * @returns {any} payload
 */
function payload(svc, row, m) {
    const to = row.to;
    switch (svc) {
        case 'whatsapp':
        case 'signal':
            return to ? { text: m.text, phone: to } : { text: m.text };
        case 'telegram': {
            // negative number = group chat; otherwise user names (comma separated) or user id; empty = all users of the bot
            const t = m.parseMode ? { text: m.text, parse_mode: m.parseMode } : { text: m.text };
            if (/^-\d+$/.test(to)) {
                return { ...t, chatId: to };
            }
            return to ? { ...t, user: to } : t;
        }
        case 'pushover': {
            const o = pushoverOptions(m.cfg, m.event);
            const p = { message: m.text, title: m.title };
            if (o.sound) {
                p.sound = o.sound;
            }
            if (to) {
                p.device = to;
            }
            // always explicit: without it the pushover adapter uses the priority of its instance
            p.priority = o.priority;
            if (o.priority === 2) {
                p.retry = o.retry;
                p.expire = o.expire;
            }
            if (o.ttl) {
                p.ttl = o.ttl;
            }
            if (m.pushoverHtml) {
                p.html = 1;
            }
            return p;
        }
        case 'email': {
            const e = { text: m.text, subject: m.title };
            if (m.html) {
                e.html = m.html;
            }
            if (to) {
                e.to = to;
            }
            return e;
        }
        case 'matrix':
            return m.text;
        case 'pushsafer': {
            // numbers as text: the pushsafer adapter replaces a numeric 0 by its instance setting
            const c = m.cfg || {};
            const p = { message: m.text, title: m.title };
            if (to) {
                p.device = to;
            }
            if (str(c.pushsaferSound) !== '') {
                p.sound = str(c.pushsaferSound);
            }
            const pr = str(eventValue(c, 'pushsafer', 'pushsaferPrio', m.event)) || str(c.pushsaferPriority);
            if (pr !== '') {
                p.priority = pr;
            }
            return p;
        }
        case 'ntfy': {
            const c = m.cfg || {};
            const p = { message: m.text, title: headerText(m.title) };
            if (to) {
                p.topic = to;
            }
            const pr = str(eventValue(c, 'ntfy', 'ntfyPrio', m.event)) || str(c.ntfyPriority);
            if (pr !== '') {
                p.priority = pr;
            }
            if (m.markdown) {
                p.markdown = true;
            }
            return p;
        }
        case 'discord': {
            const d = { content: m.text };
            const [a, b] = to.split('/').map(x => x.trim());
            if (a && b) {
                d.serverId = a;
                d.channelId = b;
            } else if (a) {
                d.userId = a;
            }
            return d;
        }
        default:
            return { text: m.text };
    }
}

/**
 * Short name for the log ("WhatsApp Anna").
 *
 * @param {string} svc service key
 * @param {ReturnType<typeof fullRow>} row row
 * @param {number} count active rows of this service
 * @returns {string} label
 */
function label(svc, row, count) {
    const s = SERVICES.find(x => x.key === svc);
    const name = row.name || (count > 1 ? row.to || row.instance : '');
    return `${s ? s.label : svc}${name ? ` ${name}` : ''}`;
}

/**
 * Device names in the row filters that do not exist.
 *
 * @param {Record<string, any>} cfg adapter config
 * @param {string[]} names configured device names
 * @returns {string[]} warnings
 */
function unknownDevices(cfg, names) {
    const known = new Set(names.map(x => String(x).trim().toLowerCase()));
    const out = [];
    for (const s of SERVICES) {
        for (const r of (Array.isArray(cfg[listKey(s.key)]) ? cfg[listKey(s.key)] : []).map(fullRow)) {
            for (const d of r.devices) {
                if (d !== ALL && !known.has(d.toLowerCase())) {
                    out.push(`${s.label}${r.name ? ` ${r.name}` : ''}: ${t(`Gerät "${d}" gibt es nicht`, `appliance "${d}" does not exist`)}`);
                }
            }
        }
    }
    return out;
}

module.exports = {
    headerText,
    ALL,
    deviceList,
    PUSHOVER_EVENTS,
    PER_EVENT,
    perEvent,
    migrateEventOptions,
    pushoverOptions,
    SERVICES,
    listKey,
    fullRow,
    migrate,
    forDevice,
    rowsFor,
    payload,
    label,
    unknownDevices,
};
