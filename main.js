'use strict';

/*
 * ioBroker.appliance-monitor
 * Erkennt Start und Ende von Haushaltsgeräten (Waschmaschine, Tumbler, ...) anhand
 * der Leistung einer Messsteckdose und meldet das per Sprache und Nachricht.
 */

const utils = require('@iobroker/adapter-core');
const { Detector } = require('./lib/detector');
const { StateDetector } = require('./lib/statedetector');
const { resolveDevice, globalOutageMax, isUnreachable, TEXT_KEYS, msgKey } = require('./lib/presets');
const { Notifier } = require('./lib/notifier');
const T = require('./lib/texts');
const A = require('./lib/advisor');
const L = require('./lib/learn');
const D = require('./lib/datapoints');
const R = require('./lib/recipients');
const F = require('./lib/format');
const H = require('./lib/histhtml');
const I = require('./lib/i18n');

const { t } = I;

/** @returns {Record<string, any>} native defaults of io-package.json */
function nativeDefaults() {
    try {
        return JSON.parse(JSON.stringify(require('./io-package.json').native || {}));
    } catch {
        return {};
    }
}

/**
 * Default values of the device fields in the admin (jsonConfig "default").
 * Missing in a saved device = the admin fills them in when the page opens and thinks something was changed.
 *
 * @returns {Record<string, any>} field -> default
 */
function deviceRowDefaults() {
    const out = {};
    let cfg;
    try {
        cfg = require('./admin/jsonConfig.json');
    } catch {
        return out;
    }
    const collect = items => {
        for (const [k, v] of Object.entries(items || {})) {
            if (v && v.items) {
                collect(v.items);
            } else if (v && v.default !== undefined && !k.startsWith('_')) {
                out[k] = v.default;
            }
        }
    };
    const acc = cfg?.items?._devices?.items?.devices;
    for (const it of acc?.items || []) {
        if (it.items) {
            collect(it.items);
        } else if (it.attr && it.default !== undefined && !it.attr.startsWith('_')) {
            out[it.attr] = it.default;
        }
    }
    return out;
}

/** Default display texts (German / English by system language), can be overridden in the admin (tab Allgemein) */
const STATUS_TEXT_DE = { off: 'Aus', standby: 'Standby', running: 'Läuft', paused: 'Pausiert', interrupted: 'Unterbrochen', finished: 'Fertig', aborted: 'Abgebrochen' };
const STATUS_TEXT_EN = { off: 'Off', standby: 'Standby', running: 'Running', paused: 'Paused', interrupted: 'Interrupted', finished: 'Finished', aborted: 'Aborted' };
const SUMMARY_TEXT_DE = {
    running: '{name} läuft',
    runningRemaining: '{name} läuft, noch ca. {remaining}',
    paused: '{name} pausiert',
    interrupted: '{name} unterbrochen (Stromausfall)',
    finished: '{name} ist fertig',
    allOff: 'Alle Geräte aus',
};
const SUMMARY_TEXT_EN = {
    running: '{name} running',
    runningRemaining: '{name} running, about {remaining} left',
    paused: '{name} paused',
    interrupted: '{name} interrupted (power outage)',
    finished: '{name} is finished',
    allOff: 'All appliances off',
};
/** @param {any} v configured value @param {string} d default @returns {string} value or default */
const textOr = (v, d) => (typeof v === 'string' && v.trim() ? v.trim() : d);
/** admin field -> formatter option */
const WORD_FIELDS = {
    wordHourOne: 'hourOne',
    wordHourMany: 'hourMany',
    wordMinuteOne: 'minuteOne',
    wordMinuteMany: 'minuteMany',
    wordLessThanMinute: 'lessThanMinute',
    wordJoiner: 'joiner',
    wordShortMin: 'shortMin',
    wordShortHours: 'shortHours',
    wordWh: 'wh',
    wordKwh: 'kwh',
    decimalSeparator: 'decimal',
    timeFormat: 'timeFormat',
    dateFormat: 'dateFormat',
    costMain: 'costMain',
    costSub: 'costSub',
};
const TABLE_TEXT_DE = { date: 'Datum', start: 'Start', end: 'Ende', duration: 'Dauer', energy: 'kWh', cost: 'Kosten', aborted: 'Abbruch', empty: 'Noch keine Läufe' };
const TABLE_TEXT_EN = { date: 'Date', start: 'Start', end: 'End', duration: 'Duration', energy: 'kWh', cost: 'Cost', aborted: 'Abort', empty: 'No runs yet' };
const EVENT_TEXT_KEY = {
    start: 'startText',
    end: 'endText',
    reminder: 'reminderText',
    abort: 'abortText',
    soon: 'soonText',
    pause: 'pauseText',
    resume: 'resumeText',
    outage: 'outageText',
    outageEnd: 'outageEndText',
    plugOff: 'plugOffText',
};

/** truthy relay values (boolean, number, 'true', 'on') */
const isOn = v => v === true || v === 1 || /^(true|on|1)$/i.test(String(v ?? '').trim());
const MAX_RUNS = 50; // default: runs kept in stats.historyJson / historyHtml / historyTable (admin: historyRuns)
const MAX_RUNS_LIMIT = 500;
const LEARN_RUNS = 10; // runs used for the remaining-time estimation
const MIN_LEARN_RUNS = 2; // estimation starts after this many runs
const TICK_MS = 60_000;
const ADVICE_SAVE_TICKS = 10; // save collected suggestion data every 10 minutes
/** liveness query: plug silent this long during a run -> write the query value (the hub must send, so it notices an outage) */
const PING_SILENCE_MS = 5 * 60_000;
/** output kinds that can be held in the quiet time and sent later */
const HELD_KINDS = /** @type {const} */ (['speech', 'message']);
const HELD_SUFFIX_DE = '(um {time})';
const HELD_SUFFIX_EN = '(at {time})';

/**
 * @param {number[]} arr numbers
 * @returns {number} median or 0
 */
