'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');
const { FakeClock } = require('./helpers');

// route @iobroker/adapter-core to the in-memory mock
const mockPath = path.join(__dirname, 'mock-adapter-core.js');
const origResolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
    if (request === '@iobroker/adapter-core') {
        return mockPath;
    }
    return origResolve.call(this, request, ...rest);
};
const mock = require('./mock-adapter-core');

const MIN = 60_000;
const P = 'hm-rpc.1.WM.6.POWER';
const E = 'hm-rpc.1.WM.6.ENERGY_COUNTER';
const NS = 'appliance-monitor.0';
const flush = async () => {
    for (let i = 0; i < 20; i++) {
        await new Promise(r => setImmediate(r));
    }
};

/** advance the fake clock timer by timer and let async handlers run in between (like the real event loop) */
async function go(clock, to) {
    for (;;) {
        let next = null;
        for (const tm of clock.timers.values()) {
            if (tm.at <= to && (!next || tm.at < next.at)) {
                next = tm;
            }
        }
        if (!next) {
            break;
        }
        clock.advanceTo(next.at);
        await flush();
    }
    clock.advanceTo(to);
    await flush();
}

function baseConfig(extra = {}) {
    return {
        devices: [
            {
                enabled: true,
                name: 'Waschmaschine',
                type: 'washer',
                powerId: P,
                energyId: E,
                counterCheck: false, // own test below; the simulated plug sends nothing after the end
                startPower: '',
                emptiedOnPowerOff: true,
                abortDetection: true,
                speakStart: true,
                speakEnd: true,
                speakReminder: false,
                speakAbort: true,
                msgStart: false,
                msgEnd: true,
                msgReminder: true,
                msgAbort: true,
                startText: '',
                endText: '',
            },
        ],
        pricePerKwh: 0.252,
        currency: 'CHF',
        reminderInterval: 15,
        reminderCount: 2,
        soonMinutes: 0,
        alexaDevices: [
            { enabled: true, name: 'Esszimmer', id: 'alexa2.0.Echo-Devices.G1.Commands.speak', volume: 40, from: '00:00', to: '23:59' },
            { enabled: false, name: 'Wohnzimmer', id: 'alexa2.0.Echo-Devices.G2', volume: 40 },
            { enabled: true, name: 'Treppenhaus', id: 'alexa2.0.Echo-Devices.G3', volume: 60, from: '', to: '' },
        ],
        quietEnabled: false,
        whatsappEnabled: true,
        whatsappInstance: 'whatsapp-cmb.0',
        whatsappPhone: '',
        telegramEnabled: false,
        ...extra,
    };
}

async function start(config, clock, preload) {
    mock._ctx.clock = clock;
    mock._ctx.config = config;
    delete require.cache[require.resolve('../main.js')];
    const factory = require('../main.js');
    const a = factory({});
    a._putForeign(P, { common: { unit: 'W' } }, 1.1);
    a._putForeign(E, { common: { unit: 'Wh' } }, 100000);
    a._putForeign('system.adapter.whatsapp-cmb.0', { common: { enabled: true } });
    a._putForeign('system.config', { common: { language: 'de' } });
    if (preload) {
        preload(a);
    }
    await a.onReady();
    // settings written by the migration: js-controller restarts the adapter with the new settings (same database)
    let cur = a;
    for (let i = 0; cur.restartPending && i < 3; i++) {
        const native = cur.objects.get(`system.adapter.${NS}`).native;
        mock._ctx.config = JSON.parse(JSON.stringify(native));
        delete require.cache[require.resolve('../main.js')];
        const next = require('../main.js')({});
        next.objects = cur.objects;
        next.states = cur.states;
        next.foreignObjectWrites = cur.foreignObjectWrites;
        next.logs = [...cur.logs];
        await next.onReady();
        cur = next;
    }
    return cur;
}

/** Simulates the plug: power + energy counter (Wh) */
function plug(a, clock) {
    let counter = 100000;
    let lastW = 1.1;
    let lastT = clock.t;
    return async (atMs, watts) => {
        await go(clock, atMs);
        await go(clock, atMs);
        counter += (lastW * (clock.t - lastT)) / 3.6e6;
        lastW = watts;
        lastT = clock.t;
        a._putForeign(E, null, Math.round(counter * 10) / 10);
        a._putForeign(P, null, watts);
        await a.onStateChange(P, { val: watts, ts: clock.t, ack: true });
        await flush();
    };
}

async function washCycle(a, clock, feed, t0, lenMin = 80) {
    await feed(t0 + 1 * MIN, 2000);
    await feed(t0 + 20 * MIN, 150);
    await feed(t0 + 30 * MIN, 2.5);
    await feed(t0 + 35 * MIN, 200);
    await feed(t0 + (lenMin - 10) * MIN, 500);
    await feed(t0 + lenMin * MIN, 1.2);
    await go(clock, clock.t + 8 * MIN);
    await flush();
}

test('full adapter: start/end detection, energy from counter, alexa + whatsapp output, states', async t => {
    const clock = new FakeClock();
    const realNow = Date.now;
    Date.now = () => clock.t;
    t.after(() => (Date.now = realNow));

    const a = await start(baseConfig(), clock);
    const st = id => a.states.get(`${NS}.${id}`)?.val;
    const feed = plug(a, clock);
    const t0 = clock.t;

    assert.equal(st('info.connection'), true);
    assert.equal(st('waschmaschine.status'), 'standby');
    assert.ok(a.objects.has(`${NS}.waschmaschine.control.confirm`));
    // object rules of the ioBroker object structure check
    const LANGS = ['en', 'de', 'ru', 'pt', 'nl', 'fr', 'it', 'es', 'pl', 'uk', 'zh-cn'];
    const ioPkg = require('../io-package.json');
    const own = [...a.objects].filter(([id]) => id.startsWith(`${NS}.`));
    for (const o of ioPkg.instanceObjects) {
        const created = a.objects.get(`${NS}.${o._id}`);
        // names of instanceObjects are set on start (js-controller keeps old names on an update)
        if (created) {
            assert.deepEqual(created.common.name, o.common.name, o._id);
        } else {
            own.push([`${NS}.${o._id}`, o]);
        }
    }
    for (const [id, o] of own) {
        const c = o.common || {};
        if (c.name && typeof c.name === 'object') {
            for (const l of LANGS) {
                assert.ok(typeof c.name[l] === 'string' && c.name[l] && !/\{\d\}/.test(c.name[l]), `${id}: name.${l}`);
            }
        }
        if (o.type !== 'state') {
            continue;
        }
        // every state needs a valid role, never the bare "state"
        assert.notEqual(c.role, 'state', id);
        // E1006: the default must match the type
        if ('def' in c) {
            assert.equal(typeof c.def, c.type === 'json' ? 'string' : c.type, `${id}: def`);
        }
        // E1011: "level" roles are for writable states
        if (/^level/.test(c.role)) {
            assert.equal(c.write, true, `${id}: role ${c.role} needs write`);
        }
        // role / attribute rules of the ioBroker adapter checklist
        if (/^(value|indicator|sensor)/.test(c.role)) {
            assert.equal(c.write, false, `${id}: role ${c.role} must be read-only`);
        }
        if (/^value/.test(c.role)) {
            assert.equal(c.type, 'number', `${id}: role ${c.role} needs type number`);
        }
        if (/^(indicator|switch)/.test(c.role)) {
            assert.equal(c.type, 'boolean', `${id}: role ${c.role} needs type boolean`);
            assert.equal(c.read, true, `${id}: role ${c.role} needs read`);
        }
        if (/^switch/.test(c.role)) {
            assert.equal(c.write, true, `${id}: role ${c.role} needs write`);
        }
        if (c.role === 'button') {
            assert.ok(c.write === true && c.read === false, `${id}: button must be write-only`);
        }
    }
    // no object below a state, IDs unique without regard to case
    const types = new Map(own.map(([id, o]) => [id, o.type]));
    const lower = new Set();
    for (const [id] of own) {
        assert.notEqual(types.get(id.slice(0, id.lastIndexOf('.'))), 'state', `${id}: parent is a state`);
        assert.ok(!lower.has(id.toLowerCase()), `${id}: ID differs only in case`);
        lower.add(id.toLowerCase());
    }

    await washCycle(a, clock, feed, t0);
    // logs are English even with German system language
    assert.ok(a.logs.some(l => /Start detected/.test(l)));
    const german = a.logs.filter(l => !l.startsWith('debug:') && /[äöüÄÖÜß]/.test(l));
    assert.deepEqual(german, []);

    // speech: start + end on 2 active Echos, never the disabled one
    const speaks = a.foreignWrites.filter(w => w.id.startsWith('alexa2'));
    assert.deepEqual(
        speaks.map(w => w.id),
        ['alexa2.0.Echo-Devices.G1.Commands.speak', 'alexa2.0.Echo-Devices.G3.Commands.speak', 'alexa2.0.Echo-Devices.G1.Commands.speak', 'alexa2.0.Echo-Devices.G3.Commands.speak'],
    );
    assert.equal(speaks[0].val, '40;Waschmaschine wurde gestartet.');
    assert.equal(speaks[1].val, '60;Waschmaschine wurde gestartet.');
    assert.match(speaks[2].val, /^40;Waschmaschine ist fertig\. Laufzeit 1 Stunde 19 Minuten, Verbrauch 0,\d\d Kilowattstunden, Kosten \d+ Rappen\.$/);

    // whatsapp: only the end (msgStart=false)
    assert.equal(a.sent.length, 1);
    assert.equal(a.sent[0].instance, 'whatsapp-cmb.0');
    assert.equal(a.sent[0].command, 'send');
    assert.match(a.sent[0].message.text, /ist fertig/);
    assert.equal(a.sent[0].message.phone, undefined);

    assert.equal(st('waschmaschine.status'), 'finished');
    assert.equal(st('waschmaschine.finished'), true);
    assert.equal(st('waschmaschine.stats.runs'), 1);
    const last = JSON.parse(st('waschmaschine.stats.lastRun'));
    assert.equal(last.min, 79);
    // energy from counter: 19 min @2000 + 10 min @150 + 5 min @2.5 + 35 min @200 + 10 min @500 ~= 0.876 kWh (+ integration of start segment)
    assert.ok(last.kwh > 0.8 && last.kwh < 0.95, `kwh ${last.kwh}`);
    assert.equal(st('waschmaschine.costRun'), Math.round(last.kwh * 0.252 * 100) / 100);
    assert.match(st('waschmaschine.stats.historyHtml'), /<table class='apm-tbl'>/);

    // reminder after 15 min via WhatsApp (msgReminder), max 2
    await go(clock, clock.t + 15 * MIN);
    await flush();
    await go(clock, clock.t + 15 * MIN);
    await flush();
    await go(clock, clock.t + 15 * MIN);
    await flush();
    const reminders = a.sent.filter(s => /Erinnerung/.test(s.message.text));
    assert.equal(reminders.length, 2);
    // 15 min after the confirmed end = ~23 min after the real (back-dated) end
    assert.match(reminders[0].message.text, /seit 2\d Minuten fertig/);

    // confirm via control state
    await a.onStateChange(`${NS}.waschmaschine.control.confirm`, { val: true, ack: false });
    await flush();
    assert.equal(st('waschmaschine.status'), 'standby');
});

