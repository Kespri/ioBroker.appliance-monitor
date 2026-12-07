'use strict';

const { t } = require('./i18n');

const { inTimeWindow } = require('./texts');
const R = require('./recipients');
const F = require('./format');

/** Event keys and the device flags that enable them. */
const EVENTS = ['start', 'end', 'reminder', 'abort', 'soon', 'pause', 'resume', 'outage', 'outageEnd', 'plugOff'];
const flag = (prefix, event) => prefix + event.charAt(0).toUpperCase() + event.slice(1);

/**
 * Active window for one Echo: empty/invalid = always, "to" is inclusive (00:00-23:59 = always).
 *
 * @param {string} from "HH:MM"
 * @param {string} to "HH:MM"
 * @param {Date} date now
 * @returns {boolean} true if speaking is allowed
 */
function echoActive(from, to, date) {
    const ok = s => /^\d{1,2}:\d{2}$/.test(String(s || '').trim());
    if (!ok(from) || !ok(to) || String(from).trim() === String(to).trim()) {
        return true;
    }
    const [h, m] = String(to).trim().split(':').map(Number);
    const toPlus = `${String(Math.floor(((h * 60 + m + 1) % 1440) / 60)).padStart(2, '0')}:${String((h * 60 + m + 1) % 60).padStart(2, '0')}`;
    if (toPlus === '00:00' && String(from).trim() === '00:00') {
        return true;
    }
    return inTimeWindow(from, toPlus, date);
}

/**
 * Normalises an Alexa target to the state that has to be written.
 *
 * @param {string} id "alexa2.0.Echo-Devices.XYZ" or full ".Commands.speak" path
 * @param {boolean} announcement use Commands.announcement (with chime) instead of speak
 * @returns {string} state id
 */
function alexaStateId(id, announcement) {
    let base = String(id || '').trim();
    if (!base) {
        return '';
    }
    base = base.replace(/\.Commands\.(speak|announcement|speak-volume)$/, '');
    return `${base}.Commands.${announcement ? 'announcement' : 'speak'}`;
}

/**
 * Normalises a Fully Kiosk tablet to the text-to-speech state (fullybrowser adapter).
 *
 * @param {string} id "fullybrowser.0.Tablet" or full ".Commands.textToSpeech" path
 * @returns {string} state id ('' = none)
 */
function fullyStateId(id) {
    const base = String(id || '')
        .trim()
        .replace(/\.Commands(\.[^.]*)?$/, '');
    return base ? `${base}.Commands.textToSpeech` : '';
}

/**
 * Text for a pixel display (Awtrix): one line, no stars, no emojis (the display font has none).
 *
 * @param {string} text message
 * @returns {string} display text
 */
function displayText(text) {
    return F.speakable(String(text || '').replace(/\s*[\r\n]+\s*/g, ' '));
}

class Notifier {
    /**
     * @param {import('@iobroker/adapter-core').AdapterInstance} adapter adapter instance
     */
    constructor(adapter) {
        this.adapter = adapter;
        this.cfg = adapter.config;
        this.log = adapter.log;
    }

    /** Warn once at startup about configured but missing/disabled instances. */
    async checkInstances() {
        for (const [enabled, inst] of this._messageInstances()) {
            if (!enabled || !inst) {
                continue;
            }
            const obj = await this.adapter.getForeignObjectAsync(`system.adapter.${inst}`).catch(() => null);
            if (!obj) {
                this.log.warn(t(`Ausgabe-Instanz "${inst}" existiert nicht - bitte in den Einstellungen prüfen.`, `Output instance "${inst}" does not exist - please check the settings.`));
            } else if (!obj.common?.enabled) {
                this.log.warn(t(`Ausgabe-Instanz "${inst}" ist deaktiviert.`, `Output instance "${inst}" is disabled.`));
            }
        }
    }

    _messageInstances() {
        const out = [];
        for (const svc of R.SERVICES) {
            for (const row of R.rowsFor(this.cfg, svc.key)) {
                if (!out.some(([, i]) => i === row.instance)) {
                    out.push([true, row.instance]);
                }
            }
        }
        if (this.cfg.awtrixEnabled && this.awtrixInstance()) {
            out.push([true, this.awtrixInstance()]);
        }
        return out;
    }