function median(arr) {
    if (!arr.length) {
        return 0;
    }
    const s = [...arr].sort((a, b) => a - b);
    const m = Math.floor(s.length / 2);
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

const round = (v, d = 2) => Math.round((Number(v) || 0) * 10 ** d) / 10 ** d;

class ApplianceMonitor extends utils.Adapter {
    /**
     * @param {Partial<utils.AdapterOptions>} [options] adapter options
     */
    constructor(options = {}) {
        super({ ...options, name: 'appliance-monitor' });
        /** @type {Map<string, any>} key -> device runtime */
        this.devices = new Map();
        /** @type {Map<string, any[]>} foreign power id -> devices */
        this.byPowerId = new Map();
        /** @type {Map<string, any[]>} switch datapoint -> devices */
        this.byRelayId = new Map();
        /** @type {Map<string, any[]>} reachability datapoint -> devices */
        this.byReachId = new Map();
        /** @type {Map<string, any[]>} energy counter datapoint -> devices (end check with lost messages) */
        this.byEnergyId = new Map();
        this.byRemainingId = new Map();
        /** @type {Map<string, boolean>} switches outputs.* (false = output not used right now) */
        this.outputs = new Map();
        this.ticker = null;
        this.flushTimer = null;
        this.tickCount = 0;
        this.on('ready', this.onReady.bind(this));
        this.on('stateChange', this.onStateChange.bind(this));
        this.on('message', this.onMessage.bind(this));
        this.on('unload', this.onUnload.bind(this));
    }

    // ================================================================ lifecycle

    async onReady() {
        await this.setStateAsync('info.connection', false, true);
        this.notifier = new Notifier(this);
        // texts the adapter creates itself: German if the system language is German, English otherwise
        const sys = await this.readSystemConfig();
        I.setLanguage(sys.language);
        const STATUS_TEXT = t(STATUS_TEXT_DE, STATUS_TEXT_EN);
        const SUMMARY_TEXT = t(SUMMARY_TEXT_DE, SUMMARY_TEXT_EN);
        const TABLE_TEXT = t(TABLE_TEXT_DE, TABLE_TEXT_EN);
        this.price = Number(String(this.config.pricePerKwh ?? '').replace(',', '.')) || 0;
        const hr = Math.round(Number(this.config.historyRuns));
        this.maxRuns = Number.isFinite(hr) && hr >= 1 ? Math.min(hr, MAX_RUNS_LIMIT) : MAX_RUNS;
        // empty = currency sign from the ioBroker system settings (may be empty too)
        this.currency = String(this.config.currency ?? '').trim() || String(sys.currency || '').trim();
        const c = this.config;
        const fopts = { currency: this.currency };
        for (const [field, opt] of Object.entries(WORD_FIELDS)) {
            fopts[opt] = c[field];
        }
        this.fmt = T.createFormatter(fopts);
        this.tableText = {
            date: textOr(c.tableDate, TABLE_TEXT.date),
            start: textOr(c.tableStart, TABLE_TEXT.start),
            end: textOr(c.tableEnd, TABLE_TEXT.end),
            duration: textOr(c.tableDuration, TABLE_TEXT.duration),
            energy: textOr(c.tableEnergy, TABLE_TEXT.energy),
            cost: textOr(c.tableCost, TABLE_TEXT.cost),
            aborted: textOr(c.tableAborted, TABLE_TEXT.aborted),
            empty: textOr(c.tableEmpty, TABLE_TEXT.empty),
        };
        // HTML list in stats.historyHtml: columns, buttons, look (tab Allgemein)
        this.histOpts = H.readOptions(c);
        // appended to texts that are sent after the quiet time; may be cleared with a single space
        // power outage: minutes a run stays interrupted (per device overridable), 0 = off
        this.outageMax = globalOutageMax(c.outageMax);
        this.heldSuffix = typeof c.wordHeldAt === 'string' && c.wordHeldAt !== '' ? c.wordHeldAt.trim() : t(HELD_SUFFIX_DE, HELD_SUFFIX_EN);
        // global default texts (tab Texte)
        this.globalTexts = {};
        const cap = k => k.charAt(0).toUpperCase() + k.slice(1);
        for (const k of TEXT_KEYS) {
            this.globalTexts[k] = c[`default${cap(k)}`]; // defaultStartText
            this.globalTexts[msgKey(k)] = c[`default${cap(msgKey(k))}`]; // defaultMsgStartText
        }
        this.statusText = {
            off: textOr(c.statusTextOff, STATUS_TEXT.off),
            standby: textOr(c.statusTextStandby, STATUS_TEXT.standby),
            running: textOr(c.statusTextRunning, STATUS_TEXT.running),
            paused: textOr(c.statusTextPaused, STATUS_TEXT.paused),
            interrupted: textOr(c.statusTextInterrupted, STATUS_TEXT.interrupted),
            finished: textOr(c.statusTextFinished, STATUS_TEXT.finished),
            aborted: textOr(c.statusTextAborted, STATUS_TEXT.aborted),
        };
        this.summaryText = {
            running: textOr(c.summaryRunning, SUMMARY_TEXT.running),
            runningRemaining: textOr(c.summaryRunningRemaining, SUMMARY_TEXT.runningRemaining),
            paused: textOr(c.summaryPaused, SUMMARY_TEXT.paused),
            interrupted: textOr(c.summaryInterrupted, SUMMARY_TEXT.interrupted),
            finished: textOr(c.summaryFinished, SUMMARY_TEXT.finished),
            allOff: textOr(c.summaryAllOff, SUMMARY_TEXT.allOff),
        };

        await this.createSummaryObjects();
        if (await this.migrateRows()) {
            // js-controller restarts the adapter because the settings changed: no setup now (avoids "DB closed" errors)
            this.restartPending = true;
            return;
        }
        const rows = Array.isArray(this.config.devices) ? this.config.devices : [];
        const usedKeys = new Set();
        for (const row of rows) {
            if (!row || row.enabled === false) {
                continue;
            }
            const src = row.source === 'state' ? row.stateId : row.powerId;
            if (!row.name || !src || !String(src).trim()) {
                this.log.warn(
                    t(`Gerät ohne Name oder Leistungs-/Status-Datenpunkt übersprungen: ${JSON.stringify(row)}`, `Appliance without name or power/status datapoint skipped: ${JSON.stringify(row)}`),
                );
                continue;
            }
            const cfg = resolveDevice(row, this.globalTexts);
            let key = this.keyFor(cfg.name);
            for (let i = 2; usedKeys.has(key); i++) {
                key = `${this.keyFor(cfg.name)}_${i}`;
            }
            usedKeys.add(key);
            cfg.key = key;
            cfg.row = row;
            try {
                await this.setupDevice(cfg);
            } catch (e) {
                this.log.error(t(`[${cfg.name}] Einrichtung fehlgeschlagen: ${e.message}`, `[${cfg.name}] Setup failed: ${e.message}`));
            }
        }

        await this.subscribeStatesAsync('*.control.*');
        await this.setupOutputs();
        await this.notifier.checkInstances();
        for (const w of R.unknownDevices(
            this.config,
            rows.filter(r => r && r.name).map(r => String(r.name)),
        )) {
            this.log.warn(t(`Empfänger: ${w} – bitte in den Einstellungen (Nachrichten) prüfen.`, `Recipients: ${w} – please check the settings (Messages).`));
        }
        await this.updateSummary();
        // held texts from before a restart: send now if the quiet time is over, otherwise at its end
        this.scheduleFlush();

        this.ticker = this.setInterval(() => this.tick().catch(e => this.log.error(`tick: ${e.message}`)), TICK_MS);
        await this.setStateAsync('info.connection', this.devices.size > 0, true);
        if (!this.devices.size) {
            this.log.warn(t('Keine Geräte konfiguriert - bitte in den Instanz-Einstellungen Geräte anlegen.', 'No appliances configured - please add appliances in the instance settings.'));
        } else {
            this.log.info(t(`Überwache ${this.devices.size} Gerät(e): `, `Monitoring ${this.devices.size} appliance(s): `) + [...this.devices.values()].map(d => d.cfg.name).join(', '));
        }
    }

    /**
     * Brings saved devices up to date, writes the instance settings once (the adapter restarts after that):
     * - 0.6.0: checkbox "Ausschalten = ausgeräumt" (emptiedOnPowerOff) -> select "Fertig-Status beenden" (finishReset)
     * - fields added later get their admin default, otherwise the admin page counts as changed when it opens
     * - 0.11.0: single recipient per message service -> recipient tables (`whatsappRecipients` ...)
     * - 0.16.0: Pushover/Pushsafer/ntfy: general priority (and time to live) + checkbox "Erweiterte Einstellungen"
     *
     * @returns {Promise<boolean>} true = settings written, the adapter is restarted by js-controller
     */
    async migrateRows() {
        const rows = Array.isArray(this.config.devices) ? this.config.devices : [];
        const defaults = deviceRowDefaults();
        const oldFinish = r => r && r.finishReset === undefined && r.emptiedOnPowerOff !== undefined;
        const missing = r => (r ? Object.keys(defaults).filter(k => r[k] === undefined && !(k === 'finishReset' && oldFinish(r))) : []);
        const recipients = R.migrate(this.config);
        // general settings added later: default from io-package (native)
        const general = {};
        for (const [k, v] of Object.entries(nativeDefaults())) {
            if (this.config[k] === undefined && !(recipients && k in recipients.set)) {
                general[k] = v;
            }
        }
        // 0.16.0: Pushover/Pushsafer/ntfy general values + "Erweiterte Einstellungen"
        Object.assign(general, R.migrateEventOptions({ ...this.config, ...general }) || {});
        const rowsOld = rows.some(r => oldFinish(r) || missing(r).length);
        if (!rowsOld && !recipients && !Object.keys(general).length) {
            return false;
        }
        Object.assign(this.config, general, recipients ? recipients.set : {});
        for (const k of recipients ? recipients.remove : []) {
            delete this.config[k];
        }
        const devices = rows.map(r => {
            if (!r) {
                return r;
            }
            let out = r;
            if (oldFinish(out)) {
                const { emptiedOnPowerOff, ...rest } = out;
                out = { ...rest, finishReset: emptiedOnPowerOff === false ? 'manual' : 'auto' };
            }
            const add = missing(out);
            if (add.length) {
                out = { ...out };
                for (const k of add) {
                    out[k] = defaults[k];
                }
            }
            return out;
        });
        this.config.devices = devices;
        try {
            const id = `system.adapter.${this.namespace}`;
            const obj = await this.getForeignObjectAsync(id);
            if (obj && obj.native) {
                if (rowsOld) {
                    obj.native.devices = devices;
                }
                Object.assign(obj.native, general, recipients ? recipients.set : {});
                for (const k of recipients ? recipients.remove : []) {
                    delete obj.native[k];
                }
                await this.setForeignObjectAsync(id, obj);
                this.log.info(
                    t(
                        'Einstellungen an die neue Version angepasst (neue Felder mit Standardwert ergänzt) – Adapter startet neu',
                        'Settings adapted to the new version (new fields added with default values) – adapter restarts',
                    ),
                );
                return true;
            }
        } catch (e) {
            this.log.warn(t(`Einstellungen nicht umgestellt: ${e.message}`, `Settings not migrated: ${e.message}`));
        }
        return false;
    }

    /**
     * @param {() => void} callback done
     */
    onUnload(callback) {
        try {
            this.ticker && this.clearInterval(this.ticker);
            this.flushTimer && this.clearTimeout(this.flushTimer);
            for (const dev of this.devices.values()) {
                this.stopReminder(dev);
                // fire and forget - js-controller gives us a few seconds
                this.setState(`${dev.key}.runState`, JSON.stringify(dev.detector.snapshot()), true);
                this.setState(`${dev.key}.suggestions.data`, JSON.stringify(dev.adv), true);
                this.setState(`${dev.key}.suggestions.learnState`, JSON.stringify({ rec: dev.learnRec, dismissed: dev.dismissed }), true);
                dev.detector.destroy();
            }
        } finally {
            callback();
        }
    }

    // ================================================================== setup

    /**
     * Switches per output (outputs.<service>, outputs.<service>_<name>) for vis, Alexa routines, scripts.
     * The admin stays the only place where outputs and recipients are set up; the switches only say
     * whether an output is used right now.
     *
     * @returns {Array<[string, string]>} id part and name of every switch
     */
    outputList() {
        const c = this.config;
        const out = [];
        if ((Array.isArray(c.alexaDevices) ? c.alexaDevices : []).some(e => e && e.enabled !== false && e.id)) {
            out.push(['alexa', 'Alexa']);
        }
        if (c.sayitEnabled && c.sayitId) {
            out.push(['sayit', 'SayIt']);
        }
        if ((Array.isArray(c.fullyDevices) ? c.fullyDevices : []).some(e => e && e.enabled !== false && e.id)) {
            out.push(['fully', 'Fully Kiosk']);
        }
        if (c.awtrixEnabled && String(c.awtrixInstance || '').trim()) {
            out.push(['awtrix', 'Awtrix']);
        }
        for (const svc of R.SERVICES) {
            if (!c[`${svc.key}Enabled`]) {
                continue;
            }
            out.push([svc.key, svc.label]);
            for (const row of (Array.isArray(c[R.listKey(svc.key)]) ? c[R.listKey(svc.key)] : []).map(R.fullRow)) {
                const id = `${svc.key}_${this.keyFor(row.name)}`;
                if (row.enabled && row.name && !out.some(([k]) => k === id)) {
                    out.push([id, `${svc.label} ${row.name}`]);
                }
            }
        }
        return out;
    }

    async setupOutputs() {
        const list = this.outputList();
        await this.extendObjectAsync('outputs', { type: 'channel', common: { name: I.name('Ausgaben ein/aus (true = wird benutzt)', 'Outputs on/off (true = used)') }, native: {} });
        const wanted = new Set();
        for (const [id, name] of list) {
            const full = `outputs.${id}`;
            wanted.add(`${this.namespace}.${full}`);
            await this.extendObjectAsync(full, {
                type: 'state',
                common: { name: I.name(`${name} benutzen`, `Use ${name}`), type: 'boolean', role: 'switch.enable', read: true, write: true, def: true },
                native: {},
            });
            const st = await this.getStateAsync(full);
            const on = st ? st.val !== false : true;
            this.outputs.set(id, on);
            if (!st || !st.ack) {
                await this.setStateAsync(full, on, true);
            }
        }
        // outputs that are no longer set up
        const objs = await this.getForeignObjectsAsync(`${this.namespace}.outputs.*`, 'state').catch(() => ({}));
        for (const id of Object.keys(objs || {})) {
            if (!wanted.has(id)) {
                await this.delForeignObjectAsync(id).catch(e => this.log.debug(`${id}: ${e}`));
            }
        }
        await this.subscribeStatesAsync('outputs.*');
        const off = list.filter(([id]) => this.outputs.get(id) === false).map(([, n]) => n);
        if (off.length) {
            this.log.info(t(`Ausgaben ausgeschaltet (outputs.*): ${off.join(', ')}`, `Outputs switched off (outputs.*): ${off.join(', ')}`));
        }
    }

    /**
     * @param {string} svc output key (alexa, sayit, whatsapp …)
     * @param {{name?: string}} [row] recipient row
     * @returns {boolean} false if switched off via outputs.*
     */
    outputOn(svc, row) {
        if (this.outputs.get(svc) === false) {
            return false;
        }
        return !(row && row.name && this.outputs.get(`${svc}_${this.keyFor(row.name)}`) === false);
    }

    /**
     * @param {string} name device name
     * @returns {string} object id part
     */
    keyFor(name) {
        const k = String(name)
            .toLowerCase()
            .replace(/ä/g, 'ae')
            .replace(/ö/g, 'oe')
            .replace(/ü/g, 'ue')
            .replace(/ß/g, 'ss')
            .replace(/[^a-z0-9_-]+/g, '_')
            .replace(/^_+|_+$/g, '');
        return k || 'geraet';
    }

    async setupDevice(cfg) {
        cfg.outageMax = cfg.outageMax ?? this.outageMax;
        await this.createDeviceObjects(cfg);

        const dev = {
            cfg,
            key: cfg.key,
            runs: [],
            muted: false,
            energyCounterStart: null,
            energyFactor: 1,
            reminderTimer: null,
            reminderCount: 0,
            soonSent: false,
            lastTickValues: {},
            row: cfg.row, // original admin row (for "apply suggestions")
            adv: A.emptyData(), // collected data for threshold suggestions
            suggestions: {},
            held: { speech: null, message: null }, // texts held in the quiet time
            learnRec: null, // running learning run (recording)
            learnResult: null, // measurements of the last learning run (until applied / discarded)
            dismissed: {}, // auto suggestions hidden with "Verwerfen": key -> value
            learnMatches: {}, // learning run: key -> reason, where the setting already fits
            ranges: {}, // sensible range per threshold from the collected data (A.ranges)
        };
        delete cfg.row;
        try {
            const hs = await this.getStateAsync(`${cfg.key}.held`);
            const h = JSON.parse(String(hs?.val || '{}'));
            for (const kind of HELD_KINDS) {
                dev.held[kind] = h && h[kind] && h[kind].text ? h[kind] : null;
            }
        } catch {
            // keep empty
        }
        try {
            const sd = await this.getStateAsync(`${cfg.key}.suggestions.data`);
            dev.adv = A.normalizeData(JSON.parse(String(sd?.val || '{}')));
        } catch {
            dev.adv = A.emptyData();
        }
        try {
            const lr = await this.getStateAsync(`${cfg.key}.suggestions.learn`);
            const r = lr?.val ? JSON.parse(String(lr.val)) : null;
            dev.learnResult = r && typeof r === 'object' && Number.isFinite(r.durationS) ? r : null;
        } catch {
            dev.learnResult = null;
        }
        try {
            const ls = await this.getStateAsync(`${cfg.key}.suggestions.learnState`);
            const st = JSON.parse(String(ls?.val || '{}'));
            if (st && st.rec && Array.isArray(st.rec.points) && Number.isFinite(st.rec.startTs)) {
                dev.learnRec = st.rec;
            }
            if (st && st.dismissed && typeof st.dismissed === 'object') {
                dev.dismissed = st.dismissed;
            }
        } catch {
            // keep empty
        }

        // stats.history was renamed to stats.historyJson in 0.5.0: take the old data once
        let hist = await this.getStateAsync(`${cfg.key}.stats.historyJson`);
        const old = await this.getStateAsync(`${cfg.key}.stats.history`);
        if ((!hist || !hist.val || hist.val === '[]') && old && old.val) {
            hist = old;
        }
        dev.oldHistory = !!old;
        try {
            const arr = JSON.parse(String(hist?.val || '[]'));
            dev.runs = Array.isArray(arr) ? arr.slice(-this.maxRuns) : [];
        } catch {
            dev.runs = [];
        }
        dev.muted = !!(await this.getStateAsync(`${cfg.key}.control.mute`))?.val;
        const ecs = await this.getStateAsync(`${cfg.key}.energyCounterStart`);
        dev.energyCounterStart = Number.isFinite(ecs?.val) ? Number(ecs.val) : null;

        if (cfg.energyId) {
            const eo = await this.getForeignObjectAsync(cfg.energyId).catch(() => null);
            if (!eo) {
                this.log.warn(
                    t(
                        `[${cfg.name}] Energiezähler ${cfg.energyId} nicht gefunden - Verbrauch wird aus der Leistung berechnet.`,
                        `[${cfg.name}] Energy meter ${cfg.energyId} not found - consumption is calculated from the power.`,
                    ),
                );
                cfg.energyId = '';
            } else {
                dev.energyFactor = String(eo.common?.unit || '').toLowerCase() === 'kwh' ? 1000 : 1;
            }
        }
        const byState = cfg.source === 'state';
        // datapoint that drives the detection: power of the plug or status of the appliance
        cfg.inputId = byState ? cfg.stateId : cfg.powerId;
        const po = await this.getForeignObjectAsync(cfg.inputId).catch(() => null);
        if (!po) {
            this.log.warn(
                t(
                    `[${cfg.name}] ${byState ? 'Status' : 'Leistungs'}-Datenpunkt ${cfg.inputId} existiert (noch) nicht.`,
                    `[${cfg.name}] ${byState ? 'Status' : 'Power'} datapoint ${cfg.inputId} does not exist (yet).`,
                ),
            );
        }

        const det = new (byState ? StateDetector : Detector)(cfg, {
            setTimeout: (fn, ms) => this.setTimeout(fn, ms),
            clearTimeout: t => this.clearTimeout(t),
        });
        dev.detector = det;
        // abort: switched off clearly before the typical duration (maximum pause is always an abort)
        det.abortCheck = info => {
            const typical = this.typicalDuration(dev);
            return !!cfg.abortDetection && info.switchedOff && typical > 0 && info.durationMs < typical * 0.5;
        };
        det.on('status', s => this.onStatus(dev, s).catch(e => this.log.error(`[${cfg.name}] status: ${e.message}`)));
        det.on('start', i => this.onStart(dev, i).catch(e => this.log.error(`[${cfg.name}] start: ${e.message}`)));
        det.on('end', i => this.onEnd(dev, i).catch(e => this.log.error(`[${cfg.name}] end: ${e.message}`)));
        det.on('discard', i => this.log.info(`${t(`[${cfg.name}] Kurzer Lauf ignoriert`, `[${cfg.name}] Short run ignored`)} (${this.fmt.durationShort(i.durationMs)}, ${round(i.energyWh, 0)} Wh)`));
        det.on('spike', i => {
            A.push(i.fromFinished ? dev.adv.spikesFinished : dev.adv.spikesIdle, i.ms, A.LIMITS.spikes);
            this.log.debug(`[${cfg.name}] Short spike without start: ${Math.round(i.ms / 1000)} s`);
        });
        det.on('paused', i => this.onPaused(dev, i).catch(e => this.log.error(`[${cfg.name}] paused: ${e.message}`)));
        det.on('resumed', i => this.onResumed(dev, i).catch(e => this.log.error(`[${cfg.name}] resumed: ${e.message}`)));
        det.on('emptied', i => this.onEmptied(dev, i).catch(e => this.log.error(`[${cfg.name}] emptied: ${e.message}`)));
        det.on('hidden', i =>
            this.log.info(
                t(
                    `[${cfg.name}] Läuft noch: Energiezähler +${round(i.wh, 1)} Wh in ${this.fmt.durationShort(i.gapMs)} ohne Leistungswerte (Ø ${Math.round(i.avgW)} W, Meldungen verloren?) - Ende verschoben`,
                    `[${cfg.name}] Still running: energy meter +${round(i.wh, 1)} Wh in ${this.fmt.durationShort(i.gapMs)} without power values (avg. ${Math.round(i.avgW)} W, reports lost?) - end postponed`,
                ),
            ),
        );

        // restore after restart
        const rs = await this.getStateAsync(`${cfg.key}.runState`);
        if (rs?.val) {
            try {
                det.restore(JSON.parse(String(rs.val)));
                this.log.debug(`[${cfg.name}] State restored: ${det.phase}`);
                if (det.restoreGapMs) {
                    this.log.info(
                        t(
                            `[${cfg.name}] Adapter war ${this.fmt.durationShort(det.restoreGapMs)} aus (Stromausfall?) - zählt nicht zur Laufzeit, Ende-Erkennung läuft weiter`,
                            `[${cfg.name}] Adapter was off for ${this.fmt.durationShort(det.restoreGapMs)} (power outage?) - not counted as runtime, end detection continues`,
                        ),
                    );
                }
            } catch (e) {
                this.log.warn(t(`[${cfg.name}] Gespeicherter Zustand ungültig: ${e.message}`, `[${cfg.name}] Saved state invalid: ${e.message}`));
            }
        }

        this.devices.set(cfg.key, dev);
        const list = this.byPowerId.get(cfg.inputId) || [];
        list.push(dev);
        this.byPowerId.set(cfg.inputId, list);
        await this.subscribeForeignStatesAsync(cfg.inputId);
        dev.extRemainingMs = null;
        if (cfg.remainingId) {
            const rl = this.byRemainingId.get(cfg.remainingId) || [];
            rl.push(dev);
            this.byRemainingId.set(cfg.remainingId, rl);
            await this.subscribeForeignStatesAsync(cfg.remainingId);
            const rv = await this.getForeignStateAsync(cfg.remainingId).catch(() => null);
            this.setExtRemaining(dev, rv?.val);
        }
        if (cfg.switchId) {
            const so = await this.getForeignObjectAsync(cfg.switchId).catch(() => null);
            if (!so) {
                this.log.warn(
                    t(`[${cfg.name}] Schalt-Datenpunkt ${cfg.switchId} nicht gefunden - keine automatische Pause.`, `[${cfg.name}] Switch datapoint ${cfg.switchId} not found - no automatic pause.`),
                );
            } else {
                const rl = this.byRelayId.get(cfg.switchId) || [];
                rl.push(dev);
                this.byRelayId.set(cfg.switchId, rl);
                await this.subscribeForeignStatesAsync(cfg.switchId);
                const rv = await this.getForeignStateAsync(cfg.switchId).catch(() => null);
                if (rv && rv.val !== null && rv.val !== undefined) {
                    det.setRelay(isOn(rv.val), Date.now());
                }
            }
        }

        if (cfg.reachId) {
            const ro = await this.getForeignObjectAsync(cfg.reachId).catch(() => null);
            if (!ro) {
                this.log.warn(
                    t(
                        `[${cfg.name}] Erreichbarkeits-Datenpunkt ${cfg.reachId} nicht gefunden - kein Schutz bei Stromausfall.`,
                        `[${cfg.name}] Reachability datapoint ${cfg.reachId} not found - no power outage protection.`,
                    ),
                );
            } else {
                const rl = this.byReachId.get(cfg.reachId) || [];
                rl.push(dev);
                this.byReachId.set(cfg.reachId, rl);
                await this.subscribeForeignStatesAsync(cfg.reachId);
                const rv = await this.getForeignStateAsync(cfg.reachId).catch(() => null);
                await this.onReach(dev, rv?.val, Date.now());
            }
        }

        // liveness query datapoint (written by pingPlug during radio silence)
        if (cfg.pingId) {
            const pg = await this.getForeignObjectAsync(cfg.pingId).catch(() => null);
            if (!pg) {
                this.log.warn(
                    t(`[${cfg.name}] Abfrage-Datenpunkt ${cfg.pingId} nicht gefunden - keine Lebenszeichen-Abfrage.`, `[${cfg.name}] Query datapoint ${cfg.pingId} not found - no liveness query.`),
                );
                cfg.pingId = '';
            } else if (cfg.switchId && cfg.pingId === cfg.switchId) {
                this.log.warn(
                    t(
                        `[${cfg.name}] Abfrage-Datenpunkt ist der Schalt-Datenpunkt - würde die Steckdose schalten, Abfrage aus.`,
                        `[${cfg.name}] Query datapoint is the switch datapoint - it would switch the plug, query off.`,
                    ),
                );
                cfg.pingId = '';
            }
        }
        // power saving: switch the plug off after a while in status "off" (written by savePower)
        if (cfg.offId) {
            const oo = await this.getForeignObjectAsync(cfg.offId).catch(() => null);
            if (!oo) {
                this.log.warn(t(`[${cfg.name}] Ausschalt-Datenpunkt ${cfg.offId} nicht gefunden - Strom sparen aus.`, `[${cfg.name}] Switch-off datapoint ${cfg.offId} not found - power saving off.`));
                cfg.offId = '';
            } else if (cfg.pingId && cfg.offId === cfg.pingId) {
                this.log.warn(t(`[${cfg.name}] Ausschalt-Datenpunkt ist der Abfrage-Datenpunkt - Strom sparen aus.`, `[${cfg.name}] Switch-off datapoint is the query datapoint - power saving off.`));
                cfg.offId = '';
            } else if (byState) {
                this.log.warn(t(`[${cfg.name}] Strom sparen braucht die Erkennung über Leistung - aus.`, `[${cfg.name}] Power saving needs detection via power - off.`));
                cfg.offId = '';
            }
        }
        // energy counter as evidence for the end check (lost power messages, weak radio)
        if (cfg.energyId && !byState && cfg.counterCheck !== false) {
            const el = this.byEnergyId.get(cfg.energyId) || [];
            el.push(dev);
            this.byEnergyId.set(cfg.energyId, el);
            await this.subscribeForeignStatesAsync(cfg.energyId);
            const ev = await this.getForeignStateAsync(cfg.energyId).catch(() => null);
            if (ev && Number.isFinite(Number(ev.val)) && ev.val !== null && ev.val !== '') {
                det.updateCounter(Number(ev.val) * dev.energyFactor, ev.ts);
            }
        }

        const cur = await this.getForeignStateAsync(cfg.inputId).catch(() => null);
        if (cur && cur.val !== null && cur.val !== undefined) {
            if (byState) {
                det.update(cur.val, Date.now());
            } else {
                det.update(Number(cur.val), Date.now());
                await this.setStateChangedAsync(`${cfg.key}.power`, round(cur.val), true);
            }
        }
        await this.writeStatus(dev, det.status);
        await this.writeStats(dev);
        await this.setStateAsync(`${cfg.key}.control.pause`, det.paused, true);
        if (dev.oldHistory) {
            // data is now in stats.historyJson
            await this.delObjectAsync(`${cfg.key}.stats.history`).catch(e => this.log.debug(`stats.history: ${e}`));
            this.log.info(t(`[${cfg.name}] stats.history in stats.historyJson umbenannt`, `[${cfg.name}] stats.history renamed to stats.historyJson`));
        }
        if (det.status === 'finished') {
            this.startReminder(dev);
        }
        await this.setStateAsync(`${cfg.key}.control.learn`, !!dev.learnRec, true);
        await this.updateSuggestions(dev);
        this.log.debug(`[${cfg.name}] set up: ${JSON.stringify({ ...cfg, startText: undefined, endText: undefined })}`);
    }

    /** @returns {Promise<Record<string, any>>} common of system.config (language, currency, ...), {} if not readable */
    async readSystemConfig() {
        try {
            const obj = await this.getForeignObjectAsync('system.config');
            return (obj && obj.common) || {};
        } catch (e) {
            this.log.debug(`system.config not readable: ${e}`);
            return {};
        }
    }

    async createDeviceObjects(cfg) {
        const k = cfg.key;
        const cur = this.currency;
        await this.extendObjectAsync(k, { type: 'device', common: { name: cfg.name, icon: '' }, native: { type: cfg.type, powerId: cfg.powerId } });
        await this.extendObjectAsync(`${k}.stats`, { type: 'channel', common: { name: I.name('Statistik', 'Statistics') }, native: {} });
        await this.extendObjectAsync(`${k}.control`, { type: 'channel', common: { name: I.name('Steuerung', 'Control') }, native: {} });

        /** @type {[string, Partial<ioBroker.StateCommon>][]} */
        const states = [
            ['status', { name: 'Status', type: 'string', role: 'state', states: { ...this.statusText }, def: 'off' }],
            ['statusText', { name: I.name('Status (Text)', 'Status (text)'), type: 'string', role: 'text', def: '' }],
            ['running', { name: I.name('Läuft', 'Running'), type: 'boolean', role: 'indicator.working', def: false }],
            ['finished', { name: I.name('Fertig, noch nicht erledigt', 'Finished, not done yet'), type: 'boolean', role: 'indicator', def: false }],
            ['paused', { name: I.name('Pausiert', 'Paused'), type: 'boolean', role: 'indicator', def: false }],
            [
                'lastEvent',
                {
                    name: I.name(
                        'Letztes Ereignis (start, pause, resume, outage, outageEnd, end, abort, soon, reminder, plugOff, done)',
                        'Last event (start, pause, resume, outage, outageEnd, end, abort, soon, reminder, plugOff, done)',
                    ),
                    type: 'string',
                    role: 'text',
                    def: '',
                },
            ],
            [
                'unreachable',
                {
                    name: I.name('Steckdose nicht erreichbar (Erreichbarkeits-Datenpunkt)', 'Plug unreachable (reachability datapoint)'),
                    type: 'boolean',
                    role: 'indicator.maintenance.unreach',
                    def: false,
                },
            ],
            ['lastEventAt', { name: I.name('Letztes Ereignis um', 'Last event at'), type: 'number', role: 'date', def: 0 }],
            ['power', { name: I.name('Leistung', 'Power'), type: 'number', role: 'value.power', unit: 'W', def: 0 }],
            ['runtime', { name: I.name('Laufzeit', 'Runtime'), type: 'number', role: 'value.interval', unit: 'min', def: 0 }],
            ['runtimeText', { name: I.name('Laufzeit (Text)', 'Runtime (text)'), type: 'string', role: 'text', def: '' }],
            ['remaining', { name: I.name('Restzeit (geschätzt)', 'Remaining time (estimated)'), type: 'number', role: 'value.interval', unit: 'min', def: 0 }],
            ['remainingText', { name: I.name('Restzeit (Text)', 'Remaining time (text)'), type: 'string', role: 'text', def: '' }],
            ['progress', { name: I.name('Fortschritt (geschätzt)', 'Progress (estimated)'), type: 'number', role: 'level', unit: '%', min: 0, max: 100, def: 0 }],
            ['estimatedEnd', { name: I.name('Voraussichtliches Ende', 'Estimated end'), type: 'string', role: 'text', def: '' }],
            ['startedAt', { name: I.name('Gestartet um', 'Started at'), type: 'number', role: 'date', def: 0 }],
            ['endedAt', { name: I.name('Beendet um', 'Ended at'), type: 'number', role: 'date', def: 0 }],
            ['energyRun', { name: I.name('Verbrauch aktueller/letzter Lauf', 'Consumption of current/last run'), type: 'number', role: 'value.energy', unit: 'kWh', def: 0 }],
            ['costRun', { name: I.name('Kosten aktueller/letzter Lauf', 'Cost of current/last run'), type: 'number', role: 'value', unit: cur, def: 0 }],
            ['lastMessage', { name: I.name('Letzte Meldung', 'Last notification'), type: 'string', role: 'text', def: '' }],
            ['energyCounterStart', { name: I.name('Zählerstand beim Start (intern)', 'Meter reading at start (internal)'), type: 'number', role: 'value', def: 0 }],
            ['runState', { name: I.name('Interner Zustand (für Neustart)', 'Internal state (for restart)'), type: 'string', role: 'json', def: '' }],
            ['held', { name: I.name('Zurückgehaltene Meldungen (Ruhezeit, intern)', 'Held notifications (quiet hours, internal)'), type: 'string', role: 'json', def: '' }],
            ['stats.runs', { name: I.name('Anzahl Läufe', 'Number of runs'), type: 'number', role: 'value', def: 0 }],
            ['stats.energyTotal', { name: I.name('Verbrauch gesamt', 'Total consumption'), type: 'number', role: 'value.energy', unit: 'kWh', def: 0 }],
            ['stats.costTotal', { name: I.name('Kosten gesamt', 'Total cost'), type: 'number', role: 'value', unit: cur, def: 0 }],
            ['stats.avgDuration', { name: I.name('Typische Laufzeit (Median)', 'Typical runtime (median)'), type: 'number', role: 'value.interval', unit: 'min', def: 0 }],
            ['stats.avgEnergy', { name: I.name('Typischer Verbrauch (Median)', 'Typical consumption (median)'), type: 'number', role: 'value.energy', unit: 'kWh', def: 0 }],
            ['stats.lastRun', { name: I.name('Letzter Lauf', 'Last run'), type: 'string', role: 'json', def: '' }],
            [
                'stats.historyJson',
                { name: I.name(`Letzte ${this.maxRuns} Läufe (Rohdaten, ältester zuerst)`, `Last ${this.maxRuns} runs (raw data, oldest first)`), type: 'string', role: 'json', def: '[]' },
            ],
            ['stats.historyHtml', { name: I.name(`Letzte ${this.maxRuns} Läufe (HTML für vis)`, `Last ${this.maxRuns} runs (HTML for vis)`), type: 'string', role: 'html', def: '' }],
            [
                'stats.historyTable',
                {
                    name: I.name(`Letzte ${this.maxRuns} Läufe (JSON-Tabelle für vis, neuester zuerst)`, `Last ${this.maxRuns} runs (JSON table for vis, newest first)`),
                    type: 'string',
                    role: 'json',
                    def: '[]',
                },
            ],
        ];
        for (const [id, common] of states) {
            await this.extendObjectAsync(`${k}.${id}`, { type: 'state', common: { read: true, write: false, ...common }, native: {} });
        }
        await this.extendObjectAsync(`${k}.suggestions`, {
            type: 'channel',
            common: { name: I.name('Schwellwert-Vorschläge (werden nicht automatisch übernommen)', 'Threshold suggestions (not applied automatically)') },
            native: {},
        });
        /** @type {[string, Partial<ioBroker.StateCommon>][]} */
        const sug = [
            ['suggestions.text', { name: I.name('Vorschläge (Text)', 'Suggestions (text)'), type: 'string', role: 'text', def: '' }],
            ['suggestions.count', { name: I.name('Anzahl Vorschläge', 'Number of suggestions'), type: 'number', role: 'value', def: 0 }],
            ['suggestions.json', { name: I.name('Vorschläge (JSON)', 'Suggestions (JSON)'), type: 'string', role: 'json', def: '{}' }],
            ['suggestions.data', { name: I.name('Gesammelte Messwerte (intern)', 'Collected measurements (internal)'), type: 'string', role: 'json', def: '' }],
            ['suggestions.learn', { name: I.name('Lernlauf-Ergebnis (JSON)', 'Learning run result (JSON)'), type: 'string', role: 'json', def: '' }],
            [
                'suggestions.learnState',
                { name: I.name('Lernlauf-Aufzeichnung und verworfene Vorschläge (intern)', 'Learning run recording and discarded suggestions (internal)'), type: 'string', role: 'json', def: '' },
            ],
        ];
        for (const key of A.KEYS) {
            sug.push([`suggestions.${key}`, { name: I.name(`Vorschlag ${A.LABELS_DE[key]}`, `Suggestion ${A.LABELS_EN[key]}`), type: 'number', role: 'value', unit: A.UNIT[key], def: null }]);
        }
        for (const [id, common] of sug) {
            await this.extendObjectAsync(`${k}.${id}`, { type: 'state', common: { read: true, write: false, ...common }, native: {} });
        }
        const controls = [
            ['control.confirm', { name: I.name('Erledigt / Quittieren', 'Done / acknowledge'), type: 'boolean', role: 'button', read: false, write: true, def: false }],
            ['control.pause', { name: I.name('Pause (true) / weiter (false)', 'Pause (true) / resume (false)'), type: 'boolean', role: 'switch', read: true, write: true, def: false }],
            ['control.mute', { name: I.name('Meldungen stumm', 'Mute notifications'), type: 'boolean', role: 'switch', read: true, write: true, def: false }],
            [
                'control.learn',
                { name: I.name('Lernlauf (true = starten, false = stoppen)', 'Learning run (true = start, false = stop)'), type: 'boolean', role: 'switch', read: true, write: true, def: false },
            ],
            ['control.resetStats', { name: I.name('Statistik zurücksetzen', 'Reset statistics'), type: 'boolean', role: 'button', read: false, write: true, def: false }],
        ];
        for (const [id, common] of controls) {
            await this.extendObjectAsync(`${k}.${id}`, { type: 'state', common, native: {} });
        }
    }

    async createSummaryObjects() {
        await this.extendObjectAsync('summary', { type: 'channel', common: { name: I.name('Übersicht', 'Summary') }, native: {} });
        await this.extendObjectAsync('summary.anyRunning', {
            type: 'state',
            common: { name: I.name('Irgendein Gerät läuft', 'Any appliance running'), type: 'boolean', role: 'indicator.working', read: true, write: false, def: false },
            native: {},
        });
        await this.extendObjectAsync('summary.anyFinished', {
            type: 'state',
            common: { name: I.name('Irgendein Gerät fertig (nicht erledigt)', 'Any appliance finished (not done)'), type: 'boolean', role: 'indicator', read: true, write: false, def: false },
            native: {},
        });
        await this.extendObjectAsync('summary.finishedNames', {
            type: 'state',
            common: { name: I.name('Fertige Geräte (Namen)', 'Finished appliances (names)'), type: 'string', role: 'text', read: true, write: false, def: '' },
            native: {},
        });
        await this.extendObjectAsync('summary.anyAborted', {
            type: 'state',
            common: { name: I.name('Irgendein Gerät abgebrochen (nicht erledigt)', 'Any appliance aborted (not done)'), type: 'boolean', role: 'indicator', read: true, write: false, def: false },
            native: {},
        });
        await this.extendObjectAsync('summary.abortedNames', {
            type: 'state',
            common: { name: I.name('Abgebrochene Geräte (Namen)', 'Aborted appliances (names)'), type: 'string', role: 'text', read: true, write: false, def: '' },
            native: {},
        });
        await this.extendObjectAsync('summary.anyPaused', {
            type: 'state',
            common: { name: I.name('Irgendein Gerät pausiert oder unterbrochen', 'Any appliance paused or interrupted'), type: 'boolean', role: 'indicator', read: true, write: false, def: false },
            native: {},
        });
        await this.extendObjectAsync('summary.pausedNames', {
            type: 'state',
            common: { name: I.name('Pausierte oder unterbrochene Geräte (Namen)', 'Paused or interrupted appliances (names)'), type: 'string', role: 'text', read: true, write: false, def: '' },
            native: {},
        });
        await this.extendObjectAsync('summary.text', {
            type: 'state',
            common: { name: I.name('Zusammenfassung', 'Summary text'), type: 'string', role: 'text', read: true, write: false, def: '' },
            native: {},
        });
    }

    // ================================================================= events

    /**
     * @param {string} id state id
     * @param {ioBroker.State | null | undefined} state state
     */
    async onStateChange(id, state) {
        if (!state) {
            return;
        }
        const devs = this.byPowerId.get(id);
        if (devs) {
            for (const dev of devs) {
                if (dev.cfg.source === 'state') {
                    dev.detector.update(state.val, state.ts);
                    continue;
                }
                if (dev.learnRec && !L.addPoint(dev.learnRec, state.ts, Number(state.val))) {
                    await this.stopLearn(dev, t('Speicher voll', 'memory full'));
                }
                dev.detector.update(Number(state.val), state.ts);
                await this.setStateChangedAsync(`${dev.key}.power`, round(state.val), true);
            }
            return;
        }
        const eDevs = this.byEnergyId.get(id);
        if (eDevs) {
            const v = Number(state.val);
            if (state.val !== null && state.val !== '' && Number.isFinite(v)) {
                for (const dev of eDevs) {
                    dev.detector.updateCounter(v * dev.energyFactor, state.ts);
                }
            }
            return;
        }
        const remDevs = this.byRemainingId.get(id);
        if (remDevs) {
            for (const dev of remDevs) {
                this.setExtRemaining(dev, state.val);
                await this.updateLive(dev);
            }
            return;
        }
        const rdevs = this.byRelayId.get(id);
        if (rdevs) {
            for (const dev of rdevs) {
                dev.detector.setRelay(isOn(state.val), state.ts);
            }
        }
        const reach = this.byReachId.get(id);
        if (reach) {
            for (const dev of reach) {
                await this.onReach(dev, state.val, state.ts);
            }
        }
        if (rdevs || reach) {
            return;
        }
        if (state.ack || !id.startsWith(`${this.namespace}.`)) {
            return;
        }
        const om = /^[^.]+\.\d+\.outputs\.([^.]+)$/.exec(id);
        if (om) {
            const on = !(state.val === false || state.val === 0 || state.val === 'false');
            this.outputs.set(om[1], on);
            await this.setStateAsync(id, on, true);
            this.log.info(t(`Ausgabe ${om[1]} ${on ? 'eingeschaltet' : 'ausgeschaltet'}`, `Output ${om[1]} ${on ? 'switched on' : 'switched off'}`));
            return;
        }
        const m = /^[^.]+\.\d+\.([^.]+)\.control\.(\w+)$/.exec(id);
        const dev = m && this.devices.get(m[1]);
        if (!dev) {
            return;
        }
        switch (m[2]) {
            case 'confirm':
                if (state.val) {
                    dev.detector.confirm();
                }
                break;
            case 'pause':
                dev.detector.setPause(!!state.val);
                await this.setStateAsync(id, dev.detector.paused, true);
                break;
            case 'learn':
                if (state.val && !dev.learnRec) {
                    await this.startLearn(dev);
                } else if (!state.val && dev.learnRec) {
                    await this.stopLearn(dev, 'control.learn');
                } else {
                    await this.setStateAsync(id, !!dev.learnRec, true);
                }
                break;
            case 'mute':
                dev.muted = !!state.val;
                await this.setStateAsync(id, dev.muted, true);
                this.log.info(t(`[${dev.cfg.name}] Meldungen ${dev.muted ? 'stumm' : 'aktiv'}`, `[${dev.cfg.name}] Notifications ${dev.muted ? 'muted' : 'active'}`));
                break;
            case 'resetStats':
                if (state.val) {
                    dev.runs = [];
                    // per-run values belong to the statistics; power levels stay valid
                    dev.adv.pauses = [];
                    dev.adv.durations = [];
                    await this.writeStats(dev);
                    await this.updateSuggestions(dev, true);
                    this.log.info(t(`[${dev.cfg.name}] Statistik zurückgesetzt`, `[${dev.cfg.name}] Statistics reset`));
                }
                break;
        }
    }

    async onStatus(dev, status) {
        await this.writeStatus(dev, status);
        await this.persist(dev);
        await this.updateSummary();
    }

    async onStart(dev, info) {
        const { cfg } = dev;
        this.stopReminder(dev);
        dev.soonSent = false;
        // the start is back-dated: subtract what was used during the start confirmation
        const counter = await this.readEnergyCounter(dev);
        dev.energyCounterStart = counter !== null ? Math.max(0, counter - dev.detector.currentEnergyWh()) : null;
        await this.setStateAsync(`${dev.key}.energyCounterStart`, dev.energyCounterStart ?? 0, true);
        await this.setStateAsync(`${dev.key}.startedAt`, info.ts, true);
        await this.setStateAsync(`${dev.key}.energyRun`, 0, true);
        await this.setStateAsync(`${dev.key}.costRun`, 0, true);
        await this.updateLive(dev);
        this.log.info(t(`[${cfg.name}] Start erkannt (${this.fmt.time(info.ts)})`, `[${cfg.name}] Start detected (${this.fmt.time(info.ts)})`));
        await this.send(dev, 'start', this.vars(dev, { startTs: info.ts }));
        await this.persist(dev);
    }

    async onEnd(dev, info) {
        const { cfg } = dev;
        // energy: prefer the plug's counter, fall back to integrated power
        let wh = info.energyWh;
        const counterNow = await this.readEnergyCounter(dev);
        if (counterNow !== null && dev.energyCounterStart !== null) {
            const diff = counterNow - dev.energyCounterStart;
            // counter reset or nonsense -> keep integral
            if (diff >= 0 && diff <= Math.max(info.energyWh * 3, info.energyWh + 200)) {
                wh = diff;
            }
        }
        const cost = (wh / 1000) * this.price;
        const aborted = !!info.aborted;

        const run = {
            start: info.startTs,
            end: info.endTs,
            min: round(info.durationMs / 60000, 1),
            kwh: round(wh / 1000, 3),
            cost: round(cost, 2),
            aborted,
        };
        if (info.pausedMs > 0) {
            run.pausedMin = round(info.pausedMs / 60000, 1);
        }
        dev.runs.push(run);
        dev.runs = dev.runs.slice(-this.maxRuns);

        await this.setStateAsync(`${dev.key}.endedAt`, info.endTs, true);
        await this.setStateAsync(`${dev.key}.energyRun`, run.kwh, true);
        await this.setStateAsync(`${dev.key}.costRun`, run.cost, true);
        await this.setStateAsync(`${dev.key}.runtime`, Math.round(run.min), true);
        await this.setStateAsync(`${dev.key}.runtimeText`, this.fmt.durationShort(info.durationMs), true);
        await this.setStateAsync(`${dev.key}.remaining`, 0, true);
        await this.setStateAsync(`${dev.key}.remainingText`, '', true);
        await this.setStateAsync(`${dev.key}.progress`, aborted ? 0 : 100, true);
        await this.setStateAsync(`${dev.key}.estimatedEnd`, '', true);
        await this.writeStats(dev);

        const vars = this.vars(dev, { startTs: info.startTs, endTs: info.endTs, durationMs: info.durationMs, wh, cost });
        this.log.info(
            `${t(
                `[${cfg.name}] ${aborted ? 'Abbruch' : 'Ende'} erkannt: `,
                `[${cfg.name}] ${aborted ? 'Abort' : 'End'} detected: `,
            )}${this.fmt.durationShort(info.durationMs)}, ${run.kwh} kWh, ${run.cost} ${this.currency}`,
        );
        if (aborted) {
            await this.send(dev, 'abort', vars);
        } else {
            await this.send(dev, 'end', vars);
            this.startReminder(dev);
        }
        // aborted runs are not representative for pauses and durations
        if (!aborted) {
            A.push(dev.adv.pauses, info.maxPauseMs || 0, A.LIMITS.runs);
            A.push(dev.adv.durations, info.durationMs, A.LIMITS.runs);
        }
        if (dev.learnRec) {
            dev.learnRec.sawEnd = true; // auto stop once switched off / confirmed
        } else if (!aborted && dev.learnResult) {
            // the learning run counts until the long-term data has enough runs of its own
            dev.learnResult.runsSince = (dev.learnResult.runsSince || 0) + 1;
            if (dev.learnResult.runsSince >= A.MIN.runs) {
                dev.learnResult = null;
                this.log.info(
                    t(
                        `[${cfg.name}] Lernlauf-Ergebnis abgelöst - es gibt jetzt genug Läufe für die automatischen Vorschläge`,
                        `[${cfg.name}] Learning run result replaced - there are enough runs for automatic suggestions now`,
                    ),
                );
            }
            await this.saveLearn(dev);
        }
        await this.updateSuggestions(dev, true);
        await this.persist(dev);
    }

    async onEmptied(dev, info) {
        this.stopReminder(dev);
        this.log.info(t(`[${dev.cfg.name}] ${info.manual ? 'Quittiert' : 'Ausgeschaltet'} - erledigt`, `[${dev.cfg.name}] ${info.manual ? 'Acknowledged' : 'Switched off'} - done`));
        await this.setEvent(dev, 'done', info.ts);
        // learning run: stops by itself once the program is over and the device was switched off / confirmed
        if (dev.learnRec && dev.learnRec.sawEnd) {
            await this.stopLearn(dev, info.manual ? 'quittiert' : 'ausgeschaltet');
        }
        await this.persist(dev);
    }

    /**
     * Value of the reachability datapoint.
     *
     * @param {any} dev device
     * @param {any} val value
     * @param {number} ts time
     */
    async onReach(dev, val, ts) {
        const un = isUnreachable(dev.cfg.reachId, dev.cfg.reachMode, val);
        if (un === null) {
            return;
        }
        const before = !dev.detector.reachable;
        await this.setStateChangedAsync(`${dev.key}.unreachable`, un, true);
        if (un !== before) {
            this.log.info(t(`[${dev.cfg.name}] Steckdose ${un ? 'nicht erreichbar' : 'wieder erreichbar'}`, `[${dev.cfg.name}] Plug ${un ? 'unreachable' : 'reachable again'}`));
        }
        dev.detector.setReachable(!un, Number.isFinite(ts) ? ts : Date.now());
    }

    async onPaused(dev, info) {
        if (info.source === 'outage') {
            this.log.info(
                t(
                    `[${dev.cfg.name}] Unterbrochen (Steckdose nicht erreichbar - Stromausfall?), höchstens ${dev.cfg.outageMax} min`,
                    `[${dev.cfg.name}] Interrupted (plug unreachable - power outage?), at most ${dev.cfg.outageMax} min`,
                ),
            );
            await this.updateLive(dev, true);
            await this.send(dev, 'outage', this.vars(dev, { startTs: dev.detector.startTs }));
            await this.persist(dev);
            return;
        }
        this.log.info(
            t(
                `[${dev.cfg.name}] Pausiert (${info.source === 'relay' ? 'Steckdose ausgeschaltet' : 'control.pause'})`,
                `[${dev.cfg.name}] Paused (${info.source === 'relay' ? 'plug switched off' : 'control.pause'})`,
            ),
        );
        await this.setStateAsync(`${dev.key}.control.pause`, true, true);
        await this.updateLive(dev, true);
        await this.send(dev, 'pause', this.vars(dev, { startTs: dev.detector.startTs }));
        await this.persist(dev);
    }

    async onResumed(dev, info) {
        if (info.source === 'outage') {
            this.log.info(
                t(
                    `[${dev.cfg.name}] Läuft weiter nach Unterbrechung (${this.fmt.durationShort(info.pausedMs)})`,
                    `[${dev.cfg.name}] Running again after interruption (${this.fmt.durationShort(info.pausedMs)})`,
                ),
            );
            dev.soonSent = false;
            await this.updateLive(dev);
            await this.send(dev, 'outageEnd', this.vars(dev, { startTs: dev.detector.startTs, pausedMs: info.pausedMs }));
            await this.persist(dev);
            return;
        }
        this.log.info(t(`[${dev.cfg.name}] Läuft weiter (Pause ${this.fmt.durationShort(info.pausedMs)})`, `[${dev.cfg.name}] Running again (pause ${this.fmt.durationShort(info.pausedMs)})`));
        await this.setStateAsync(`${dev.key}.control.pause`, false, true);
        dev.soonSent = false;
        await this.updateLive(dev);
        await this.send(dev, 'resume', this.vars(dev, { startTs: dev.detector.startTs, pausedMs: info.pausedMs }));
        await this.persist(dev);
    }

    /** @param {any} dev device @param {string} event event name @param {number} [ts] time */
    async setEvent(dev, event, ts) {
        await this.setStateAsync(`${dev.key}.lastEvent`, event, true);
        await this.setStateAsync(`${dev.key}.lastEventAt`, ts || Date.now(), true);
    }

    // ============================================================= reminders

    startReminder(dev) {
        this.stopReminder(dev);
        // per device, empty (null) = global value from tab Allgemein
        const every = Number(dev.cfg.reminderInterval ?? this.config.reminderInterval) || 0; // minutes
        const max = Number(dev.cfg.reminderCount ?? this.config.reminderCount) || 0;
        if (every <= 0 || max <= 0 || !(dev.cfg.speakReminder || dev.cfg.msgReminder)) {
            return;
        }
        dev.reminderCount = 0;
        const next = () => {
            dev.reminderTimer = this.setTimeout(async () => {
                dev.reminderTimer = null;
                if (dev.detector.status !== 'finished') {
                    return;
                }
                dev.reminderCount++;
                const endTs = dev.detector.finishedTs || Date.now();
                await this.send(dev, 'reminder', this.vars(dev, { endTs, sinceEnd: Date.now() - endTs })).catch(e => this.log.warn(`reminder: ${e.message}`));
                if (dev.reminderCount < max) {
                    next();
                }
            }, every * 60_000);
        };
        next();
    }

    stopReminder(dev) {
        if (dev.reminderTimer) {
            this.clearTimeout(dev.reminderTimer);
            dev.reminderTimer = null;
        }
    }

    // ================================================================ helpers

    async readEnergyCounter(dev) {
        if (!dev.cfg.energyId) {
            return null;
        }
        const st = await this.getForeignStateAsync(dev.cfg.energyId).catch(() => null);
        const v = Number(st?.val);
        return Number.isFinite(v) ? v * dev.energyFactor : null;
    }

    /**
     * Remaining time reported by the appliance (remainingId).
     *
     * @param {any} dev device
     * @param {any} val value (seconds or minutes, see remainingUnit)
     */
    setExtRemaining(dev, val) {
        const n = Number(val);
        dev.extRemainingMs = val === null || val === undefined || val === '' || !Number.isFinite(n) || n < 0 ? null : n * (dev.cfg.remainingUnit === 'min' ? 60000 : 1000);
    }

    /**
     * Remaining time and expected total duration of the current run.
     *
     * @param {any} dev device
     * @param {number} elapsed runtime so far (ms)
     * @returns {{remaining: number, total: number}} ms (0 = unknown)
     */
    remainingFor(dev, elapsed) {
        if (dev.extRemainingMs !== null && dev.extRemainingMs !== undefined) {
            return { remaining: dev.extRemainingMs, total: elapsed + dev.extRemainingMs };
        }
        const typical = this.typicalDuration(dev);
        return { remaining: typical > 0 ? Math.max(0, typical - elapsed) : 0, total: typical };
    }

    /** @returns {number} typical duration in ms (median of recent, not aborted runs) */
    typicalDuration(dev) {
        const ok = dev.runs.filter(r => !r.aborted && r.min > 0).slice(-LEARN_RUNS);
        return ok.length >= MIN_LEARN_RUNS ? median(ok.map(r => r.min)) * 60000 : 0;
    }

    /**
     * Placeholder values for texts.
     *
     * @param {any} dev device
     * @param {Record<string, any>} o values
     * @returns {Record<string, string>} placeholder map
     */
    vars(dev, o = {}) {
        const now = Date.now();
        const typical = this.typicalDuration(dev);
        const det = dev.detector;
        const elapsed = o.startTs ? (det && (det.running || det.paused) ? det.elapsed() : now - o.startTs) : 0;
        const remainingMs = !o.endTs ? this.remainingFor(dev, elapsed).remaining : 0;
        return {
            name: dev.cfg.name,
            time: this.fmt.time(now),
            start: o.startTs ? this.fmt.time(o.startTs) : '',
            end: o.endTs ? this.fmt.time(o.endTs) : '',
            duration: o.durationMs !== undefined ? this.fmt.duration(o.durationMs) : '',
            durationShort: o.durationMs !== undefined ? this.fmt.durationShort(o.durationMs) : '',
            energy: o.wh !== undefined ? this.fmt.energy(o.wh) : '',
            kwh: o.wh !== undefined ? this.fmt.number(o.wh / 1000, 2) : '',
            cost: o.cost !== undefined ? this.fmt.cost(o.cost) : '',
            remaining: remainingMs ? this.fmt.duration(remainingMs) : '',
            estimatedEnd: remainingMs ? this.fmt.time(now + remainingMs) : '',
            sinceEnd: o.sinceEnd !== undefined ? this.fmt.duration(o.sinceEnd) : '',
            paused: o.pausedMs !== undefined ? this.fmt.duration(o.pausedMs) : '',
            runtime: det && (det.running || det.paused) ? this.fmt.duration(det.elapsed()) : '',
            typical: typical ? this.fmt.duration(typical) : '',
            // raw numbers for own wording, e.g. "{remainingMin} minuti"
            durationMin: o.durationMs !== undefined ? Math.round(o.durationMs / 60000) : '',
            durationH: o.durationMs !== undefined ? Math.floor(Math.round(o.durationMs / 60000) / 60) : '',
            durationM: o.durationMs !== undefined ? Math.round(o.durationMs / 60000) % 60 : '',
            remainingMin: remainingMs ? Math.round(remainingMs / 60000) : '',
            sinceEndMin: o.sinceEnd !== undefined ? Math.round(o.sinceEnd / 60000) : '',
            typicalMin: typical ? Math.round(typical / 60000) : '',
            whValue: o.wh !== undefined ? Math.round(o.wh) : '',
            kwhValue: o.wh !== undefined ? this.fmt.number(o.wh / 1000, 2) : '',
            costValue: o.cost !== undefined ? this.fmt.number(o.cost, 2) : '',
            currency: this.currency,
            date: this.fmt.date(o.endTs || o.startTs || now),
        };
    }

    /**
     * Render the event texts (speech + message) and send them.
     *
     * @param {any} dev device
     * @param {string} event start|end|reminder|abort|soon|pause|resume
     * @param {Record<string, any>} vars placeholder values
     */
    async send(dev, event, vars) {
        await this.setEvent(dev, event);
        const key = EVENT_TEXT_KEY[event];
        const speech = T.render(dev.cfg[key], vars);
        const message = T.render(dev.cfg[msgKey(key)], vars) || speech;
        if (!speech && !message) {
            return;
        }
        await this.setStateAsync(`${dev.key}.lastMessage`, F.plain(message), true);
        if (dev.muted) {
            this.log.debug(`[${dev.cfg.name}] muted: ${message}`);
            return;
        }
        const heldNow = new Set();
        const before = JSON.stringify(dev.held);
        // table in the e-mail (only filled values)
        const details = [
            [t('Start', 'Start'), vars.start],
            [t('Ende', 'End'), vars.end],
            [t('Laufzeit', 'Runtime'), vars.duration],
            [t('Pausiert', 'Paused'), vars.paused],
            [t('Verbrauch', 'Consumption'), vars.energy],
            [t('Kosten', 'Cost'), vars.cost],
            [t('Restzeit', 'Remaining'), vars.remaining],
            [t('Fertig seit', 'Finished since'), vars.sinceEnd],
        ].filter(([, v]) => v !== undefined && v !== null && String(v) !== '');
        await this.notifier.notify(event, { speech, message, details }, dev.cfg, (kind, text) => {
            // only the latest held text per device and output kind survives
            dev.held[kind] = { event, text, ts: Date.now() };
            heldNow.add(kind);
        });
        // a newer text went out normally: the held one is outdated
        if (event !== 'reminder') {
            for (const kind of HELD_KINDS) {
                if (!heldNow.has(kind) && dev.held[kind] && !this.notifier.isQuiet(kind)) {
                    dev.held[kind] = null;
                }
            }
        }
        if (JSON.stringify(dev.held) !== before) {
            await this.saveHeld(dev);
            this.scheduleFlush();
        }
    }

    // ======================================================= held messages

    /**
     * Is a held text still worth sending? E.g. "ist fertig" is dropped once the laundry was taken out.
     *
     * @param {any} dev device
     * @param {{event: string}} h held entry
     * @returns {boolean} true if it should still be sent
     */
    heldStillValid(dev, h) {
        const det = dev.detector;
        switch (h.event) {
            case 'start':
            case 'soon':
            case 'resume':
                return !!det.running;
            case 'pause':
                return det.status === 'paused';
            case 'outage':
                return det.status === 'interrupted';
            case 'outageEnd':
                return !!det.running;
            case 'plugOff':
                return det.status === 'off';
            case 'end':
                return det.status === 'finished';
            case 'abort':
                return !det.running && !det.paused;
            default:
                return false;
        }
    }

    async saveHeld(dev) {
        await this.setStateAsync(`${dev.key}.held`, JSON.stringify(dev.held), true);
    }

    /** One timer for all devices: fires at the end of the next quiet time that holds something. */
    scheduleFlush() {
        if (this.flushTimer) {
            this.clearTimeout(this.flushTimer);
            this.flushTimer = null;
        }
        let flushInMs = null;
        for (const kind of HELD_KINDS) {
            if (![...this.devices.values()].some(d => d.held[kind])) {
                continue;
            }
            let ms = 0;
            if (this.notifier.isQuiet(kind)) {
                ms = T.msUntilTime(this.notifier.quietEnd(kind)) ?? 60_000;
                ms += 1000; // safely after the end of the window
            }
            flushInMs = flushInMs === null ? ms : Math.min(flushInMs, ms);
        }
        if (flushInMs !== null) {
            this.flushTimer = this.setTimeout(() => {
                this.flushTimer = null;
                this.flushHeld().catch(e => this.log.error(`send held: ${e.message}`));
            }, flushInMs);
        }
    }

    async flushHeld() {
        const enabled = { speech: !!this.config.quietResend, message: !!this.config.msgQuietResend };
        for (const dev of this.devices.values()) {
            let changed = false;
            for (const kind of HELD_KINDS) {
                const h = dev.held[kind];
                if (!h || this.notifier.isQuiet(kind)) {
                    continue;
                }
                dev.held[kind] = null;
                changed = true;
                if (!enabled[kind] || dev.muted || !this.heldStillValid(dev, h)) {
                    this.log.debug(`[${dev.cfg.name}] ${h.event} not sent later (done or switched off)`);
                    continue;
                }
                const suffix = T.render(this.heldSuffix, { time: this.fmt.time(h.ts) });
                await this.notifier.deliver(kind, suffix ? `${h.text} ${suffix}` : h.text, dev.cfg, h.event);
            }
            if (changed) {
                await this.saveHeld(dev);
            }
        }
        this.scheduleFlush();
    }

    async persist(dev) {
        await this.setStateAsync(`${dev.key}.runState`, JSON.stringify(dev.detector.snapshot()), true);
    }

    async writeStatus(dev, status) {
        await this.setStateChangedAsync(`${dev.key}.status`, status, true);
        await this.setStateChangedAsync(`${dev.key}.statusText`, this.statusText[status] || status, true);
        await this.setStateChangedAsync(`${dev.key}.running`, status === 'running', true);
        await this.setStateChangedAsync(`${dev.key}.finished`, status === 'finished', true);
        await this.setStateChangedAsync(`${dev.key}.paused`, status === 'paused', true);
    }

    async writeStats(dev) {
        const runs = dev.runs;
        const ok = runs.filter(r => !r.aborted).slice(-LEARN_RUNS);
        const energy = runs.reduce((s, r) => s + (Number(r.kwh) || 0), 0);
        const cost = runs.reduce((s, r) => s + (Number(r.cost) || 0), 0);
        await this.setStateAsync(`${dev.key}.stats.runs`, runs.length, true);
        await this.setStateAsync(`${dev.key}.stats.energyTotal`, round(energy, 3), true);
        await this.setStateAsync(`${dev.key}.stats.costTotal`, round(cost, 2), true);
        await this.setStateAsync(`${dev.key}.stats.avgDuration`, round(median(ok.map(r => r.min)), 0), true);
        await this.setStateAsync(`${dev.key}.stats.avgEnergy`, round(median(ok.map(r => r.kwh)), 3), true);
        await this.setStateAsync(`${dev.key}.stats.lastRun`, runs.length ? JSON.stringify(runs[runs.length - 1]) : '', true);
        await this.setStateAsync(`${dev.key}.stats.historyJson`, JSON.stringify(runs), true);
        await this.setStateAsync(`${dev.key}.stats.historyHtml`, this.historyHtml(runs, dev), true);
        await this.setStateAsync(`${dev.key}.stats.historyTable`, JSON.stringify(this.historyTable(runs)), true);
    }

    /**
     * HTML list for vis with its own style, filter buttons, search and sorting (lib/histhtml.js).
     *
     * @param {any[]} runs runs (oldest first)
     * @param {any} [dev] device (its key keeps several lists on one vis page apart)
     * @returns {string} html
     */
    historyHtml(runs, dev) {
        return H.buildHistoryHtml({
            runs,
            uid: dev ? dev.key : 'list',
            names: this.tableText,
            opts: this.histOpts,
            fmt: this.fmt,
            maxRuns: this.maxRuns,
            currency: this.currency,
        });
    }

    /**
     * Runs as readable rows for vis table widgets (newest first, column names from the "Texte" tab).
     *
     * @param {any[]} runs runs (oldest first)
     * @returns {Record<string, string>[]} rows
     */
    historyTable(runs) {
        const tt = this.tableText;
        const cur = this.currency ? ` ${this.currency}` : '';
        return [...runs]
            .reverse()
            .slice(0, this.maxRuns)
            .map(r => ({
                [tt.date]: this.fmt.date(r.start),
                [tt.start]: this.fmt.time(r.start),
                [tt.end]: r.end ? this.fmt.time(r.end) : '',
                [tt.duration]: this.fmt.durationShort(r.min * 60000),
                [tt.energy]: this.fmt.number(r.kwh, 2),
                [tt.cost]: `${this.fmt.number(r.cost, 2)}${cur}`,
                [tt.aborted]: r.aborted ? '✖' : '',
            }));
    }

    /**
     * Live values while running (runtime, remaining, progress, energy, cost).
     *
     * @param {any} dev device
     * @param {boolean} [force] also while paused (values are frozen then)
     */
    async updateLive(dev, force = false) {
        const det = dev.detector;
        if (!det.running && !(force && det.paused)) {
            return;
        }
        const elapsed = det.elapsed();
        const { remaining, total: typical } = this.remainingFor(dev, elapsed);
        let wh = det.currentEnergyWh();
        const counterNow = dev.cfg.energyId ? await this.readEnergyCounter(dev) : null;
        if (counterNow !== null && dev.energyCounterStart !== null && counterNow >= dev.energyCounterStart) {
            wh = counterNow - dev.energyCounterStart;
        }
        const k = dev.key;
        await this.setStateChangedAsync(`${k}.runtime`, Math.round(elapsed / 60000), true);
        await this.setStateChangedAsync(`${k}.runtimeText`, this.fmt.durationShort(elapsed), true);
        await this.setStateChangedAsync(`${k}.remaining`, Math.round(remaining / 60000), true);
        await this.setStateChangedAsync(`${k}.remainingText`, typical ? this.fmt.durationShort(remaining) : '', true);
        await this.setStateChangedAsync(`${k}.progress`, typical ? Math.min(99, Math.round((elapsed / typical) * 100)) : 0, true);
        await this.setStateChangedAsync(`${k}.estimatedEnd`, typical ? this.fmt.time(Date.now() + remaining) : '', true);
        await this.setStateChangedAsync(`${k}.energyRun`, round(wh / 1000, 3), true);
        await this.setStateChangedAsync(`${k}.costRun`, round((wh / 1000) * this.price, 2), true);

        // "almost done" notification
        const soonMin = Number(this.config.soonMinutes) || 0;
        if (det.running && soonMin > 0 && typical > 0 && !dev.soonSent && remaining > 0 && remaining <= soonMin * 60000 && (dev.cfg.speakSoon || dev.cfg.msgSoon)) {
            dev.soonSent = true;
            await this.send(dev, 'soon', this.vars(dev, { startTs: det.startTs }));
        }
    }

    async updateSummary() {
        const parts = [];
        const finished = [];
        const aborted = [];
        const paused = [];
        let any = false;
        for (const dev of this.devices.values()) {
            const s = dev.detector.status;
            if (s === 'running') {
                any = true;
                const rem = this.remainingFor(dev, dev.detector.elapsed()).remaining;
                const vars = { name: dev.cfg.name, remaining: rem ? this.fmt.durationShort(rem) : '' };
                parts.push(T.render(rem ? this.summaryText.runningRemaining : this.summaryText.running, vars));
            } else if (s === 'paused') {
                paused.push(dev.cfg.name);
                parts.push(T.render(this.summaryText.paused, { name: dev.cfg.name }));
            } else if (s === 'interrupted') {
                paused.push(dev.cfg.name);
                parts.push(T.render(this.summaryText.interrupted, { name: dev.cfg.name }));
            } else if (s === 'aborted') {
                aborted.push(dev.cfg.name);
            } else if (s === 'finished') {
                finished.push(dev.cfg.name);
                parts.push(T.render(this.summaryText.finished, { name: dev.cfg.name }));
            }
        }
        await this.setStateChangedAsync('summary.anyRunning', any, true);
        await this.setStateChangedAsync('summary.anyFinished', finished.length > 0, true);
        await this.setStateChangedAsync('summary.finishedNames', finished.join(', '), true);
        await this.setStateChangedAsync('summary.anyAborted', aborted.length > 0, true);
        await this.setStateChangedAsync('summary.abortedNames', aborted.join(', '), true);
        await this.setStateChangedAsync('summary.anyPaused', paused.length > 0, true);
        await this.setStateChangedAsync('summary.pausedNames', paused.join(', '), true);
        await this.setStateChangedAsync('summary.text', parts.join(', ') || this.summaryText.allOff, true);
    }

    async tick() {
        this.tickCount++;
        const save = this.tickCount % ADVICE_SAVE_TICKS === 0;
        for (const dev of this.devices.values()) {
            if (dev.detector.running) {
                await this.updateLive(dev);
                await this.persist(dev);
                await this.pingPlug(dev);
            }
            this.sampleLevels(dev);
            await this.savePower(dev);
            if (dev.learnRec && Date.now() - dev.learnRec.startTs > L.MAX_LEARN_MS) {
                await this.stopLearn(dev, t('nach 12 h automatisch', 'automatically after 12 h'));
            }
            if (save) {
                await this.updateSuggestions(dev, true);
                if (dev.learnRec) {
                    await this.saveLearn(dev);
                }
            }
        }
        await this.updateSummary();
    }

    // ============================================================ suggestions

    /**
     * Once per tick: remember the power level while idle and while finished
     * (time-weighted, because the plug only reports changes).
     *
     * @param {any} dev device
     */
    sampleLevels(dev) {
        const det = dev.detector;
        const p = Number(det.power);
        if (!Number.isFinite(p) || det.lastTs === null) {
            return;
        }
        if (det.phase === 'idle') {
            A.push(dev.adv.idle, p, A.LIMITS.idleSamples);
        } else if (det.phase === 'finished' && p < dev.cfg.startPower) {
            A.push(dev.adv.finished, p, A.LIMITS.finishedSamples);
        }
    }

    /**
     * Recompute the suggestions and write the states.
     *
     * @param {any} dev device
     * @param {boolean} [saveData] also store the collected data
     */
    async updateSuggestions(dev, saveData = false) {
        // long-term suggestions (switchable in tab Allgemein; data is collected anyway)
        const raw = this.config.autoSuggestions === false ? {} : A.advise(dev.cfg, dev.adv);
        // sensible ranges for the fields without a suggestion (✅ / ℹ️ / ⏳ under the field)
        dev.ranges = this.config.autoSuggestions === false ? {} : A.ranges(dev.cfg, dev.adv);
        // discarded values stay hidden until a different value is suggested
        const dismissedBefore = JSON.stringify(dev.dismissed);
        for (const k of Object.keys(dev.dismissed)) {
            if (!raw[k] || raw[k].value !== dev.dismissed[k]) {
                delete dev.dismissed[k];
            }
        }
        /** @type {Record<string, any>} */
        const sug = {};
        for (const [k, v] of Object.entries(raw)) {
            if (dev.dismissed[k] !== v.value) {
                sug[k] = { ...v, source: 'auto' };
            }
        }
        // learning run has priority while its result exists
        dev.learnMatches = {};
        if (dev.learnResult) {
            for (const [k, v] of Object.entries(L.advise(dev.learnResult, dev.cfg))) {
                if (v.match) {
                    delete sug[k];
                    dev.learnMatches[k] = v.reason;
                } else {
                    sug[k] = { value: v.value, current: v.current, reason: v.reason, source: 'learn' };
                }
            }
        }
        if (JSON.stringify(dev.dismissed) !== dismissedBefore) {
            await this.saveLearn(dev);
        }
        const before = JSON.stringify(dev.suggestions);
        dev.suggestions = sug;
        const k = dev.key;
        await this.setStateChangedAsync(`${k}.suggestions.text`, A.describe(sug), true);
        await this.setStateChangedAsync(`${k}.suggestions.count`, Object.keys(sug).length, true);
        await this.setStateChangedAsync(`${k}.suggestions.json`, JSON.stringify(sug), true);
        for (const key of A.KEYS) {
            await this.setStateChangedAsync(`${k}.suggestions.${key}`, sug[key] ? sug[key].value : null, true);
        }
        if (saveData) {
            await this.setStateAsync(`${k}.suggestions.data`, JSON.stringify(dev.adv), true);
        }
        if (JSON.stringify(sug) !== before && Object.keys(sug).length) {
            this.log.info(`${t(`[${dev.cfg.name}] Neue Schwellwert-Vorschläge (nicht übernommen):`, `[${dev.cfg.name}] New threshold suggestions (not applied):`)}\n${A.describe(sug)}`);
        }
    }

    // ========================================================== learning run

    async saveLearn(dev) {
        await this.setStateAsync(`${dev.key}.suggestions.learn`, dev.learnResult ? JSON.stringify(dev.learnResult) : '', true);
        await this.setStateAsync(`${dev.key}.suggestions.learnState`, JSON.stringify({ rec: dev.learnRec, dismissed: dev.dismissed }), true);
    }

    async startLearn(dev) {
        const det = dev.detector;
        if (dev.cfg.source === 'state') {
            await this.setStateAsync(`${dev.key}.control.learn`, false, true);
            return t(
                `${dev.cfg.name} wird über einen Status-Datenpunkt erkannt - ein Lernlauf braucht eine Messsteckdose.`,
                `${dev.cfg.name} is detected via a status datapoint - a learning run needs a smart plug.`,
            );
        }
        dev.learnRec = L.startRecording(Date.now(), Number(det.power));
        dev.learnResult = null; // a new learning run replaces the old result
        await this.setStateAsync(`${dev.key}.control.learn`, true, true);
        await this.updateSuggestions(dev);
        await this.saveLearn(dev);
        this.log.info(t(`[${dev.cfg.name}] Lernlauf gestartet`, `[${dev.cfg.name}] Learning run started`));
        return t(
            `Lernlauf für ${dev.cfg.name} gestartet. Jetzt Gerät einschalten und Programm starten. Er stoppt selbst, sobald das Gerät nach dem Programm ausgeschaltet bzw. quittiert wird (spätestens nach 12 h), oder mit erneutem Klick.`,
            `Learning run for ${dev.cfg.name} started. Now switch the appliance on and start a program. The run stops by itself when you switch the appliance off or acknowledge after the program (after 12 h at the latest), or when you click again.`,
        );
    }

    /**
     * @param {any} dev device
     * @param {string} why reason for the log
     * @returns {Promise<string>} result text
     */
    async stopLearn(dev, why) {
        const rec = dev.learnRec;
        dev.learnRec = null;
        await this.setStateAsync(`${dev.key}.control.learn`, false, true);
        if (!rec) {
            return t('Es läuft kein Lernlauf.', 'No learning run active.');
        }
        const m = L.evaluate(rec, Date.now());
        let text;
        if (m.error) {
            dev.learnResult = null;
            text = t(`Lernlauf ${dev.cfg.name} beendet (${why}): ${m.error}`, `Learning run ${dev.cfg.name} finished (${why}): ${m.error}`);
        } else {
            dev.learnResult = { ...m, runsSince: 0 };
            const la = L.advise(dev.learnResult, dev.cfg);
            const sugN = Object.values(la).filter(v => !v.match).length;
            const okN = Object.values(la).filter(v => v.match).length;
            text = t(
                `Lernlauf ${dev.cfg.name} beendet (${why}): Programm ${L.fmtDur(m.durationS * 1000)}, höchste Leistung ${m.maxW} W. ` +
                    `${sugN} Vorschläge, ${okN} Werte passen schon. Seite neu laden: die 💡-Vorschläge stehen unter den Feldern, dann "Vorschläge übernehmen" und speichern.`,
                `Learning run ${dev.cfg.name} finished (${why}): program ${L.fmtDur(m.durationS * 1000)}, highest power ${m.maxW} W. ` +
                    `${sugN} suggestions, ${okN} values already fit. Reload the page: the 💡 suggestions appear below the fields, then click "Apply suggestions" and save.`,
            );
        }
        await this.updateSuggestions(dev);
        await this.saveLearn(dev);
        this.log.info(text);
        return text;
    }

    /** @returns {string} status line under the learning button */
    learnStatus(dev) {
        if (dev.learnRec) {
            return t(
                `⏺ Lernlauf läuft seit ${this.fmt.time(dev.learnRec.startTs)} – zum Beenden erneut klicken`,
                `⏺ Learning run active since ${this.fmt.time(dev.learnRec.startTs)} – click again to stop`,
            );
        }
        const r = dev.learnResult;
        if (r) {
            const n = Object.keys(dev.suggestions).filter(k => dev.suggestions[k].source === 'learn').length;
            const ok = Object.keys(dev.learnMatches).length;
            return t(
                `Letzter Lernlauf ${this.fmt.date(r.endTs)} ${this.fmt.time(r.endTs)}: Programm ${L.fmtDur(r.durationS * 1000)}, ${n} Vorschläge, ${ok} Werte passen`,
                `Last learning run ${this.fmt.date(r.endTs)} ${this.fmt.time(r.endTs)}: program ${L.fmtDur(r.durationS * 1000)}, ${n} suggestions, ${ok} values fit`,
            );
        }
        return t('Kein Lernlauf-Ergebnis', 'No learning run result');
    }

    async discardSuggestions(dev) {
        dev.learnResult = null;
        const raw = this.config.autoSuggestions === false ? {} : A.advise(dev.cfg, dev.adv);
        // sensible ranges for the fields without a suggestion (✅ / ℹ️ / ⏳ under the field)
        dev.ranges = this.config.autoSuggestions === false ? {} : A.ranges(dev.cfg, dev.adv);
        for (const [k, v] of Object.entries(raw)) {
            dev.dismissed[k] = v.value;
        }
        await this.updateSuggestions(dev);
        await this.saveLearn(dev);
        this.log.info(t(`[${dev.cfg.name}] Vorschläge verworfen`, `[${dev.cfg.name}] Suggestions discarded`));
        return t(
            `Vorschläge für ${dev.cfg.name} verworfen. Neue erscheinen erst, wenn sich ein anderer Wert ergibt.`,
            `Suggestions for ${dev.cfg.name} discarded. New ones appear only when a different value results.`,
        );
    }

    /**
     * Datapoints of the plug that fit the optional fields (same device as the power datapoint).
     *
     * @param {string} powerId power datapoint
     * @returns {Promise<Record<string, {id: string, more: string[]} | null>>} per field
     */
    async guessDatapoints(powerId) {
        const prefix = D.devicePrefix(powerId);
        if (!prefix) {
            return {};
        }
        const objects = await this.getForeignObjectsAsync(`${prefix}.*`, 'state').catch(() => ({}));
        return D.guess(powerId, objects || {});
    }

    /**
     * Liveness query during a run: the plug has been silent for a while (no power / counter value). Writing the query
     * value makes the hub (e.g. Homematic CCU) send to the plug; without an answer it sets UNREACH within ~40 s, so a
     * power outage is noticed instead of a false "finished". Repeats every PING_SILENCE_MS while the silence lasts.
     *
     * @param {any} dev device
     */
    async pingPlug(dev) {
        const det = dev.detector;
        if (!dev.cfg.pingId || !det.reachable || det.lastMsgTs === null || det.lastMsgTs === undefined) {
            return;
        }
        const now = Date.now();
        const since = Math.max(det.lastMsgTs, dev.lastPingTs || 0);
        if (now - since < PING_SILENCE_MS) {
            return;
        }
        dev.lastPingTs = now;
        try {
            await this.setForeignStateAsync(dev.cfg.pingId, dev.cfg.pingValue, false);
            this.log.debug(`[${dev.cfg.name}] Plug silent for ${this.fmt.durationShort(now - det.lastMsgTs)} - liveness query to ${dev.cfg.pingId}`);
        } catch (e) {
            this.log.warn(t(`[${dev.cfg.name}] Lebenszeichen-Abfrage ${dev.cfg.pingId}: ${e.message}`, `[${dev.cfg.name}] Liveness query ${dev.cfg.pingId}: ${e.message}`));
        }
    }

    /**
     * Is the device switched off long enough to cut the plug? Only status "off" (below standby power),
     * plug not already off, no learning run.
     *
     * @param {any} dev device
     * @returns {boolean} true if switching off is allowed now
     */
    canSwitchOff(dev) {
        const det = dev.detector;
        return det.status === 'off' && !det.running && !det.paused && det.power !== null && det.relayOn !== false && !dev.learnRec;
    }

    /**
     * Power saving (optional): after offAfterMin minutes in status "off" the plug is switched off once.
     * Switching on again is up to the user (script, button, app). Never during a run, pause, standby or
     * finished; a relay off while idle is no pause for the detector.
     *
     * @param {any} dev device
     */
    async savePower(dev) {
        const cfg = dev.cfg;
        if (!cfg.offId || !(cfg.offAfterMin > 0)) {
            return;
        }
        if (!this.canSwitchOff(dev)) {
            dev.offSince = null;
            dev.offDone = false;
            return;
        }
        const now = Date.now();
        if (dev.offDone) {
            return; // already switched off in this "off" phase (relay state unknown)
        }
        if (!dev.offSince) {
            dev.offSince = now;
            return;
        }
        if (now - dev.offSince < cfg.offAfterMin * 60_000) {
            return;
        }
        // check again right before switching: fresh power value, still "off"
        const cur = await this.getForeignStateAsync(cfg.inputId).catch(() => null);
        const w = cur ? Number(cur.val) : NaN;
        if (!Number.isFinite(w) || w >= cfg.standbyPower || !this.canSwitchOff(dev)) {
            this.log.debug(`[${cfg.name}] Power saving: power or state changed - not switched off`);
            dev.offSince = null;
            return;
        }
        dev.offDone = true;
        dev.offSince = null;
        try {
            await this.setForeignStateAsync(cfg.offId, cfg.offValue, false);
        } catch (e) {
            this.log.warn(t(`[${cfg.name}] Strom sparen ${cfg.offId}: ${e.message}`, `[${cfg.name}] Power saving ${cfg.offId}: ${e.message}`));
            return;
        }
        this.log.info(t(`[${cfg.name}] Steckdose ausgeschaltet (seit ${cfg.offAfterMin} min aus, Strom sparen)`, `[${cfg.name}] Plug switched off (off for ${cfg.offAfterMin} min, power saving)`));
        await this.send(dev, 'plugOff', this.vars(dev, {}));
    }

    /**
     * Hint under an optional datapoint field.
     *
     * @param {{field?: string, powerId?: string, value?: string}} msg from the admin
     * @returns {Promise<string>} hint
     */
    async datapointHint(msg) {
        const field = D.FIELDS.includes(String(msg.field)) ? String(msg.field) : 'reachId';
        const explain = D.explain(field);
        const powerId = D.clean(msg.powerId);
        if (D.clean(msg.value) || !powerId) {
            return explain;
        }
        const g = (await this.guessDatapoints(powerId))[field];
        if (!g) {
            return field === 'reachId' ? `${explain}; ${t('z. B.', 'e.g.')} UNREACH (Homematic), online (Shelly), alive (Tasmota)` : explain;
        }
        const more = g.more.map(id => id.split('.').slice(-2).join('.')).join(', ');
        return `💡 ${t('gefunden', 'found')}: ${g.id}${g.more.length ? ` (${t('weitere', 'more')}: ${more})` : ''}`;
    }

    /**
     * Found datapoints for the empty optional fields of a device row.
     *
     * @param {Record<string, any>} msg powerId + current values from the admin
     * @param {string[]} fields fields to fill
     * @returns {Promise<Record<string, string>>} field -> datapoint
     */
    async datapointValues(msg, fields) {
        const powerId = D.clean(msg.powerId);
        const native = {};
        if (!powerId) {
            return native;
        }
        const g = await this.guessDatapoints(powerId);
        for (const f of fields) {
            if (g[f] && !D.clean(msg[f])) {
                native[f] = g[f].id;
            }
        }
        return native;
    }

    /**
     * Admin buttons: save the settings as they are on the page plus the new values of one device row.
     * The admin page cannot take values from a button inside the device list (json-config waits forever),
     * so the adapter saves itself and the page reloads; the adapter restarts like after "Speichern".
     * The button sends the whole page (`all` = native as edited, `index` = row), so unsaved changes are kept.
     *
     * @param {Record<string, any>} msg from the admin: name, index, all
     * @param {(row: Record<string, any>) => Promise<Record<string, any>> | Record<string, any>} change returns the new values (throws if none)
     * @returns {Promise<Record<string, any>>} written values
     */
    async saveRowValues(msg, change) {
        const n = D.clean(msg.name);
        const id = `system.adapter.${this.namespace}`;
        const obj = await this.getForeignObjectAsync(id);
        if (!obj) {
            throw new Error(t('Instanz nicht gefunden', 'Instance not found'));
        }
        const page = msg.all && typeof msg.all === 'object' && Array.isArray(msg.all.devices) ? msg.all : null;
        const native = page ? { ...obj.native, ...JSON.parse(JSON.stringify(page)) } : obj.native;
        const rows = Array.isArray(native.devices) ? native.devices : [];
        const i = Number(msg.index);
        let row = Number.isInteger(i) && rows[i] && D.clean(rows[i].name) === n ? rows[i] : undefined;
        row = row || (n ? rows.find(r => r && D.clean(r.name) === n) : undefined);
        if (!row) {
            throw new Error(
                n
                    ? t(`Gerät "${n}" nicht gefunden – bitte speichern und neu laden.`, `Appliance "${n}" not found – please save and reload.`)
                    : t('Zuerst einen Namen für das Gerät eintragen.', 'Enter a name for the appliance first.'),
            );
        }
        const values = (await change(row)) || {};
        Object.assign(row, values);
        obj.native = native;
        await this.setForeignObjectAsync(id, obj);
        this.log.info(
            t(`[${n}] aus dem Admin übernommen und gespeichert: `, `[${n}] applied from the admin and saved: `) +
                Object.entries(values)
                    .map(([k, v]) => `${k}=${v}`)
                    .join(', '),
        );
        return values;
    }

    /**
     * Device by its configured name (admin rows) or object key.
     *
     * @param {any} name name or key
     * @returns {any} device or undefined
     */
    findDevice(name) {
        const n = String(name ?? '').trim();
        if (!n) {
            return undefined;
        }
        return this.devices.get(n) || [...this.devices.values()].find(d => d.cfg.name === n) || this.devices.get(this.keyFor(n));
    }

    /**
     * Messages from the admin page.
     *  getSuggestion   {name, key} -> hint text for one field ('' = none)
     *  getSuggestions  {name}      -> all hints of one device as text
     *  applySuggestions {name, index, all} -> saves the page with the suggested thresholds, {reloadBrowser: true}
     *  insertDatapoint {name, index, field, all} / applyDatapoints {name, index, all} -> saves the page with found datapoints in empty fields
     *
     * @param {ioBroker.Message} obj message
     */
    onMessage(obj) {
        if (!obj || typeof obj !== 'object' || !obj.command) {
            return;
        }
        const reply = res => obj.callback && this.sendTo(obj.from, obj.command, res, obj.callback);
        const msg = obj.message && typeof obj.message === 'object' ? obj.message : {};
        const dev = this.findDevice(msg.name);
        this.log.debug(`onMessage ${obj.command} ${JSON.stringify(msg)}`);
        try {
            switch (obj.command) {
                case 'getReachHint': // 0.9.x
                case 'getDatapointHint':
                    this.datapointHint(obj.command === 'getReachHint' ? { field: 'reachId', powerId: msg.powerId, value: msg.reachId } : msg)
                        .then(reply)
                        .catch(() => reply(''));
                    break;
                case 'insertDatapoint':
                case 'applyDatapoints': {
                    const one = obj.command === 'insertDatapoint';
                    const fields = one ? [String(msg.field)].filter(f => D.FIELDS.includes(f)) : D.APPLY_ALL;
                    this.saveRowValues(msg, async row => {
                        if (!D.clean(row.powerId)) {
                            throw new Error(t('Zuerst „Leistung (W)“ eintragen.', 'Enter “Power (W)” first.'));
                        }
                        const native = await this.datapointValues(row, fields);
                        if (!Object.keys(native).length) {
                            throw new Error(
                                one
                                    ? t(
                                          'Kein passender Datenpunkt bei diesem Gerät gefunden (oder das Feld ist schon gefüllt).',
                                          'No matching datapoint found for this appliance (or the field is already filled).',
                                      )
                                    : t('Nichts zu übernehmen – die leeren Felder haben keinen passenden Datenpunkt.', 'Nothing to apply – the empty fields have no matching datapoint.'),
                            );
                        }
                        return native;
                    })
                        .then(() => reply({ reloadBrowser: true }))
                        .catch(e => reply({ error: e.message }));
                    break;
                }
                case 'getDeviceNames': {
                    // options for "Nur für Geräte": "Alle", then the devices on the page (also unsaved), otherwise the saved ones
                    const fromPage = Array.isArray(msg.names) ? msg.names : (Array.isArray(this.config.devices) ? this.config.devices : []).map(r => r && r.name);
                    const names = [...new Set(fromPage.map(x => String(x ?? '').trim()).filter(Boolean))];
                    reply([{ label: t('Alle', 'All'), value: R.ALL }, ...names.map(n => ({ label: n, value: n }))]);
                    break;
                }
                case 'getSuggestion': {
                    // value in the field (also unsaved); empty = default of the device type
                    const raw = msg.value === undefined || msg.value === null ? '' : String(msg.value).trim().replace(',', '.');
                    const value = raw === '' || !Number.isFinite(Number(raw)) ? undefined : Number(raw);
                    reply(A.fieldInfo(msg.type, msg.key, dev ? dev.suggestions : null, dev ? dev.learnMatches : null, dev ? dev.ranges : null, value));
                    break;
                }
                case 'getLearnStatus':
                    reply(dev ? this.learnStatus(dev) : t('Gerät erst speichern', 'Save the appliance first'));
                    break;
                case 'toggleLearn':
                    if (!dev) {
                        reply({ error: t(`Gerät "${msg.name ?? ''}" nicht gefunden – erst speichern.`, `Appliance "${msg.name ?? ''}" not found – save first.`) });
                        break;
                    }
                    (dev.learnRec ? this.stopLearn(dev, t('von Hand', 'manually')) : this.startLearn(dev)).then(text => reply({ result: text })).catch(e => reply({ error: e.message }));
                    break;
                case 'discardSuggestions':
                    if (!dev) {
                        reply({ error: t(`Gerät "${msg.name ?? ''}" nicht gefunden – erst speichern.`, `Appliance "${msg.name ?? ''}" not found – save first.`) });
                        break;
                    }
                    this.discardSuggestions(dev)
                        .then(text => reply({ result: text }))
                        .catch(e => reply({ error: e.message }));
                    break;
                case 'getSuggestions':
                    if (!dev) {
                        reply(t('Gerät noch nicht gespeichert oder deaktiviert.', 'Appliance not saved yet or disabled.'));
                    } else {
                        reply(
                            Object.keys(dev.suggestions).length
                                ? `💡 ${A.describe(dev.suggestions).split('\n').join('\n💡 ')}`
                                : t('✅ Keine Vorschläge – die Werte passen (oder es sind noch zu wenig Daten vorhanden).', '✅ No suggestions – the values fit (or there is not enough data yet).'),
                        );
                    }
                    break;
                case 'applySuggestions': {
                    if (!dev || !Object.keys(dev.suggestions).length) {
                        reply({
                            error: dev
                                ? t(
                                      `Keine Vorschläge für ${dev.cfg.name} – die Werte passen (oder es sind noch zu wenig Daten vorhanden).`,
                                      `No suggestions for ${dev.cfg.name} – the values fit (or there is not enough data yet).`,
                                  )
                                : t(`Gerät "${D.clean(msg.name)}" nicht gefunden – zuerst speichern.`, `Appliance "${D.clean(msg.name)}" not found – save first.`),
                        });
                        break;
                    }
                    const native = {};
                    for (const key of A.KEYS) {
                        if (dev.suggestions[key]) {
                            native[key] = dev.suggestions[key].value;
                        }
                    }
                    this.saveRowValues(msg, () => native)
                        .then(() => reply({ reloadBrowser: true }))
                        .catch(e => reply({ error: e.message }));
                    break;
                }
                default:
                    reply({ error: `unknown command ${obj.command}` });
            }
        } catch (e) {
            this.log.warn(`onMessage ${obj.command}: ${e.message}`);
            reply({ error: e.message });
        }
    }
}

if (require.main !== module) {
    /** @param {Partial<utils.AdapterOptions>} [options] */
    module.exports = options => new ApplianceMonitor(options);
} else {
    new ApplianceMonitor();
}