test('Fully Kiosk speaks on the tablet (device or full path, time window); Awtrix shows the message as one line', async t => {
    const clock = useClock(t);
    const cfg = baseConfig({
        alexaDevices: [],
        fullyDevices: [
            { enabled: true, name: 'Flur', id: 'fullybrowser.0.Tablet-Flur', from: '00:00', to: '23:59' },
            { enabled: true, name: 'Küche', id: 'fullybrowser.0.Tablet-Kueche.Commands.textToSpeech', from: '', to: '' },
            { enabled: false, name: 'Aus', id: 'fullybrowser.0.Tablet-Aus' },
        ],
        awtrixEnabled: true,
        awtrixInstance: 'awtrix-ng.0',
        awtrixRepeat: 3,
        awtrixHold: true,
        awtrixIcon: '',
    });
    const a = await start(cfg, clock);
    const feed = plug(a, clock);
    await washCycle(a, clock, feed, clock.t);

    const tts = a.foreignWrites.filter(w => w.id.startsWith('fullybrowser'));
    assert.deepEqual(
        tts.map(w => w.id),
        [
            'fullybrowser.0.Tablet-Flur.Commands.textToSpeech',
            'fullybrowser.0.Tablet-Kueche.Commands.textToSpeech',
            'fullybrowser.0.Tablet-Flur.Commands.textToSpeech',
            'fullybrowser.0.Tablet-Kueche.Commands.textToSpeech',
        ],
    );
    assert.equal(tts[0].val, 'Waschmaschine wurde gestartet.');
    assert.equal(tts[0].ack, false);
    assert.match(tts[2].val, /^Waschmaschine ist fertig\./);

    // Awtrix: only the end (msgStart=false), one line without stars and emojis
    const aw = a.sent.filter(x => x.instance === 'awtrix-ng.0');
    assert.equal(aw.length, 1);
    assert.equal(aw[0].command, 'notification');
    assert.match(aw[0].message.text, /^Waschmaschine ist fertig\./);
    assert.doesNotMatch(aw[0].message.text, /[*\n✅]/u);
    assert.deepEqual([aw[0].message.repeat, aw[0].message.hold, aw[0].message.stack, aw[0].message.wakeup], [3, true, true, true]);
    assert.equal(aw[0].message.icon, undefined);
    assert.ok(a.objects.has(`${NS}.outputs.fully`) && a.objects.has(`${NS}.outputs.awtrix`));

    // switched off via outputs.*: nothing more on the tablet / display
    await a.onStateChange(`${NS}.outputs.fully`, { val: false, ack: false });
    await a.onStateChange(`${NS}.outputs.awtrix`, { val: false, ack: false });
    await flush();
    await go(clock, clock.t + 15 * MIN);
    await flush();
    assert.equal(a.sent.filter(x => x.instance === 'awtrix-ng.0').length, 1, 'awtrix off: no reminder on the display');
    a.onUnload(() => {});
});

test('learning: after 2 runs the remaining time / progress / "soon" message work, 3rd short off-run = abort', async t => {
    const clock = new FakeClock();
    const realNow = Date.now;
    Date.now = () => clock.t;
    t.after(() => (Date.now = realNow));

    const a = await start(baseConfig({ soonMinutes: 10 }), clock, ad => {
        ad.config.devices[0].msgSoon = true;
    });
    const st = id => a.states.get(`${NS}.${id}`)?.val;
    const feed = plug(a, clock);

    await washCycle(a, clock, feed, clock.t, 80);
    await a.onStateChange(`${NS}.waschmaschine.control.confirm`, { val: true, ack: false });
    await washCycle(a, clock, feed, clock.t + 5 * MIN, 80);
    await a.onStateChange(`${NS}.waschmaschine.control.confirm`, { val: true, ack: false });
    await flush();
    assert.equal(st('waschmaschine.stats.avgDuration'), 79);

    // third run, check live values after 30 min
    const t3 = clock.t + 5 * MIN;
    await feed(t3 + 1 * MIN, 2000);
    await go(clock, t3 + 31 * MIN);
    await a.tick();
    assert.equal(st('waschmaschine.runtime'), 30);
    assert.equal(st('waschmaschine.remaining'), 49);
    assert.equal(st('waschmaschine.progress'), 38);
    assert.equal(st('summary.anyRunning'), true);
    assert.match(st('summary.text'), /Waschmaschine läuft, noch ca\. 49 min/);

    // soon message at <= 10 min remaining
    await go(clock, t3 + 70 * MIN);
    await a.tick();
    await flush();
    assert.ok(
        a.sent.some(s => /in etwa .* fertig/.test(s.message.text)),
        'soon message',
    );

    // switched off after 32 min of a 79 min program -> abort (abortDetection on)
    const t4 = clock.t + 30 * MIN;
    await feed(t4, 1.2);
    await go(clock, clock.t + 8 * MIN);
    await flush();
    await a.onStateChange(`${NS}.waschmaschine.control.confirm`, { val: true, ack: false });
    const t5 = clock.t + 5 * MIN;
    await feed(t5 + 1 * MIN, 2000);
    await feed(t5 + 33 * MIN, 0);
    await go(clock, clock.t + 8 * MIN);
    await flush();
    assert.ok(
        a.sent.some(s => /abgebrochen/.test(s.message.text)),
        'abort message',
    );
    const hist = JSON.parse(st('waschmaschine.stats.historyJson'));
    const table = JSON.parse(st('waschmaschine.stats.historyTable'));
    assert.equal(table[0].Abbruch, '✖'); // newest first
    assert.equal(table[1].Abbruch, '');
    assert.match(table[0].Kosten, /^\d+,\d\d CHF$/);
    assert.deepEqual(Object.keys(table[0]), ['Datum', 'Start', 'Ende', 'Dauer', 'kWh', 'Kosten', 'Abbruch']);
    assert.equal(hist[hist.length - 1].aborted, true);
    // aborted run does not spoil the typical duration
    assert.equal(st('waschmaschine.stats.avgDuration'), 79);
});

test('restart while running: state is restored and the end is still detected once', async t => {
    const clock = new FakeClock();
    const realNow = Date.now;
    Date.now = () => clock.t;
    t.after(() => (Date.now = realNow));

    const a = await start(baseConfig(), clock);
    const feed = plug(a, clock);
    const t0 = clock.t;
    await feed(t0 + 1 * MIN, 2000);
    await go(clock, clock.t + 10 * MIN);
    await new Promise(r => a.onUnload(r));
    await flush();
    const saved = new Map(a.states);

    // new instance with the persisted states
    await go(clock, clock.t + 1 * MIN);
    const b = await start(baseConfig(), clock, ad => {
        for (const [k, v] of saved) {
            ad.states.set(k, v);
        }
        ad._putForeign(P, null, 2000);
    });
    assert.equal(b.states.get(`${NS}.waschmaschine.status`).val, 'running');
    const feedB = plug(b, clock);
    await feedB(t0 + 60 * MIN, 1.2);
    await go(clock, clock.t + 8 * MIN);
    await flush();
    const ends = b.foreignWrites.filter(w => /fertig/.test(w.val));
    assert.equal(ends.length, 2); // 2 Echos, once each
    assert.match(ends[0].val, /Laufzeit 59 Minuten/);
    assert.equal(b.foreignWrites.filter(w => /gestartet/.test(w.val)).length, 0, 'no second start message after restart');
});

test('alexa group: split into its Echos with the volume of the group row, own rows win, each Echo once', async t => {
    const clock = new FakeClock();
    const realNow = Date.now;
    Date.now = () => clock.t;
    t.after(() => (Date.now = realNow));
    const { Notifier } = require('../lib/notifier');
    const E = 'alexa2.0.Echo-Devices';
    const a = await start(
        baseConfig({
            alexaDevices: [
                { enabled: true, name: 'Haus', id: `${E}.GRP`, volume: 55 },
                { enabled: true, name: 'Esszimmer', id: `${E}.G1.Commands.speak`, volume: 30, from: '08:00', to: '20:00' },
                { enabled: true, name: 'Leer', id: `${E}.EMPTY`, volume: 50 },
            ],
        }),
        clock,
    );
    a._putForeign(`${E}.GRP.Info.isMultiroomDevice`, null, true);
    a._putForeign(`${E}.EMPTY.Info.isMultiroomDevice`, null, true);
    a._putForeign(`${E}.G1.Info.multiroomParents`, null, 'GRP');
    a._putForeign(`${E}.G2.Info.multiroomParents`, null, 'GRP');
    a._putForeign(`${E}.G3.Info.multiroomParents`, null, 'OTHER, GRP');
    a._putForeign(`${E}.G4.Info.multiroomParents`, null, 'OTHER');
    const n = new Notifier(a);
    const said = () => a.foreignWrites.filter(w => w.id.startsWith('alexa2')).map(w => `${w.id.split('.')[3]}=${w.val}`);

    a.foreignWrites.length = 0;
    assert.deepEqual(await n.speak('Hallo', new Date(2026, 11, 4, 12, 0)), ['Alexa Haus', 'Alexa Esszimmer', 'Alexa Leer']);
    // G1 has its own row: not via the group; group without members found -> spoken on the group itself
    assert.deepEqual(said(), ['G2=55;Hallo', 'G3=55;Hallo', 'G1=30;Hallo', 'EMPTY=50;Hallo']);

    // outside the own window of G1: G1 stays silent (its own row decides), the group does not take over
    a.foreignWrites.length = 0;
    await n.speak('Nacht', new Date(2026, 11, 4, 21, 0));
    assert.deepEqual(said(), ['G2=55;Nacht', 'G3=55;Nacht', 'EMPTY=50;Nacht']);
});