    /** @returns {string} Awtrix instance (awtrix-light.X or awtrix-ng.X), '' = not set */
    awtrixInstance() {
        return String(this.cfg.awtrixInstance || '').trim();
    }

    /**
     * Send one event of one device to all configured channels.
     *
     * @param {string} event start|end|reminder|abort|soon|pause|resume
     * @param {{speech: string, message: string} | string} texts final texts (a string is used for both)
     * @param {Record<string, any>} device resolved device config
     * @param {(kind: 'speech' | 'message', text: string) => void} [onHold] called instead of sending in the quiet time,
     *   if "nachsenden" is enabled for that kind (not for reminders)
     * @param {Date} [date] now (tests)
     * @returns {Promise<string[]>} list of channels that were used
     */
    async notify(event, texts, device, onHold, date = new Date(Date.now())) {
        const tx = typeof texts === 'string' ? { speech: texts, message: texts } : texts || {};
        // speech: no *bold* markup, no emojis
        const speech = F.speakable(tx.speech || tx.message || '');
        const message = tx.message || tx.speech || '';
        if (!EVENTS.includes(event) || (!speech && !message)) {
            return [];
        }
        const c = this.cfg;
        // reminders are never sent later: they continue on their own after the quiet time
        const canHold = typeof onHold === 'function' && event !== 'reminder';
        const used = [];
        if (device[flag('speak', event)] && speech) {
            if (this.speechQuiet(date) && canHold && c.quietResend) {
                onHold('speech', speech);
                used.push('ðŸ”Š spÃ¤ter');
            } else {
                used.push(...(await this.speak(speech, date)));
            }
        }
        if (device[flag('msg', event)] && message) {
            const title = `${device.name}`;
            if (this.messageQuiet(date)) {
                // the own datapoint (vis) is always written, only real messages wait
                used.push(...(await this.message(message, title, event, { onlyDatapoint: true, device: device.name })));
                if (canHold && c.msgQuietResend) {
                    onHold('message', message);
                    used.push('ðŸ’¬ spÃ¤ter');
                } else {
                    this.log.debug('Quiet hours - no message');
                }
            } else {
                used.push(...(await this.message(message, title, event, { device: device.name, details: tx.details })));
            }
        }
        const shown = speech === F.speakable(message) ? `"${message}"` : `ðŸ”Š "${speech}" / ðŸ’¬ "${message}"`;
        if (used.length) {
            this.log.info(`[${device.name}] ${event}: ${shown} -> ${used.join(', ')}`);
        } else {
            this.log.debug(`[${device.name}] ${event}: ${shown} (no output active)`);
        }
        return used;
    }

    /**
     * @param {Date} [date] now
     * @returns {boolean} true while speech is blocked by the quiet time
     */
    speechQuiet(date = new Date(Date.now())) {
        const c = this.cfg;
        return !!c.quietEnabled && inTimeWindow(c.quietFrom, c.quietTo, date);
    }

    /**
     * @param {Date} [date] now
     * @returns {boolean} true while messages are blocked by their own quiet time
     */
    messageQuiet(date = new Date(Date.now())) {
        const c = this.cfg;
        return !!c.msgQuietEnabled && inTimeWindow(c.msgQuietFrom, c.msgQuietTo, date);
    }

    /**
     * @param {'speech' | 'message'} kind output kind
     * @param {Date} [date] now
     * @returns {boolean} true while this kind is blocked
     */
    isQuiet(kind, date = new Date(Date.now())) {
        return kind === 'speech' ? this.speechQuiet(date) : this.messageQuiet(date);
    }

    /**
     * @param {'speech' | 'message'} kind output kind
     * @returns {string} end of the quiet time "HH:MM"
     */
    quietEnd(kind) {
        return kind === 'speech' ? this.cfg.quietTo : this.cfg.msgQuietTo;
    }

    /**
     * Send a held text now (quiet time is over). Speech still respects presence and Echo times.
     *
     * @param {'speech' | 'message'} kind output kind
     * @param {string} text final text
     * @param {Record<string, any>} device resolved device config
     * @param {string} event event key
     * @returns {Promise<string[]>} used channels
     */
    async deliver(kind, text, device, event) {
        const used = kind === 'speech' ? await this.speak(text) : await this.message(text, `${device.name}`, event, { skipDatapoint: true, device: device.name });
        this.log.info(
            t(`[${device.name}] ${event} nachgesendet: "${text}" -> `, `[${device.name}] ${event} sent later: "${text}" -> `) + (used.join(', ') || t('keine Ausgabe möglich', 'no output possible')),
        );
        return used;
    }