test('quiet hours suppress speech but not messages; mute suppresses everything', async t => {
    const clock = new FakeClock();
    const realNow = Date.now;
    Date.now = () => clock.t;
    t.after(() => (Date.now = realNow));
    const { Notifier } = require('../lib/notifier');
    const a = await start(baseConfig({ quietEnabled: true, quietFrom: '22:00', quietTo: '07:00' }), clock);
    const n = new Notifier(a);
    assert.deepEqual(await n.speak('x', new Date(2026, 11, 4, 23, 30)), []);
    assert.equal((await n.speak('x', new Date(2026, 11, 4, 12, 0))).length, 2);

    const st = id => a.states.get(`${NS}.${id}`)?.val;
    await a.onStateChange(`${NS}.waschmaschine.control.mute`, { val: true, ack: false });
    assert.equal(st('waschmaschine.control.mute'), true);
    const before = a.sent.length + a.foreignWrites.length;
    const feed = plug(a, clock);
    await washCycle(a, clock, feed, clock.t);
    assert.equal(a.sent.length + a.foreignWrites.length, before);
    assert.match(st('waschmaschine.lastMessage'), /ist fertig/);
});

test('status and summary texts can be overridden (e.g. Italian), status codes stay the same', async t => {
    const clock = new FakeClock();
    const realNow = Date.now;
    Date.now = () => clock.t;
    t.after(() => (Date.now = realNow));
    const a = await start(
        baseConfig({
            statusTextOff: 'Spento',
            statusTextStandby: 'In attesa',
            statusTextRunning: 'In funzione',
            statusTextFinished: 'Finito',
            statusTextPaused: 'In pausa',
            statusTextAborted: 'Interrotto',
            statusTextInterrupted: 'Senza corrente',
            summaryRunning: '{name} in funzione',
            summaryFinished: '{name} ha finito',
            summaryAllOff: 'Tutto spento',
            statusTextOffIgnored: '',
        }),
        clock,
    );
    const st = id => a.states.get(`${NS}.${id}`)?.val;
    assert.equal(st('waschmaschine.status'), 'standby');
    assert.equal(st('waschmaschine.statusText'), 'In attesa');
    assert.equal(st('summary.text'), 'Tutto spento');
    assert.deepEqual(a.objects.get(`${NS}.waschmaschine.status`).common.states, {
        off: 'Spento',
        standby: 'In attesa',
        running: 'In funzione',
        paused: 'In pausa',
        interrupted: 'Senza corrente',
        finished: 'Finito',
        aborted: 'Interrotto',
    });
    const feed = plug(a, clock);
    await feed(clock.t + MIN, 2000);
    await go(clock, clock.t + MIN);
    assert.equal(st('waschmaschine.status'), 'running');
    assert.equal(st('waschmaschine.statusText'), 'In funzione');
    assert.equal(st('summary.text'), 'Waschmaschine in funzione');
    await washCycle(a, clock, feed, clock.t);
    assert.equal(st('waschmaschine.statusText'), 'Finito');
    assert.equal(st('summary.text'), 'Waschmaschine ha finito');
});

test('empty status texts fall back to German defaults', async t => {
    const clock = new FakeClock();
    const realNow = Date.now;
    Date.now = () => clock.t;
    t.after(() => (Date.now = realNow));
    const a = await start(baseConfig({ statusTextStandby: '   ', summaryAllOff: '' }), clock);
    assert.equal(a.states.get(`${NS}.waschmaschine.statusText`).val, 'Standby');
    assert.equal(a.states.get(`${NS}.summary.text`).val, 'Alle Geräte aus');
});

test('Italian words + raw placeholders + separate speech/message texts + global defaults', async t => {
    const clock = new FakeClock();
    const realNow = Date.now;
    Date.now = () => clock.t;
    t.after(() => (Date.now = realNow));
    const a = await start(
        baseConfig({
            wordHourOne: '{n} ora',
            wordHourMany: '{n} ore',
            wordMinuteOne: '{n} minuto',
            wordMinuteMany: '{n} minuti',
            wordJoiner: ' e ',
            wordKwh: '{n} chilowattora',
            decimalSeparator: '.',
            costSub: '{n} centesimi',
            defaultStartText: '{name} è partita.',
            defaultEndText: '{name} ha finito dopo {duration}, {energy}, {cost}.',
            defaultMsgEndText: '✅ {name}: {durationMin} min, {kwhValue} kWh, {costValue} {currency}',
            tableDate: 'Data',
            tableEmpty: 'Nessun ciclo',
        }),
        clock,
    );
    const st = id => a.states.get(`${NS}.${id}`)?.val;
    assert.match(st('waschmaschine.stats.historyHtml'), /<th class='apm-c-date'[^>]*>Data<.*Nessun ciclo/);
    const feed = plug(a, clock);
    await washCycle(a, clock, feed, clock.t);
    const speaks = a.foreignWrites.filter(w => w.id.startsWith('alexa2')).map(w => w.val);
    assert.equal(speaks[0], '40;Waschmaschine è partita.');
    assert.match(speaks[2], /^40;Waschmaschine ha finito dopo 1 ora e 19 minuti, 0\.\d\d chilowattora, \d+ centesimi\.$/);
    assert.equal(a.sent.length, 1);
    assert.match(a.sent[0].message.text, /^✅ Waschmaschine: 79 min, 0\.\d\d kWh, 0\.\d\d CHF$/);
    assert.equal(st('waschmaschine.lastMessage'), a.sent[0].message.text);
    assert.match(st('waschmaschine.stats.historyHtml'), /<td class='apm-c-duration'>1:19 h<\/td><td class='apm-c-energy'>0\.\d\d<\/td>/);
});

test('threshold suggestions: collected per run, written to states, answered for the admin, never applied automatically', async t => {
    const clock = new FakeClock();
    const realNow = Date.now;
    Date.now = () => clock.t;
    t.after(() => (Date.now = realNow));

    const cfg = baseConfig();
    cfg.devices[0].endDelay = '320'; // the wash cycle has a 5 min pause -> too tight
    const a = await start(cfg, clock);
    const st = id => a.states.get(`${NS}.${id}`)?.val;
    const feed = plug(a, clock);

    assert.equal(st('waschmaschine.suggestions.count'), 0);
    assert.equal(st('waschmaschine.suggestions.endDelay'), null);
    for (let i = 0; i < 3; i++) {
        await washCycle(a, clock, feed, clock.t + 10 * MIN);
    }
    assert.equal(st('waschmaschine.stats.runs'), 3);
    assert.equal(st('waschmaschine.suggestions.endDelay'), 450); // 300 s pause * 1.3 + 60
    assert.equal(st('waschmaschine.suggestions.count'), 1);
    assert.match(st('waschmaschine.suggestions.text'), /^Ende bestätigen nach: 450 s statt 320 s \(längste Pause .*300 s\)$/);
    assert.deepEqual(JSON.parse(st('waschmaschine.suggestions.data')).pauses, [300000, 300000, 300000]);
    // not applied: detector still uses the configured value
    assert.equal(a.devices.get('waschmaschine').cfg.endDelay, 320);

    // admin messages
    const ask = (command, message) => {
        a.sent = [];
        a.onMessage({ command, message, from: 'system.adapter.admin.0', callback: { id: 1 } });
        return a.sent[0]?.message;
    };
    assert.equal(ask('getSuggestion', { name: 'Waschmaschine', key: 'endDelay', type: 'washer' }), 'Standard: 420 · 💡 Vorschlag: 450 s (längste Pause in den letzten 3 Läufen: 300 s)');
    // 3 runs, but too few idle readings yet for "Start ab"
    assert.equal(ask('getSuggestion', { name: 'Waschmaschine', key: 'startPower', type: 'washer' }), 'Standard: 10 · ⏳ noch zu wenig Messwerte');
    // fields without a suggestion show the sensible range, checked against the value in the field (also unsaved)
    assert.equal(
        ask('getSuggestion', { name: 'Waschmaschine', key: 'minRunTime', type: 'washer', value: '300' }),
        'Standard: 300 – kürzere Läufe werden ignoriert · ✅ passt (3 Läufe, sinnvoll bis 2820 s)',
    );
    assert.match(ask('getSuggestion', { name: 'Waschmaschine', key: 'minRunTime', type: 'washer', value: '3000' }), /· ℹ️ sinnvoll bis 2820 s \(3 Läufe\)$/);
    assert.equal(ask('getSuggestion', { name: 'Unbekannt', key: 'endDelay', type: 'dryer' }), 'Standard: 300');
    assert.ok(ask('applySuggestions', { name: 'Unbekannt' }).error);

    // collected data survives a restart; resetStats clears the per-run part
    a.onUnload(() => {});
    const b = await start(cfg, clock, x => x.states.set(`${NS}.waschmaschine.suggestions.data`, a.states.get(`${NS}.waschmaschine.suggestions.data`)));
    assert.equal(b.states.get(`${NS}.waschmaschine.suggestions.endDelay`)?.val, 450);
    await b.onStateChange(`${NS}.waschmaschine.control.resetStats`, { val: true, ack: false });
    assert.equal(b.states.get(`${NS}.waschmaschine.suggestions.endDelay`)?.val, null);
    b.onUnload(() => {});
});

test('currency: empty field = currency sign from the system settings; empty there = no unit', async () => {
    const clock = new FakeClock();
    const a = await start(baseConfig({ currency: '' }), clock, ad => ad._putForeign('system.config', { common: { language: 'de', currency: '€' } }));
    assert.equal(a.currency, '€');
    assert.equal(a.fmt.cost(1.5), '1,50 Euro');
    const b = await start(baseConfig({ currency: '' }), clock);
    assert.equal(b.currency, '');
    assert.equal(b.fmt.cost(1.5), '1,50');
    const c = await start(baseConfig({ currency: 'CHF' }), clock, ad => ad._putForeign('system.config', { common: { language: 'de', currency: '€' } }));
    assert.equal(c.currency, 'CHF');
});

test('history: old stats.history is taken over into stats.historyJson and removed; number of runs is configurable', async () => {
    const clock = new FakeClock();
    const old = Array.from({ length: 60 }, (_, i) => ({ start: i * 1e7, end: i * 1e7 + 3.6e6, min: 60, kwh: 0.5, cost: 0.13, aborted: false }));
    const a = await start(baseConfig({ historyRuns: 20 }), clock, ad => {
        ad.objects.set(`${NS}.waschmaschine.stats.history`, { type: 'state', common: {} });
        ad.states.set(`${NS}.waschmaschine.stats.history`, { val: JSON.stringify(old), ack: true });
    });
    const st = id => a.states.get(`${NS}.${id}`)?.val;
    const json = JSON.parse(st('waschmaschine.stats.historyJson'));
    assert.equal(json.length, 20);
    assert.equal(json[19].start, 59e7); // newest kept
    assert.equal(JSON.parse(st('waschmaschine.stats.historyTable')).length, 20);
    assert.equal((st('waschmaschine.stats.historyHtml').match(/<tr class/g) || []).length, 20);
    assert.ok(a.deleted.includes(`${NS}.waschmaschine.stats.history`));
    assert.equal(st('waschmaschine.stats.history'), undefined);
    // default 50, limit 500
    const b = await start(baseConfig({ historyRuns: '' }), clock);
    assert.equal(b.maxRuns, 50);
    const c = await start(baseConfig({ historyRuns: 9999 }), clock);
    assert.equal(c.maxRuns, 500);
});

// ------------------------------------------------------------------ 0.6.0

const SW = 'hm-rpc.1.WM.3.STATE';

/** clock + Date.now mock */
function useClock(t) {
    const clock = new FakeClock();
    const realNow = Date.now;
    Date.now = () => clock.t;
    t.after(() => (Date.now = realNow));
    return clock;
}

test('switch datapoint: plug off = pause with message, on = same run continues; states, summary, lastEvent', async t => {
    const clock = useClock(t);
    const a = await start(baseConfig(), clock, ad => {
        Object.assign(ad.config.devices[0], { switchId: SW, msgPause: true, msgResume: true, speakPause: false });
        ad._putForeign(SW, { common: { type: 'boolean' } }, true);
    });
    const st = id => a.states.get(`${NS}.${id}`)?.val;
    const feed = plug(a, clock);
    const relay = async (atMs, on) => {
        await go(clock, atMs);
        a._putForeign(SW, null, on);
        await a.onStateChange(SW, { val: on, ts: clock.t, ack: true });
        await flush();
    };
    const t0 = clock.t;
    await feed(t0 + 1 * MIN, 2000);
    await go(clock, t0 + 5 * MIN);
    assert.equal(st('waschmaschine.lastEvent'), 'start');
    await feed(t0 + 30 * MIN, 0);
    await relay(t0 + 30.5 * MIN, false);
    assert.equal(st('waschmaschine.status'), 'paused');
    assert.equal(st('waschmaschine.statusText'), 'Pausiert');
    assert.equal(st('summary.anyPaused'), true);
    assert.equal(st('summary.pausedNames'), 'Waschmaschine');
    assert.equal(st('waschmaschine.paused'), true);
    assert.equal(st('waschmaschine.running'), false);
    assert.equal(st('waschmaschine.control.pause'), true);
    assert.equal(st('waschmaschine.lastEvent'), 'pause');
    assert.equal(st('waschmaschine.runtime'), 29);
    assert.equal(st('summary.text'), 'Waschmaschine pausiert');
    assert.ok(
        a.sent.some(s => s.message.text === '⏸️ Waschmaschine ist pausiert.'),
        'pause message',
    );
    // no speech for the pause (speakPause off)
    assert.equal(a.foreignWrites.filter(w => w.id.startsWith('alexa2') && /pausiert/.test(w.val)).length, 0);

    await go(clock, t0 + 150 * MIN);
    await a.tick();
    assert.equal(st('waschmaschine.status'), 'paused', 'no end while paused');
    assert.equal(st('waschmaschine.runtime'), 29, 'runtime frozen');

    await relay(t0 + 150 * MIN, true);
    await feed(t0 + 150.2 * MIN, 2000);
    assert.equal(st('waschmaschine.status'), 'running');
    assert.equal(st('waschmaschine.control.pause'), false);
    assert.equal(st('waschmaschine.lastEvent'), 'resume');
    assert.ok(
        a.sent.some(s => s.message.text === '⏯️ Waschmaschine läuft weiter.'),
        'resume message',
    );

    await feed(t0 + 190 * MIN, 1.2);
    await go(clock, clock.t + 8 * MIN);
    assert.equal(st('waschmaschine.status'), 'finished');
    assert.equal(st('waschmaschine.lastEvent'), 'end');
    assert.equal(st('summary.anyFinished'), true);
    assert.equal(st('summary.finishedNames'), 'Waschmaschine');
    assert.equal(st('summary.anyPaused'), false);
    assert.equal(st('summary.pausedNames'), '');
    const last = JSON.parse(st('waschmaschine.stats.lastRun'));
    assert.equal(Math.round(last.min), 69); // 189 min - 120 min pause
    assert.equal(Math.round(last.pausedMin), 120);
    assert.equal(last.aborted, false);
    assert.equal(a.sent.filter(s => /ist fertig/.test(s.message.text)).length, 1);

    await a.onStateChange(`${NS}.waschmaschine.control.confirm`, { val: true, ack: false });
    await flush();
    assert.equal(st('waschmaschine.lastEvent'), 'done');
    assert.equal(st('summary.anyFinished'), false);
    assert.equal(st('summary.finishedNames'), '');
});

test('control.pause pauses and continues by hand; maximum pause = abort message, status aborted, no reminders', async t => {
    const clock = useClock(t);
    const a = await start(baseConfig(), clock, ad => {
        Object.assign(ad.config.devices[0], { maxPauseHours: 1, finishReset: 'manual' });
    });
    const st = id => a.states.get(`${NS}.${id}`)?.val;
    const feed = plug(a, clock);
    const t0 = clock.t;
    await feed(t0 + 1 * MIN, 2000);
    await go(clock, t0 + 20 * MIN);
    await a.onStateChange(`${NS}.waschmaschine.control.pause`, { val: true, ack: false });
    await flush();
    assert.equal(st('waschmaschine.status'), 'paused');
    assert.equal(st('waschmaschine.control.pause'), true);
    await feed(t0 + 20.5 * MIN, 1.2);
    await go(clock, t0 + 30 * MIN);
    await a.onStateChange(`${NS}.waschmaschine.control.pause`, { val: false, ack: false });
    await flush();
    assert.equal(st('waschmaschine.status'), 'running');
    // pause again, this time until the maximum is reached
    await a.onStateChange(`${NS}.waschmaschine.control.pause`, { val: true, ack: false });
    await flush();
    assert.equal(st('waschmaschine.status'), 'paused');

    await go(clock, t0 + 95 * MIN);
    assert.equal(st('waschmaschine.status'), 'aborted');
    assert.equal(st('waschmaschine.statusText'), 'Abgebrochen');
    assert.equal(st('summary.anyAborted'), true);
    assert.equal(st('summary.abortedNames'), 'Waschmaschine');
    assert.equal(st('summary.anyPaused'), false);
    assert.equal(st('summary.anyFinished'), false);
    assert.equal(st('waschmaschine.finished'), false);
    assert.equal(st('waschmaschine.lastEvent'), 'abort');
    assert.ok(
        a.sent.some(s => /abgebrochen/.test(s.message.text)),
        'abort message',
    );
    assert.equal(JSON.parse(st('waschmaschine.stats.lastRun')).aborted, true);
    await go(clock, clock.t + 60 * MIN);
    assert.equal(a.sent.filter(s => /Erinnerung/.test(s.message.text)).length, 0, 'no reminders after abort');
    assert.equal(st('waschmaschine.status'), 'aborted');
    await a.onStateChange(`${NS}.waschmaschine.control.pause`, { val: true, ack: false });
    await flush();
    assert.equal(st('waschmaschine.control.pause'), false);
});

test('reminder per device overrides the global value; empty = global', async t => {
    const clock = useClock(t);
    const a = await start(baseConfig({ reminderInterval: 15, reminderCount: 2 }), clock, ad => {
        Object.assign(ad.config.devices[0], { reminderInterval: 5, reminderCount: '' });
    });
    const feed = plug(a, clock);
    await washCycle(a, clock, feed, clock.t);
    const sentBefore = a.sent.length;
    await go(clock, clock.t + 5 * MIN);
    await go(clock, clock.t + 5 * MIN);
    await go(clock, clock.t + 5 * MIN);
    const reminders = a.sent.slice(sentBefore).filter(s => /Erinnerung/.test(s.message.text));
    assert.equal(reminders.length, 2); // every 5 min (device), 2 times (global)
});

test('migration: checkbox "Ausschalten = ausgeräumt" becomes "Fertig-Status beenden" in the instance settings', async t => {
    const clock = useClock(t);
    const cfg = baseConfig();
    cfg.devices[0].emptiedOnPowerOff = false;
    cfg.devices.push({ enabled: true, name: 'Tumbler', type: 'dryer', powerId: 'x.POWER', emptiedOnPowerOff: true });
    const a = await start(cfg, clock, ad => {
        ad._putForeign(`system.adapter.${NS}`, { common: {}, native: JSON.parse(JSON.stringify(cfg)) });
    });
    const native = a.objects.get(`system.adapter.${NS}`).native;
    assert.equal(native.devices[0].finishReset, 'manual');
    assert.equal(native.devices[1].finishReset, 'auto');
    assert.equal('emptiedOnPowerOff' in native.devices[0], false);
    assert.equal(native.pricePerKwh, 0.252, 'other settings kept');
    // runs with the migrated value right away
    const feed = plug(a, clock);
    const t0 = clock.t;
    await feed(t0 + 1 * MIN, 2000);
    await feed(t0 + 40 * MIN, 0);
    await go(clock, clock.t + 20 * MIN);
    assert.equal(a.states.get(`${NS}.waschmaschine.status`).val, 'finished');
    // no second write when nothing is left to migrate
    const b = await start({ ...cfg, devices: native.devices }, clock);
    assert.equal(b.foreignObjectWrites, undefined);
});

/** quiet window around the (local) start time of the fake clock: from now-1h to now+3h */
function quietAround(clock) {
    const h = new Date(clock.t).getHours();
    const hh = x => `${String((x + 24) % 24).padStart(2, '0')}:00`;
    return { from: hh(h - 1), to: hh(h + 3), endMs: new Date(clock.t).setMinutes(0, 0, 0) + 3 * 60 * MIN };
}

test('quiet time with "nachsenden": only the latest text per kind, sent at the end with time suffix; datapoint at once; no reminders held', async t => {
    const clock = new FakeClock();
    const realNow = Date.now;
    Date.now = () => clock.t;
    t.after(() => (Date.now = realNow));
    const q = quietAround(clock);
    const cfg = baseConfig({
        quietEnabled: true,
        quietFrom: q.from,
        quietTo: q.to,
        quietResend: true,
        msgQuietEnabled: true,
        msgQuietFrom: q.from,
        msgQuietTo: q.to,
        msgQuietResend: true,
        customTextId: '0_userdata.0.meldung',
    });
    const a = await start(cfg, clock);
    const st = id => a.states.get(`${NS}.${id}`)?.val;
    const feed = plug(a, clock);
    await washCycle(a, clock, feed, clock.t);
    await go(clock, clock.t + 40 * MIN); // reminders (15/30 min) fall into the quiet time

    assert.equal(a.foreignWrites.filter(w => w.id.startsWith('alexa2')).length, 0, 'no speech in the quiet time');
    assert.equal(a.sent.length, 0, 'no messages in the quiet time');
    assert.ok(
        a.foreignWrites.some(w => w.id === '0_userdata.0.meldung' && /ist fertig/.test(w.val)),
        'own datapoint written at once',
    );
    const held = JSON.parse(st('waschmaschine.held'));
    assert.equal(held.speech.event, 'end', 'start was replaced by end');
    assert.equal(held.message.event, 'end');

    const dpBefore = a.foreignWrites.filter(w => w.id === '0_userdata.0.meldung').length; // end + 2 reminders
    await go(clock, q.endMs + 2 * MIN);
    const speaks = a.foreignWrites.filter(w => w.id.startsWith('alexa2'));
    assert.equal(speaks.length, 2, 'end once per active Echo');
    assert.match(speaks[0].val, /ist fertig\..* \(um \d\d:\d\d\)$/);
    assert.equal(a.sent.length, 1, 'one message, no reminders');
    assert.match(a.sent[0].message.text, /ist fertig\..* \(um \d\d:\d\d\)$/);
    assert.equal(a.foreignWrites.filter(w => w.id === '0_userdata.0.meldung').length, dpBefore, 'datapoint not written again on delivery');
    assert.deepEqual(JSON.parse(st('waschmaschine.held')), { speech: null, message: null });
});