    /**
     * Voice output (Alexa, SayIt) respecting quiet hours and presence.
     *
     * @param {string} text text
     * @param {Date} [date] now (tests)
     * @returns {Promise<string[]>} used channels
     */
    async speak(text, date = new Date(Date.now())) {
        const c = this.cfg;
        if (this.speechQuiet(date)) {
            this.log.debug('Quiet hours - no speech');
            return [];
        }
        if (c.presenceId) {
            const st = await this.adapter.getForeignStateAsync(c.presenceId).catch(() => null);
            const present = st && (st.val === true || st.val === 1 || st.val === 'true' || Number(st.val) > 0);
            if (!present) {
                this.log.debug('Nobody at home - no speech');
                return [];
            }
        }
        const used = [];
        const echos = this._outputOn('alexa') && Array.isArray(c.alexaDevices) ? c.alexaDevices : [];
        for (const { base, echo, group } of await this._alexaTargets(echos, date)) {
            const id = alexaStateId(base, !!c.alexaAnnouncement);
            const vol = Math.min(100, Math.max(0, Number(echo.volume) || 40));
            const name = `Alexa ${echo.name || base}`;
            const ok = await this._set(id, `${vol};${text}`, group ? `${name} (${base.split('.').pop()})` : name);
            const shown = `Alexa ${echo.name || ''}`.trim();
            ok && !used.includes(shown) && used.push(shown);
        }
        if (c.sayitEnabled && c.sayitId && this._outputOn('sayit')) {
            const vol = Number(c.sayitVolume);
            const val = Number.isFinite(vol) && vol > 0 ? `${vol};${text}` : text;
            (await this._set(c.sayitId, val, 'SayIt')) && used.push('SayIt');
        }
        // Fully Kiosk Browser on wall tablets (fullybrowser adapter: Commands.textToSpeech)
        const tablets = this._outputOn('fully') && Array.isArray(c.fullyDevices) ? c.fullyDevices : [];
        for (const tab of tablets) {
            const id = tab && tab.enabled !== false ? fullyStateId(tab.id) : '';
            if (!id || !echoActive(tab.from, tab.to, date)) {
                continue;
            }
            const name = `Fully ${tab.name || id.split('.')[2] || ''}`.trim();
            (await this._set(id, text, name)) && !used.includes(name) && used.push(name);
        }
        return used;
    }

    /**
     * Echos to speak on. A group (alexa2 multiroom device, e.g. "Haus") is split into its Echos: alexa2 applies the
     * volume of "40;Text" only to the first Echo of a group. An Echo with its own (active) row keeps its own settings
     * and is skipped in the group; every Echo speaks once.
     *
     * @param {Array<Record<string, any>>} list alexaDevices rows
     * @param {Date} date now
     * @returns {Promise<Array<{base: string, echo: Record<string, any>, group: boolean}>>} targets
     */
    async _alexaTargets(list, date) {
        const rows = list.filter(e => e && e.enabled !== false && e.id);
        const baseOf = e => alexaStateId(e.id, false).replace(/\.Commands\.speak$/, '');
        const own = new Set(rows.map(baseOf));
        const seen = new Set();
        const out = [];
        for (const echo of rows) {
            if (!echoActive(echo.from, echo.to, date)) {
                continue;
            }
            const base = baseOf(echo);
            const members = await this._groupMembers(base);
            const targets = members.length ? members.filter(m => !own.has(m)) : [base];
            for (const t of targets) {
                if (!seen.has(t)) {
                    seen.add(t);
                    out.push({ base: t, echo, group: members.length > 0 });
                }
            }
        }
        return out;
    }