test('held "ist fertig" is dropped when the laundry is taken out in the quiet time; without "nachsenden" nothing is held', async t => {
    const clock = new FakeClock();
    const realNow = Date.now;
    Date.now = () => clock.t;
    t.after(() => (Date.now = realNow));
    const q = quietAround(clock);
    const a = await start(baseConfig({ msgQuietEnabled: true, msgQuietFrom: q.from, msgQuietTo: q.to, msgQuietResend: true }), clock);
    const feed = plug(a, clock);
    await washCycle(a, clock, feed, clock.t);
    assert.equal(JSON.parse(a.states.get(`${NS}.waschmaschine.held`).val).message.event, 'end');
    await a.onStateChange(`${NS}.waschmaschine.control.confirm`, { val: true, ack: false });
    await go(clock, q.endMs + 2 * MIN);
    assert.equal(a.sent.length, 0, 'done in the meantime -> not sent');

    const clock2 = new FakeClock();
    Date.now = () => clock2.t;
    const b = await start(baseConfig({ msgQuietEnabled: true, msgQuietFrom: q.from, msgQuietTo: q.to, msgQuietResend: false }), clock2);
    const feed2 = plug(b, clock2);
    await washCycle(b, clock2, feed2, clock2.t);
    await go(clock2, q.endMs + 2 * MIN);
    assert.equal(b.sent.filter(s => /ist fertig/.test(s.message.text)).length, 0);
    assert.equal(b.states.get(`${NS}.waschmaschine.held`)?.val ?? '', '');
});

test('held texts survive a restart and are sent after the quiet time', async t => {
    const clock = new FakeClock();
    const realNow = Date.now;
    Date.now = () => clock.t;
    t.after(() => (Date.now = realNow));
    const q = quietAround(clock);
    const cfg = baseConfig({ msgQuietEnabled: true, msgQuietFrom: q.from, msgQuietTo: q.to, msgQuietResend: true, wordHeldAt: '[{time}]' });
    const a = await start(cfg, clock);
    const feed = plug(a, clock);
    await washCycle(a, clock, feed, clock.t);
    await new Promise(r => a.onUnload(r));
    await flush();
    const saved = new Map(a.states);

    await go(clock, q.endMs + 30 * MIN); // adapter was stopped over the end of the quiet time
    const b = await start(cfg, clock, ad => {
        for (const [k, v] of saved) {
            ad.states.set(k, v);
        }
    });
    await go(clock, clock.t + 1000);
    const ends = b.sent.filter(s => /ist fertig/.test(s.message.text));
    assert.equal(ends.length, 1);
    assert.match(ends[0].message.text, / \[\d\d:\d\d\]$/);
});

function asker(a) {
    return async (command, message) => {
        a.sent = [];
        a.onMessage({ command, message, from: 'system.adapter.admin.0', callback: { id: 1 } });
        await flush();
        return a.sent[0]?.message;
    };
}

test('Lernlauf: button start, auto stop after switching off, hints with ✅, apply, survives restart, discard', async t => {
    const clock = useClock(t);
    const cfg = baseConfig();
    cfg.devices[0].endDelay = '320';
    const a = await start(cfg, clock);
    const st = id => a.states.get(`${NS}.waschmaschine.${id}`)?.val;
    const feed = plug(a, clock);
    const ask = asker(a);

    await feed(clock.t + MIN, 0.2); // device off
    assert.match((await ask('toggleLearn', { name: 'Waschmaschine' })).result, /gestartet/);
    assert.equal(st('control.learn'), true);
    assert.match(await ask('getLearnStatus', { name: 'Waschmaschine' }), /Lernlauf läuft seit/);

    await feed(clock.t + MIN, 1.1); // switched on
    await washCycle(a, clock, feed, clock.t + 2 * MIN);
    assert.equal(st('control.learn'), true); // still recording in "finished"
    await feed(clock.t + 2 * MIN, 0.2); // switched off -> done -> auto stop
    await go(clock, clock.t + 2 * MIN);
    assert.equal(st('control.learn'), false);
    const r = JSON.parse(st('suggestions.learn'));
    assert.equal(r.maxPauseS, 300);
    assert.equal(r.off, 0.2);
    assert.equal(r.on, 1.1);
    assert.equal(st('suggestions.endDelay'), 450);
    assert.match(st('suggestions.text'), /Ende bestätigen nach: 450 s statt 320 s \(Lernlauf: längste Pause im Programm 300 s\)/);
    assert.equal(await ask('getSuggestion', { name: 'Waschmaschine', key: 'endDelay', type: 'washer' }), 'Standard: 420 · 💡 Lernlauf: 450 s (längste Pause im Programm 300 s)');
    assert.equal(
        await ask('getSuggestion', { name: 'Waschmaschine', key: 'standbyPower', type: 'washer' }),
        'Standard: 0.8 · ✅ Lernlauf: deckt sich mit dem eingestellten Wert (ausgeschaltet 0.2 W, eingeschaltet 1.1 W)',
    );
    assert.match(await ask('getLearnStatus', { name: 'Waschmaschine' }), /Letzter Lernlauf .*Programm 1 h 19 min, 1 Vorschläge/);
    a._putForeign(`system.adapter.${NS}`, { common: {}, native: { devices: [{ ...cfg.devices[0] }] } });
    assert.deepEqual(await ask('applySuggestions', { name: 'Waschmaschine' }), { reloadBrowser: true });
    assert.equal(a.objects.get(`system.adapter.${NS}`).native.devices[0].endDelay, 450);

    // result survives a restart; after applying (new settings) the value shows ✅
    a.onUnload(() => {});
    const cfg2 = baseConfig();
    cfg2.devices[0].endDelay = '450';
    const keep = x => {
        for (const k of ['suggestions.learn', 'suggestions.learnState']) {
            x.states.set(`${NS}.waschmaschine.${k}`, a.states.get(`${NS}.waschmaschine.${k}`));
        }
    };
    const b = await start(cfg2, clock, keep);
    const stb = id => b.states.get(`${NS}.waschmaschine.${id}`)?.val;
    assert.equal(stb('suggestions.endDelay'), null);
    assert.match(await asker(b)('getSuggestion', { name: 'Waschmaschine', key: 'endDelay', type: 'washer' }), /✅ Lernlauf: deckt sich/);

    // discard: learning result gone
    assert.match((await asker(b)('discardSuggestions', { name: 'Waschmaschine' })).result, /verworfen/);
    assert.equal(stb('suggestions.learn'), '');
    assert.equal(stb('suggestions.count'), 0);
    assert.equal(await asker(b)('getLearnStatus', { name: 'Waschmaschine' }), 'Kein Lernlauf-Ergebnis');
    b.onUnload(() => {});
});