    /**
     * Echos of an alexa2 group: Echos whose Info.multiroomParents contains the serial of the group.
     *
     * @param {string} base "alexa2.0.Echo-Devices.<serial>"
     * @returns {Promise<string[]>} member bases, empty if not a group (or members unknown)
     */
    async _groupMembers(base) {
        const m = /^(.+\.Echo-Devices)\.([^.]+)$/.exec(base);
        if (!m) {
            return [];
        }
        const multi = await this.adapter.getForeignStateAsync(`${base}.Info.isMultiroomDevice`).catch(() => null);
        if (!multi || !(multi.val === true || multi.val === 'true')) {
            return [];
        }
        const states = (await this.adapter.getForeignStatesAsync(`${m[1]}.*.Info.multiroomParents`).catch(() => null)) || {};
        const members = Object.entries(states)
            .filter(
                ([, s]) =>
                    s &&
                    String(s.val ?? '')
                        .split(/[\s,;]+/)
                        .includes(m[2]),
            )
            .map(([id]) => id.replace(/\.Info\.multiroomParents$/, ''))
            .sort();
        if (!members.length) {
            this.log.debug(`Alexa group ${base}: no members found, speaking via the group`);
        }
        return members;
    }

    /**
     * Text messages.
     *
     * @param {string} text text
     * @param {string} title title (pushover, email)
     * @param {string} [event] event key, pushover uses a higher priority for "abort"
     * @param {{onlyDatapoint?: boolean, skipDatapoint?: boolean, device?: string, details?: Array<[string, string]>}} [opts] only / without the own text datapoint;
     *   device for the recipient filter; details = table in the e-mail
     * @returns {Promise<string[]>} used channels
     */
    async message(text, title, event, opts = {}) {
        const c = this.cfg;
        const used = [];
        if (opts.onlyDatapoint) {
            if (c.customTextId) {
                (await this._set(c.customTextId, F.plain(text), 'Text-Datenpunkt')) && used.push('Text-Datenpunkt');
            }
            return used;
        }
        // one message per recipient row (services without several recipients per message, own instance per person)
        for (const svc of R.SERVICES) {
            // switched off via outputs.* (service or one recipient)
            const rows = R.rowsFor(c, svc.key, opts.device).filter(row => this._outputOn(svc.key, row));
            if (!rows.length) {
                continue;
            }
            const f = F.compose(svc.key, { text, device: opts.device || title, event, details: opts.details }, c);
            for (const row of rows) {
                const name = R.label(svc.key, row, rows.length);
                const p = R.payload(svc.key, row, { ...f, title: f.title || title, event, cfg: c });
                this._sendTo(row.instance, p, name) && used.push(name);
            }
        }
        // pixel display (Awtrix 3 / Awtrix NG): short notification, same quiet time as the messages
        const aw = this.awtrixInstance();
        if (c.awtrixEnabled && aw && this._outputOn('awtrix')) {
            const n = Number(c.awtrixRepeat);
            const payload = { text: displayText(text), repeat: Number.isFinite(n) && n > 0 ? Math.round(n) : 2, stack: true, wakeup: true, hold: !!c.awtrixHold };
            const icon = String(c.awtrixIcon || '').trim();
            if (icon) {
                payload.icon = icon;
            }
            try {
                this.adapter.sendTo(aw, 'notification', payload);
                used.push('Awtrix');
            } catch (e) {
                this.log.warn(t(`Awtrix: Senden an ${aw} fehlgeschlagen: ${e.message}`, `Awtrix: sending to ${aw} failed: ${e.message}`));
            }
        }
        if (c.customTextId && !opts.skipDatapoint) {
            (await this._set(c.customTextId, F.plain(text), 'Text-Datenpunkt')) && used.push('Text-Datenpunkt');
        }
        return used;
    }

    /**
     * @param {string} svc output key
     * @param {{name?: string}} [row] recipient row
     * @returns {boolean} true unless switched off via outputs.* (adapter without switches: always on)
     */
    _outputOn(svc, row) {
        return typeof this.adapter.outputOn !== 'function' || this.adapter.outputOn(svc, row) !== false;
    }

    _sendTo(inst, payload, name) {
        try {
            this.adapter.sendTo(inst, 'send', payload);
            return true;
        } catch (e) {
            this.log.warn(t(`${name}: Senden an ${inst} fehlgeschlagen: ${e.message}`, `${name}: sending to ${inst} failed: ${e.message}`));
            return false;
        }
    }

    async _set(id, val, name) {
        try {
            await this.adapter.setForeignStateAsync(id, val, false);
            return true;
        } catch (e) {
            this.log.warn(t(`${name}: ${id} konnte nicht gesetzt werden: ${e.message}`, `${name}: ${id} could not be set: ${e.message}`));
            return false;
        }
    }
}

module.exports = { Notifier, EVENTS, echoActive, alexaStateId, fullyStateId, displayText };