test('Lernlauf via control.learn; stop by hand; the result gives way after 3 more runs', async t => {
    const clock = useClock(t);
    const cfg = baseConfig();
    cfg.devices[0].endDelay = '320';
    cfg.devices[0].finishReset = 'manual';
    const a = await start(cfg, clock);
    const st = id => a.states.get(`${NS}.waschmaschine.${id}`)?.val;
    const feed = plug(a, clock);

    await a.onStateChange(`${NS}.waschmaschine.control.learn`, { val: true, ack: false });
    assert.equal(st('control.learn'), true);
    await washCycle(a, clock, feed, clock.t + MIN);
    await a.onStateChange(`${NS}.waschmaschine.control.learn`, { val: false, ack: false });
    assert.equal(st('control.learn'), false);
    assert.equal(st('suggestions.endDelay'), 450);
    assert.equal(JSON.parse(st('suggestions.learn')).runsSince, 0);
    for (let i = 0; i < 3; i++) {
        await a.onStateChange(`${NS}.waschmaschine.control.confirm`, { val: true, ack: false });
        await washCycle(a, clock, feed, clock.t + 10 * MIN);
    }
    assert.equal(st('suggestions.learn'), ''); // 3 runs of its own -> long-term suggestions take over
    assert.match(st('suggestions.text'), /\(längste Pause in den letzten/);
    a.onUnload(() => {});
});

test('"Automatische Vorschläge" off: no long-term suggestions, data still collected; discard hides until a new value', async t => {
    const clock = useClock(t);
    const cfg = baseConfig({ autoSuggestions: false });
    cfg.devices[0].endDelay = '320';
    const a = await start(cfg, clock);
    const st = id => a.states.get(`${NS}.waschmaschine.${id}`)?.val;
    const feed = plug(a, clock);
    for (let i = 0; i < 3; i++) {
        await washCycle(a, clock, feed, clock.t + 10 * MIN);
    }
    assert.equal(st('suggestions.count'), 0);
    assert.equal(JSON.parse(st('suggestions.data')).pauses.length, 3);
    a.onUnload(() => {});

    const cfg2 = baseConfig();
    cfg2.devices[0].endDelay = '320';
    const b = await start(cfg2, clock, x => x.states.set(`${NS}.waschmaschine.suggestions.data`, a.states.get(`${NS}.waschmaschine.suggestions.data`)));
    const stb = id => b.states.get(`${NS}.waschmaschine.${id}`)?.val;
    assert.equal(stb('suggestions.endDelay'), 450);
    await asker(b)('discardSuggestions', { name: 'Waschmaschine' });
    assert.equal(stb('suggestions.count'), 0);
    assert.deepEqual(JSON.parse(stb('suggestions.learnState')).dismissed, { endDelay: 450 });
    b.onUnload(() => {});
});

const UR = 'hm-rpc.1.WM.0.UNREACH';

test('power outage: UNREACH during a pause = interrupted with message, no false end; back = continues; hint finds UNREACH', async t => {
    const clock = useClock(t);
    const a = await start(baseConfig(), clock, ad => {
        Object.assign(ad.config.devices[0], { reachId: UR, msgOutage: true, msgOutageEnd: true });
        ad._putForeign(UR, { type: 'state', common: { type: 'boolean' } }, false);
    });
    const st = id => a.states.get(`${NS}.${id}`)?.val;
    const feed = plug(a, clock);
    const reach = async (atMs, unreach) => {
        await go(clock, atMs);
        a._putForeign(UR, null, unreach);
        await a.onStateChange(UR, { val: unreach, ts: clock.t, ack: true });
        await flush();
    };
    assert.equal(st('waschmaschine.unreachable'), false);
    const t0 = clock.t;
    await feed(t0 + 1 * MIN, 2000);
    await feed(t0 + 30 * MIN, 2.5); // pause
    await reach(t0 + 33 * MIN, true);
    assert.equal(st('waschmaschine.status'), 'interrupted');
    assert.equal(st('waschmaschine.statusText'), 'Unterbrochen');
    assert.equal(st('summary.anyPaused'), true, 'interrupted counts as paused');
    assert.equal(st('summary.pausedNames'), 'Waschmaschine');
    assert.equal(st('waschmaschine.unreachable'), true);
    assert.equal(st('waschmaschine.lastEvent'), 'outage');
    assert.equal(st('summary.text'), 'Waschmaschine unterbrochen (Stromausfall)');
    assert.ok(
        a.sent.some(s => s.message.text === '⚡ Waschmaschine: Stromausfall, das Programm ist unterbrochen.'),
        'outage message',
    );

    await go(clock, t0 + 120 * MIN);
    assert.equal(st('waschmaschine.status'), 'interrupted', 'no end while interrupted');
    await reach(t0 + 120 * MIN, false);
    assert.equal(st('waschmaschine.status'), 'running');
    assert.equal(st('waschmaschine.lastEvent'), 'outageEnd');
    assert.ok(
        a.sent.some(s => s.message.text === '🔌 Waschmaschine hat wieder Strom und läuft weiter.'),
        'back message',
    );
    await feed(t0 + 121 * MIN, 400);
    await feed(t0 + 140 * MIN, 1.2);
    await go(clock, clock.t + 8 * MIN);
    assert.equal(st('waschmaschine.status'), 'finished');
    assert.equal(st('waschmaschine.stats.runs'), 1);
    assert.equal(Math.round(JSON.parse(st('waschmaschine.stats.lastRun')).min), 139 - 87); // without 33..120

    const ask = asker(a);
    assert.equal(await ask('getReachHint', { powerId: P, reachId: '' }), `💡 gefunden: ${UR}`);
    assert.equal(await ask('getReachHint', { powerId: P, reachId: 'undefined' }), `💡 gefunden: ${UR}`); // never saved field
    assert.match(await ask('getReachHint', { powerId: 'shelly.0.x.Relay0.Power', reachId: '' }), /z\. B\. UNREACH \(Homematic\)/);
    assert.match(await ask('getReachHint', { powerId: P, reachId: UR }), /unterbrochen/);
    a.onUnload(() => {});
});

test('power outage: Shelly "online" (true = reachable), per device limit, migration sets reachMode', async t => {
    const clock = useClock(t);
    const ON = 'shelly.0.wm.online';
    const a = await start(baseConfig({ outageMax: 720 }), clock, ad => {
        Object.assign(ad.config.devices[0], { reachId: ON, outageMax: '20' });
        ad._putForeign(ON, { type: 'state', common: { type: 'boolean' } }, true);
        ad._putForeign(`system.adapter.${NS}`, { common: {}, native: JSON.parse(JSON.stringify(ad.config)) });
    });
    const st = id => a.states.get(`${NS}.${id}`)?.val;
    const feed = plug(a, clock);
    const t0 = clock.t;
    await feed(t0 + 1 * MIN, 2000);
    await go(clock, t0 + 10 * MIN);
    a._putForeign(ON, null, false);
    await a.onStateChange(ON, { val: false, ts: clock.t, ack: true });
    await flush();
    assert.equal(st('waschmaschine.status'), 'interrupted');
    await go(clock, t0 + 31 * MIN); // limit 20 min
    assert.equal(st('waschmaschine.status'), 'aborted');
    assert.equal(st('waschmaschine.lastEvent'), 'abort');
    assert.equal(a.objects.get(`system.adapter.${NS}`).native.devices[0].reachMode, 'auto');
    // 0.11.0: old single recipient -> table, written together with the device rows
    assert.deepEqual(a.objects.get(`system.adapter.${NS}`).native.whatsappRecipients, [{ enabled: true, name: '', instance: 'whatsapp-cmb.0', to: '', devices: ['*'] }]);
    assert.deepEqual(a.objects.get(`system.adapter.${NS}`).native.telegramRecipients, []);
    // general settings added later get their default (otherwise the admin page counts as changed)
    // 0.16.0: general priority + "Pro Ereignis" off; the old default "abort = 1" becomes "as general" (abort stays at least 1)
    assert.equal(a.objects.get(`system.adapter.${NS}`).native.pushoverPrioAbort, '');
    assert.equal(a.objects.get(`system.adapter.${NS}`).native.pushoverPriority, 0);
    assert.equal(a.objects.get(`system.adapter.${NS}`).native.pushoverPerEvent, false);
    assert.equal(a.objects.get(`system.adapter.${NS}`).native.ntfyPerEvent, false);
    assert.equal(a.objects.get(`system.adapter.${NS}`).native.pushoverRetry, 60);
    assert.equal(a.objects.get(`system.adapter.${NS}`).native.whatsappInstance, undefined); // old field removed
    // settings written -> setup stopped, restarted with the new settings, no error
    assert.equal(a.logs.filter(l => /adapter restarts/.test(l)).length, 1);
    assert.equal(a.logs.filter(l => /^error:/.test(l)).length, 0);
    assert.equal(a.foreignObjectWrites.filter(id => id === `system.adapter.${NS}`).length, 1); // only once
    a.onUnload(() => {});
});

test('admin: datapoint hints; [Einfügen] and "Alle Vorschläge übernehmen" save the page with found datapoints in empty fields; thresholds saved', async t => {
    const clock = useClock(t);
    const cfg = baseConfig();
    cfg.devices[0].endDelay = '320';
    const a = await start(cfg, clock, ad => {
        ad._putForeign('hm-rpc.1.WM.0.UNREACH', { type: 'state', common: { role: 'indicator.unreach', type: 'boolean' } }, false);
        ad._putForeign('hm-rpc.1.WM.2.STATE', { type: 'state', common: { role: 'state', type: 'boolean' } }, true);
        ad._putForeign('hm-rpc.1.WM.3.STATE', { type: 'state', common: { role: 'switch', type: 'boolean', write: true } }, true);
        ad._putForeign(E, { type: 'state', common: { role: 'value.power.consumption', type: 'number', unit: 'Wh' } }, 100000);
        ad._putForeign(P, { type: 'state', common: { role: 'value.power', type: 'number', unit: 'W' } }, 1.1);
    });
    const ask = asker(a);
    assert.equal(await ask('getDatapointHint', { field: 'switchId', powerId: P, value: 'undefined' }), '💡 gefunden: hm-rpc.1.WM.2.STATE (weitere: 3.STATE)');
    assert.equal(await ask('getDatapointHint', { field: 'energyId', powerId: P, value: '' }), `💡 gefunden: ${E}`);
    assert.match(await ask('getDatapointHint', { field: 'energyId', powerId: P, value: E }), /genauerer Verbrauch/);
    assert.match(await ask('getDatapointHint', { field: 'switchId', powerId: '', value: '' }), /Pause/);
    assert.deepEqual(await ask('getDeviceNames', { names: ['Waschmaschine', 'Neu', '', null, 'Neu'] }), [
        { label: 'Alle', value: '*' },
        { label: 'Waschmaschine', value: 'Waschmaschine' },
        { label: 'Neu', value: 'Neu' },
    ]);
    assert.deepEqual(await ask('getDeviceNames', {}), [
        { label: 'Alle', value: '*' },
        { label: 'Waschmaschine', value: 'Waschmaschine' },
    ]);
    const SYS = `system.adapter.${NS}`;
    const saved = () => a.objects.get(SYS).native.devices[0];
    a._putForeign(SYS, { common: {}, native: { outageMax: 720, devices: [{ ...cfg.devices[0], powerId: P, energyId: E, switchId: '', reachId: '' }] } });
    // the page: unsaved changes in this row, in the global settings and a new, never saved device
    const page = () => ({
        outageMax: 600,
        devices: [
            { ...saved(), outageMax: '30' },
            { name: 'Neu', powerId: P, energyId: '', switchId: '', reachId: '' },
        ],
    });
    assert.deepEqual(await ask('insertDatapoint', { name: 'Waschmaschine', index: 0, field: 'reachId', all: page() }), { reloadBrowser: true });
    assert.equal(saved().reachId, 'hm-rpc.1.WM.0.UNREACH');
    assert.equal(saved().switchId, '');
    assert.equal(saved().outageMax, '30'); // unsaved change kept
    assert.equal(a.objects.get(SYS).native.outageMax, 600);
    assert.equal(a.objects.get(SYS).native.devices.length, 2);
    assert.match((await ask('insertDatapoint', { name: 'Waschmaschine', index: 0, field: 'reachId', all: page() })).error, /Kein passender/); // already filled
    assert.deepEqual(await ask('insertDatapoint', { name: 'Neu', index: 1, field: 'switchId', all: page() }), { reloadBrowser: true });
    assert.equal(a.objects.get(SYS).native.devices[1].switchId, 'hm-rpc.1.WM.2.STATE');
    assert.match((await ask('insertDatapoint', { name: 'undefined', index: 5, field: 'switchId', all: page() })).error, /Namen/);
    assert.match((await ask('insertDatapoint', { name: 'Fremd', index: 0, field: 'switchId', all: page() })).error, /nicht gefunden/);
    saved().reachId = '';
    assert.deepEqual(await ask('applyDatapoints', { name: 'Waschmaschine', index: 0, all: page() }), { reloadBrowser: true });
    assert.equal(saved().switchId, 'hm-rpc.1.WM.2.STATE');
    assert.equal(saved().reachId, 'hm-rpc.1.WM.0.UNREACH');
    assert.equal(saved().energyId, E);
    const before = JSON.stringify(a.objects.get(SYS));
    assert.match((await ask('applyDatapoints', { name: 'Waschmaschine', index: 0, all: page() })).error, /Nichts zu übernehmen/);
    assert.equal(JSON.stringify(a.objects.get(SYS)), before); // error: nothing saved
    const noPower = page();
    noPower.devices[0].powerId = '';
    assert.match((await ask('applyDatapoints', { name: 'Waschmaschine', index: 0, all: noPower })).error, /Leistung/);
    // without the page (old admin page): saved settings are used
    saved().reachId = '';
    assert.deepEqual(await ask('insertDatapoint', { name: 'Waschmaschine', field: 'reachId' }), { reloadBrowser: true });
    assert.equal(saved().reachId, 'hm-rpc.1.WM.0.UNREACH');

    const feed = plug(a, clock);
    for (let i = 0; i < 3; i++) {
        await washCycle(a, clock, feed, clock.t + 10 * MIN);
    }
    assert.deepEqual(await ask('applySuggestions', { name: 'Waschmaschine', index: 0, all: page() }), { reloadBrowser: true });
    assert.equal(saved().endDelay, 450);
    assert.equal(saved().startPower, cfg.devices[0].startPower);
    a.onUnload(() => {});
});

test('outputs.*: switch per service and per named recipient, Alexa off, not configured switches are removed', async t => {
    const clock = new FakeClock();
    const realNow = Date.now;
    Date.now = () => clock.t;
    t.after(() => (Date.now = realNow));
    const cfg = baseConfig({
        whatsappRecipients: [
            { enabled: true, name: 'Tom', instance: 'whatsapp-cmb.0', to: '', devices: ['*'] },
            { enabled: true, name: 'Anna', instance: 'whatsapp-cmb.1', to: '', devices: ['*'] },
        ],
    });
    const a = await start(cfg, clock, x => {
        x._putForeign('system.adapter.whatsapp-cmb.1', { common: { enabled: true } });
        x.objects.set(`${NS}.outputs.discord`, { type: 'state', common: {} }); // old, no longer set up
        x.objects.set(`${NS}.outputs.matrix`, { type: 'state', common: { custom: { 'history.0': { enabled: true } } } }); // old, with history
    });
    const st = id => a.states.get(`${NS}.${id}`)?.val;
    assert.equal(st('outputs.whatsapp'), true);
    assert.equal(st('outputs.whatsapp_tom'), true);
    assert.equal(st('outputs.whatsapp_anna'), true);
    assert.equal(st('outputs.alexa'), true);
    assert.equal(a.objects.has(`${NS}.outputs.discord`), false);
    // custom settings (history …) are never lost: kept, with a warning
    assert.equal(a.objects.has(`${NS}.outputs.matrix`), true);
    assert.ok(a.logs.some(l => /outputs\.matrix is no longer used but has custom settings \(history\.0\)/.test(l)));

    await a.onStateChange(`${NS}.outputs.whatsapp_anna`, { val: false, ack: false });
    await a.onStateChange(`${NS}.outputs.alexa`, { val: false, ack: false });
    assert.equal(st('outputs.whatsapp_anna'), false);
    const feed = plug(a, clock);
    await washCycle(a, clock, feed, clock.t);
    assert.deepEqual(
        a.sent.map(s => s.instance),
        ['whatsapp-cmb.0'],
    ); // only Tom
    assert.equal(a.foreignWrites.filter(w => w.id.startsWith('alexa2')).length, 0);

    // whole service off
    await a.onStateChange(`${NS}.outputs.whatsapp`, { val: false, ack: false });
    a.sent.length = 0;
    await a.onStateChange(`${NS}.waschmaschine.control.confirm`, { val: true, ack: false });
    await washCycle(a, clock, feed, clock.t);
    assert.equal(a.sent.length, 0);
});

test('appliance without plug: status datapoint (HomeConnect), remaining time from the appliance, messages', async t => {
    const clock = new FakeClock();
    const realNow = Date.now;
    Date.now = () => clock.t;
    t.after(() => (Date.now = realNow));
    const S = 'homeconnect.0.SIEMENS-WM.status.BSH_Common_Status_OperationState';
    const RT = 'homeconnect.0.SIEMENS-WM.programs.active.options.BSH_Common_Option_RemainingProgramTime';
    const HC = 'BSH.Common.EnumType.OperationState.';
    const cfg = baseConfig();
    cfg.devices[0] = { ...cfg.devices[0], powerId: '', energyId: '', source: 'state', stateId: S, remainingId: RT, msgStart: true };
    const a = await start(cfg, clock, x => {
        x._putForeign(S, { common: { type: 'string' } }, `${HC}Ready`);
        x._putForeign(RT, { common: { unit: 's' } }, 0);
    });
    const st = id => a.states.get(`${NS}.${id}`)?.val;
    const set = async (id, val) => {
        a._putForeign(id, null, val);
        await a.onStateChange(id, { val, ts: clock.t, ack: true });
        await flush();
    };
    assert.equal(st('waschmaschine.status'), 'off');
    await set(RT, 5400);
    await set(S, `${HC}Run`);
    assert.equal(st('waschmaschine.status'), 'running');
    assert.match(a.sent.at(-1).message.text, /gestartet/);
    await go(clock, clock.t + 30 * MIN);
    await set(RT, 3600);
    assert.equal(st('waschmaschine.remaining'), 60);
    assert.equal(st('waschmaschine.progress'), 33);
    await go(clock, clock.t + 60 * MIN);
    await set(S, `${HC}Finished`);
    assert.equal(st('waschmaschine.status'), 'finished');
    assert.match(a.sent.at(-1).message.text, /ist fertig\. Laufzeit 1 Stunde 30 Minuten/);
    assert.equal(st('waschmaschine.stats.runs'), 1);
    await set(S, `${HC}Ready`); // door opened
    assert.equal(st('waschmaschine.status'), 'off');
    // no learning run without a plug
    const r = await asker(a)('toggleLearn', { name: 'Waschmaschine' });
    assert.match(r.result, /Messsteckdose/);
    assert.equal(st('waschmaschine.control.learn'), false);
});

test('energy counter end check: subscribed, reveals a hidden spin, end postponed; waits after radio silence', async t => {
    const clock = useClock(t);
    const a = await start(baseConfig(), clock, ad => {
        Object.assign(ad.config.devices[0], { counterCheck: true, endDelay: 300 });
    });
    const st = id => a.states.get(`${NS}.${id}`)?.val;
    let counter = 100000;
    const msg = async (atMs, w, wh) => {
        await go(clock, atMs);
        if (w !== null) {
            a._putForeign(P, null, w);
            await a.onStateChange(P, { val: w, ts: clock.t, ack: true });
        }
        if (wh !== null) {
            counter = wh;
            a._putForeign(E, null, wh);
            await a.onStateChange(E, { val: wh, ts: clock.t, ack: true });
        }
        await flush();
    };
    const t0 = clock.t;
    await msg(t0 + 1 * MIN, 2000, 100000.5);
    await msg(t0 + 30 * MIN, 2000, 101000);
    await msg(t0 + 31 * MIN, 2, 101001);
    // spin in a 4 min gap, the next message shows 2 W, but +20 Wh
    await msg(t0 + 35 * MIN, 2, 101021);
    await go(clock, t0 + 39 * MIN); // old end would be 31 + 5 = 36 min
    assert.equal(st('waschmaschine.status'), 'running');
    assert.ok(
        a.logs.some(l => /Still running: energy meter \+20 Wh/.test(l)),
        'hidden log',
    );
    // silence from minute 35: end delay over at 40, waits for the next message
    await go(clock, t0 + 50 * MIN);
    assert.equal(st('waschmaschine.status'), 'running');
    await msg(t0 + 50 * MIN, 1.9, counter + 0.4);
    await flush();
    assert.equal(st('waschmaschine.status'), 'finished');
    const run = JSON.parse(st('waschmaschine.stats.historyJson')).at(-1);
    assert.equal(run.end, t0 + 35 * MIN);
    assert.equal(run.min, 34);
    assert.ok(Math.abs(run.kwh - 1.04) < 0.01, `kwh ${run.kwh}`); // counter 1020.5 Wh + start delay (30 s at 2000 W)
});

test('liveness query: plug silent 5 min during a run -> query value written (not the switch), repeats; not when idle or paused', async t => {
    const clock = useClock(t);
    const PG = 'hm-rpc.1.WM.5.STATE';
    const SW = 'hm-rpc.1.WM.2.STATE';
    const a = await start(baseConfig(), clock, ad => {
        Object.assign(ad.config.devices[0], { reachId: UR, pingId: PG, pingValue: 'false', switchId: SW });
        ad._putForeign(UR, { type: 'state', common: { type: 'boolean' } }, false);
        ad._putForeign(PG, { type: 'state', common: { type: 'boolean', write: true } }, false);
        ad._putForeign(SW, { type: 'state', common: { type: 'boolean' } }, true);
    });
    const pings = () => a.foreignWrites.filter(w => w.id === PG);
    const ticks = async to => {
        while (clock.t + MIN <= to) {
            await go(clock, clock.t + MIN);
            await a.tick();
        }
        await go(clock, to);
    };
    const feed = plug(a, clock);
    const t0 = clock.t;
    await ticks(t0 + 20 * MIN);
    assert.equal(pings().length, 0, 'idle: no query');
    await feed(t0 + 21 * MIN, 2000);
    await feed(t0 + 24 * MIN, 1990);
    await ticks(t0 + 28 * MIN);
    assert.equal(pings().length, 0, 'messages 4 min ago');
    await ticks(t0 + 29 * MIN + 1000);
    assert.equal(pings().length, 1, 'silent 5 min');
    assert.deepEqual([pings()[0].val, pings()[0].ack], [false, false]);
    await ticks(t0 + 33 * MIN);
    assert.equal(pings().length, 1, 'next query only 5 min later');
    await ticks(t0 + 34 * MIN + 1000);
    assert.equal(pings().length, 2);
    assert.ok(!a.foreignWrites.some(w => w.id === SW), 'never the switch');
    // relay off = pause: no queries
    await a.onStateChange(SW, { val: false, ts: clock.t, ack: true });
    await ticks(t0 + 60 * MIN);
    assert.equal(pings().length, 2, 'paused: no query');
    a.onUnload(() => {});
});

test('power saving: plug switched off after X min in status off, never in standby or during a run; re-check before switching', async t => {
    const clock = useClock(t);
    const OFF = 'hm-rpc.1.WM.3.STATE';
    const SW = 'hm-rpc.1.WM.2.STATE';
    const a = await start(baseConfig(), clock, ad => {
        Object.assign(ad.config.devices[0], { offId: OFF, offValue: 'false', offAfterMin: 20, switchId: SW, msgPlugOff: true });
        ad._putForeign(OFF, { type: 'state', common: { type: 'boolean', write: true } }, true);
        ad._putForeign(SW, { type: 'state', common: { type: 'boolean' } }, true);
    });
    const offs = () => a.foreignWrites.filter(w => w.id === OFF);
    const ticks = async to => {
        while (clock.t + MIN <= to) {
            await go(clock, clock.t + MIN);
            await a.tick();
        }
        await go(clock, to);
    };
    const feed = plug(a, clock);
    const t0 = clock.t;
    // standby (1.1 W >= 0.8 W): never
    await ticks(t0 + 40 * MIN);
    assert.equal(offs().length, 0, 'standby: not switched');
    // run: never
    await feed(t0 + 41 * MIN, 2000);
    await ticks(t0 + 90 * MIN);
    assert.equal(offs().length, 0, 'running: not switched');
    // end -> finished -> door closed, machine off (0.3 W)
    await feed(t0 + 91 * MIN, 2);
    await ticks(t0 + 110 * MIN);
    assert.equal(a.states.get(`${NS}.waschmaschine.status`)?.val, 'finished');
    await ticks(t0 + 150 * MIN);
    assert.equal(offs().length, 0, 'finished: not switched');
    await feed(t0 + 151 * MIN, 0.3);
    await ticks(t0 + 153 * MIN);
    assert.equal(a.states.get(`${NS}.waschmaschine.status`)?.val, 'off');
    // re-check: power rose without a message -> not switched, timer restarts
    await ticks(t0 + 165 * MIN);
    a._putForeign(P, null, 5);
    await ticks(t0 + 173 * MIN);
    assert.equal(offs().length, 0, 'power rose: not switched');
    a._putForeign(P, null, 0.3);
    await ticks(t0 + 192 * MIN);
    assert.equal(offs().length, 0, 'timer restarted');
    await ticks(t0 + 195 * MIN);
    assert.equal(offs().length, 1, '20 min off: switched');
    assert.deepEqual([offs()[0].val, offs()[0].ack], [false, false]);
    assert.ok(a.logs.some(l => /Plug switched off \(off for 20 min, power saving\)/.test(l)));
    assert.equal(a.states.get(`${NS}.waschmaschine.lastEvent`)?.val, 'plugOff');
    assert.ok(!a.foreignWrites.some(w => w.id === SW), 'never the actual-state datapoint');
    // relay reports off: no pause, no second write
    await a.onStateChange(SW, { val: false, ts: clock.t, ack: true });
    await feed(clock.t + 1000, 0);
    await ticks(t0 + 260 * MIN);
    assert.equal(offs().length, 1);
    assert.equal(a.states.get(`${NS}.waschmaschine.status`)?.val, 'off');
    // switched on again by the user: counts again from the start
    await a.onStateChange(SW, { val: true, ts: clock.t, ack: true });
    await ticks(t0 + 275 * MIN);
    assert.equal(offs().length, 1);
    await ticks(t0 + 285 * MIN);
    assert.equal(offs().length, 2);
    a.onUnload(() => {});
});

test('power saving: not during a learning run; same datapoint as the liveness query is refused', async t => {
    const clock = useClock(t);
    const OFF = 'hm-rpc.1.WM.3.STATE';
    const a = await start(baseConfig(), clock, ad => {
        Object.assign(ad.config.devices[0], { offId: OFF, offAfterMin: 5 });
        ad._putForeign(OFF, { type: 'state', common: { type: 'boolean', write: true } }, true);
    });
    const feed = plug(a, clock);
    await feed(clock.t + MIN, 0.2);
    await a.startLearn(a.findDevice('Waschmaschine'));
    for (let k = 0; k < 20; k++) {
        await go(clock, clock.t + MIN);
        await a.tick();
    }
    assert.ok(!a.foreignWrites.some(w => w.id === OFF), 'learning run: not switched');
    a.onUnload(() => {});

    const b = await start(baseConfig(), clock, ad => {
        Object.assign(ad.config.devices[0], { offId: OFF, pingId: OFF, offAfterMin: 5 });
        ad._putForeign(OFF, { type: 'state', common: { type: 'boolean', write: true } }, true);
    });
    assert.ok(b.logs.some(l => /Switch-off datapoint is the query datapoint/.test(l)));
    b.onUnload(() => {});
});

test('liveness query: same datapoint as the switch is refused', async t => {
    const clock = useClock(t);
    const SW = 'hm-rpc.1.WM.2.STATE';
    const a = await start(baseConfig(), clock, ad => {
        Object.assign(ad.config.devices[0], { pingId: SW, switchId: SW });
        ad._putForeign(SW, { type: 'state', common: { type: 'boolean' } }, true);
    });
    assert.ok(a.logs.some(l => /Query datapoint is the switch datapoint/.test(l)));
    const feed = plug(a, clock);
    await feed(clock.t + MIN, 2000);
    for (let k = 0; k < 20; k++) {
        await go(clock, clock.t + MIN);
        await a.tick();
    }
    assert.ok(!a.foreignWrites.some(w => w.id === SW));
    a.onUnload(() => {});
});

test('system language not German: English default texts, units, status, logs and datapoint names', async t => {
    const clock = new FakeClock();
    const realNow = Date.now;
    Date.now = () => clock.t;
    t.after(() => (Date.now = realNow));

    const a = await start(baseConfig(), clock, ad => ad._putForeign('system.config', { common: { language: 'fr' } }));
    const st = id => a.states.get(`${NS}.${id}`)?.val;
    const feed = plug(a, clock);
    await washCycle(a, clock, feed, clock.t);

    const speaks = a.foreignWrites.filter(w => w.id.startsWith('alexa2'));
    assert.equal(speaks[0].val, '40;Waschmaschine has started.');
    assert.match(speaks[2].val, /^40;Waschmaschine is finished\. Runtime 1 hour 19 minutes, consumption 0\.\d\d kilowatt-hours, cost \d+ centimes\.$/);
    assert.equal(st('waschmaschine.statusText'), 'Finished');
    const runName = a.objects.get(`${NS}.waschmaschine.running`).common.name;
    assert.equal(runName.en, 'Running');
    assert.equal(runName.de, 'Läuft');
    assert.equal(runName.fr, 'En marche');
    assert.ok(a.logs.some(l => /Start detected/.test(l)));
    assert.ok(!a.logs.some(l => /Start erkannt/.test(l)));
    assert.match(st('waschmaschine.stats.historyHtml'), /Completed/);
    require('../lib/i18n').setLanguage('de');
    a.onUnload(() => {});
});

test('foreign datapoints: values without ack are ignored, except from own scripts (0_userdata, javascript)', async t => {
    const clock = useClock(t);
    const a = await start(baseConfig(), clock);
    const st = id => a.states.get(`${NS}.${id}`)?.val;
    await a.onStateChange(P, { val: 1234, ts: clock.t, ack: false });
    assert.notEqual(st('waschmaschine.power'), 1234);
    await a.onStateChange(P, { val: 1234, ts: clock.t, ack: true });
    assert.equal(st('waschmaschine.power'), 1234);
    a.onUnload(() => {});

    const U = '0_userdata.0.washer.power';
    const b = await start(baseConfig(), clock, ad => {
        Object.assign(ad.config.devices[0], { powerId: U, energyId: '' });
        ad._putForeign(U, { type: 'state', common: { type: 'number', unit: 'W' } }, 0);
    });
    await b.onStateChange(U, { val: 777, ts: clock.t, ack: false });
    assert.equal(b.states.get(`${NS}.waschmaschine.power`)?.val, 777);
    b.onUnload(() => {});
});

test('timer delays from the settings stay within what setTimeout accepts', () => {
    const { clampDelay, MAX_DELAY_MS } = require('../lib/detector');
    assert.equal(clampDelay(1000 * 3_600_000), MAX_DELAY_MS);
    assert.equal(clampDelay(-5), 0);
    assert.equal(clampDelay(Number.NaN), 0);
    assert.equal(clampDelay(420_000), 420_000);
});

test('object ID of an appliance whose name has no usable characters is English', async t => {
    const clock = useClock(t);
    const a = await start(baseConfig(), clock, ad => (ad.config.devices[0].name = '洗衣机'));
    assert.ok(a.objects.has(`${NS}.appliance.status`));
    a.onUnload(() => {});
});

test('datapoint suggestions: alias power datapoint is followed to the Shelly, hint says when nothing fits', async t => {
    const clock = new FakeClock();
    const st = (role, type, unit, write, alias) => ({ type: 'state', common: { role, type, unit, write: !!write, ...(alias ? { alias: { id: alias } } : {}) } });
    const ap = 'alias.0.Haus.EG.Waschküche.Trockner.Power';
    const a = await start(baseConfig(), clock, x => {
        x._putForeign(ap, st('value.power', 'number', 'W', false, 'shelly.0.plug1.Relay0.Power'), 0);
        x._putForeign('alias.0.Haus.EG.Waschküche.Waschmaschine.Switch', st('switch', 'boolean', '', true, 'shelly.0.plug2.Relay0.Switch'));
        x._putForeign('alias.0.Haus.EG.Garage.Tortaster.Switch', st('switch', 'boolean', '', true));
        x._putForeign('shelly.0.plug1.Relay0.Power', st('value.power', 'number', 'W'), 0);
        x._putForeign('shelly.0.plug1.Relay0.Energy', st('value.power.consumption', 'number', 'Wh'), 0);
        x._putForeign('shelly.0.plug1.Relay0.Switch', st('switch', 'boolean', '', true), true);
        x._putForeign('shelly.0.plug1.online', st('indicator.reachable', 'boolean'), true);
        x._putForeign('javascript.0.Keller.Tumbler.Leistung', st('value.power', 'number', 'W'), 0);
        x._putForeign('javascript.0.Keller.Steckdose.Switch', st('switch', 'boolean', '', true), true);
    });
    t.after(() => a.onUnload(() => {}));
    const g = await a.guessDatapoints(ap);
    assert.equal(g.energyId.id, 'shelly.0.plug1.Relay0.Energy');
    assert.equal(g.switchId.id, 'shelly.0.plug1.Relay0.Switch'); // never the washer's or the garage's switch
    assert.equal(g.reachId.id, 'shelly.0.plug1.online');
    assert.match(await a.datapointHint({ field: 'switchId', powerId: ap, value: '' }), /^💡 gefunden: shelly\.0\.plug1\.Relay0\.Switch$/);
    // nothing next to the power datapoint: say so instead of guessing
    const none = await a.datapointHint({ field: 'switchId', powerId: 'javascript.0.Keller.Tumbler.Leistung', value: '' });
    assert.match(none, /^ℹ️ Beim Leistungs-Datenpunkt nichts Passendes gefunden, bitte von Hand wählen\. /);
    assert.deepEqual(await a.guessDatapoints('javascript.0.Keller.Tumbler.Leistung'), { energyId: null, switchId: null, reachId: null, pingId: null, offId: null });
});
