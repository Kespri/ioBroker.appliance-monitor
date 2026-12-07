'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const R = require('../lib/recipients');
const { Notifier } = require('../lib/notifier');

const row = (o = {}) => R.fullRow({ instance: 'x.0', ...o });

test('migrate: old single fields -> one row per configured service, old fields removed; runs once', () => {
    const old = {
        whatsappEnabled: true,
        whatsappInstance: 'whatsapp-cmb.0',
        whatsappPhone: '',
        telegramEnabled: false,
        telegramInstance: 'telegram.0',
        telegramUser: '',
        emailEnabled: false,
        emailInstance: 'email.0',
        emailTo: 'a@b.ch',
        discordEnabled: true,
        discordInstance: 'discord.0',
        discordUserId: '1',
        discordServerId: '22',
        discordChannelId: '33',
        // js-controller already added the empty tables from io-package
        whatsappRecipients: [],
        telegramRecipients: [],
        signalRecipients: [],
    };
    const m = R.migrate(old);
    assert.deepEqual(m.set.whatsappRecipients, [{ enabled: true, name: '', instance: 'whatsapp-cmb.0', to: '', devices: ['*'] }]);
    assert.deepEqual(m.set.telegramRecipients, []); // off and no recipient
    assert.deepEqual(m.set.emailRecipients, [{ enabled: true, name: '', instance: 'email.0', to: 'a@b.ch', devices: ['*'] }]); // off, but configured
    assert.equal(m.set.discordRecipients[0].to, '22/33');
    assert.equal(m.set.signalRecipients, undefined); // no old fields: untouched
    assert.deepEqual(m.remove.sort(), [
        'discordChannelId',
        'discordInstance',
        'discordServerId',
        'discordUserId',
        'emailInstance',
        'emailTo',
        'telegramInstance',
        'telegramUser',
        'whatsappInstance',
        'whatsappPhone',
    ]);
    // a filled table is kept, only the old fields go
    const kept = R.migrate({ whatsappInstance: 'x.0', whatsappRecipients: [R.fullRow({ instance: 'whatsapp-cmb.1' })] });
    assert.deepEqual(kept, { set: { whatsappRecipients: [{ ...R.fullRow({ instance: 'whatsapp-cmb.1' }), devices: ['*'] }] }, remove: ['whatsappInstance'] });
    // 0.11.0 rows with text filter -> list
    const text = R.migrate({
        whatsappRecipients: [
            { enabled: true, name: '', instance: 'w.0', to: '', devices: '' },
            { instance: 'w.1', devices: 'Tumbler, Waschmaschine' },
        ],
    });
    assert.deepEqual(text, {
        set: {
            whatsappRecipients: [
                { enabled: true, name: '', instance: 'w.0', to: '', devices: ['*'] },
                { instance: 'w.1', devices: ['Tumbler', 'Waschmaschine'] },
            ],
        },
        remove: [],
    });
    assert.equal(R.migrate({ whatsappRecipients: [{ instance: 'w.0', devices: ['*'] }] }), null);
    // 0.12.2: empty selection -> "Alle"
    assert.deepEqual(R.migrate({ whatsappRecipients: [{ instance: 'w.0', devices: [] }] }).set.whatsappRecipients[0].devices, ['*']);
    // nothing old left
    assert.equal(R.migrate({ whatsappRecipients: [] }), null);
});

test('payload per service', () => {
    const m = { text: 'T', title: 'Tumbler', event: 'end', cfg: { pushoverSound: 'magic' } };
    assert.deepEqual(R.payload('whatsapp', row({ to: '+41 79' }), m), { text: 'T', phone: '+41 79' });
    assert.deepEqual(R.payload('whatsapp', row(), m), { text: 'T' });
    assert.deepEqual(R.payload('telegram', row({ to: 'Anna, Ben' }), m), { text: 'T', user: 'Anna, Ben' });
    assert.deepEqual(R.payload('telegram', row({ to: '-1001234' }), m), { text: 'T', chatId: '-1001234' });
    assert.deepEqual(R.payload('telegram', row(), m), { text: 'T' });
    assert.deepEqual(R.payload('email', row({ to: 'a@b.ch' }), m), { text: 'T', subject: 'Tumbler', to: 'a@b.ch' });
    assert.deepEqual(R.payload('pushover', row({ to: 'iphone' }), { ...m, event: 'abort' }), { message: 'T', title: 'Tumbler', sound: 'magic', device: 'iphone', priority: 1 });
    assert.equal(R.payload('matrix', row(), m), 'T');
    assert.deepEqual(R.payload('discord', row({ to: '22 / 33' }), m), { content: 'T', serverId: '22', channelId: '33' });
    assert.deepEqual(R.payload('discord', row({ to: '1' }), m), { content: 'T', userId: '1' });
});

test('device filter, rowsFor, unknown devices', () => {
    assert.equal(R.forDevice('', 'Tumbler'), true);
    assert.equal(R.forDevice('tumbler; Geschirrspüler', 'Tumbler'), true);
    assert.equal(R.forDevice('Waschmaschine', 'Tumbler'), false);
    assert.equal(R.forDevice(['Waschmaschine', 'Tumbler'], 'tumbler'), true); // multiple select
    assert.equal(R.forDevice([], 'Tumbler'), true);
    assert.equal(R.forDevice([''], 'Tumbler'), true);
    assert.equal(R.forDevice(['*'], 'Tumbler'), true); // "Alle"
    assert.equal(R.forDevice(['*', 'Waschmaschine'], 'Tumbler'), true); // "Alle" wins
    assert.deepEqual(R.unknownDevices({ whatsappRecipients: [row({ devices: ['*'] })] }, ['Tumbler']), []);
    assert.deepEqual(R.deviceList(' a, b ;'), ['a', 'b']);
    const cfg = {
        whatsappEnabled: true,
        whatsappRecipients: [row({ instance: 'w.0' }), row({ instance: 'w.1', devices: 'Tumbler' }), row({ instance: 'w.2', enabled: false }), row({ instance: '' })],
        signalEnabled: false,
        signalRecipients: [row({ instance: 's.0' })],
    };
    assert.deepEqual(
        R.rowsFor(cfg, 'whatsapp', 'Waschmaschine').map(r => r.instance),
        ['w.0'],
    );
    assert.deepEqual(
        R.rowsFor(cfg, 'whatsapp', 'Tumbler').map(r => r.instance),
        ['w.0', 'w.1'],
    );
    assert.deepEqual(R.rowsFor(cfg, 'signal', 'Tumbler'), []); // service off
    assert.deepEqual(R.unknownDevices(cfg, ['Waschmaschine']), ['WhatsApp: Gerät "Tumbler" gibt es nicht']);
});

test('notifier: one message per recipient row, filtered by device, labels with names', async () => {
    const sent = [];
    const adapter = {
        config: {
            whatsappEnabled: true,
            whatsappRecipients: [row({ name: 'Ich', instance: 'whatsapp-cmb.0' }), row({ name: 'Anna', instance: 'whatsapp-cmb.1', devices: 'Tumbler' })],
            emailEnabled: true,
            emailRecipients: [row({ instance: 'email.0', to: 'a@b.ch' }), row({ instance: 'email.0', to: 'c@d.ch' })],
        },
        log: { info() {}, warn() {}, debug() {} },
        sendTo: (instance, command, message) => sent.push({ instance, command, message }),
        getForeignObjectAsync: async () => ({ common: { enabled: true } }),
    };
    const n = new Notifier(adapter);
    const used = await n.message('fertig', 'Waschmaschine', 'end', { device: 'Waschmaschine' });
    assert.deepEqual(used, ['WhatsApp Ich', 'E-Mail a@b.ch', 'E-Mail c@d.ch']);
    assert.deepEqual(
        sent.map(s => [s.instance, s.message.to || '']),
        [
            ['whatsapp-cmb.0', ''],
            ['email.0', 'a@b.ch'],
            ['email.0', 'c@d.ch'],
        ],
    );
    sent.length = 0;
    await n.message('fertig', 'Tumbler', 'end', { device: 'Tumbler' });
    assert.deepEqual(
        sent.map(s => s.instance),
        ['whatsapp-cmb.0', 'whatsapp-cmb.1', 'email.0', 'email.0'],
    );
    assert.deepEqual(n._messageInstances(), [
        [true, 'whatsapp-cmb.0'],
        [true, 'whatsapp-cmb.1'],
        [true, 'email.0'],
    ]);
});

test('pushover: time to live per event, not for emergency (priority 2)', () => {
    const cfg = { pushoverTtlStart: '7200', pushoverTtlEnd: 3600, pushoverPrioEnd: 2, pushoverTtlReminder: '', pushoverTtlSoon: 'x' };
    assert.equal(R.pushoverOptions(cfg, 'start').ttl, 7200);
    assert.equal(R.pushoverOptions(cfg, 'end').ttl, 0);
    assert.equal(R.pushoverOptions(cfg, 'reminder').ttl, 0);
    assert.equal(R.pushoverOptions(cfg, 'soon').ttl, 0);
    assert.deepEqual(R.payload('pushover', row(), { text: 'T', title: 'W', event: 'start', cfg }), { message: 'T', title: 'W', priority: 0, ttl: 7200 });
});

test('pushover: priority and sound per event, emergency with retry/expire', () => {
    const cfg = { pushoverSound: 'pushover', pushoverSoundEnd: 'magic', pushoverPrioEnd: '2', pushoverPrioStart: '-1', pushoverRetry: '10', pushoverExpire: '99999' };
    assert.deepEqual(R.pushoverOptions(cfg, 'end'), { priority: 2, sound: 'magic', retry: 30, expire: 10800, ttl: 0 });
    assert.deepEqual(R.pushoverOptions(cfg, 'start'), { priority: -1, sound: 'pushover', retry: 30, expire: 10800, ttl: 0 });
    assert.equal(R.pushoverOptions({}, 'abort').priority, 1); // default as before
    assert.equal(R.pushoverOptions({ pushoverPrioAbort: '' }, 'abort').priority, 1);
    assert.equal(R.pushoverOptions({ pushoverPrioSoon: 5 }, 'soon').priority, 2);
    assert.deepEqual(R.payload('pushover', row(), { text: 'T', title: 'W', event: 'end', cfg }), { message: 'T', title: 'W', sound: 'magic', priority: 2, retry: 30, expire: 10800 });
    assert.deepEqual(R.payload('pushover', row(), { text: 'T', title: 'W', event: 'reminder', cfg: {} }), { message: 'T', title: 'W', priority: 0 });
});

test('0.16.0: general values; per event only with "Erweiterte Einstellungen"; abort at least 1', () => {
    const base = { pushoverPriority: -1, pushoverSound: 'magic', pushoverTtl: 3600, pushoverPrioReminder: 1, pushoverSoundReminder: 'siren', pushoverTtlReminder: '' };
    // checkbox off: event fields are ignored
    const off = { ...base, pushoverPerEvent: false };
    assert.deepEqual(R.pushoverOptions(off, 'reminder'), { priority: -1, sound: 'magic', retry: 60, expire: 3600, ttl: 3600 });
    assert.equal(R.pushoverOptions(off, 'abort').priority, 1);
    // checkbox on: set fields win, empty = general
    const on = { ...base, pushoverPerEvent: true, pushoverPrioAbort: 0 };
    assert.deepEqual(R.pushoverOptions(on, 'reminder'), { priority: 1, sound: 'siren', retry: 60, expire: 3600, ttl: 3600 });
    assert.equal(R.pushoverOptions(on, 'start').priority, -1);
    assert.equal(R.pushoverOptions(on, 'abort').priority, 0); // own value
    assert.equal(R.pushoverOptions({ ...on, pushoverPriority: 2, pushoverPrioStart: '' }, 'start').ttl, 0); // emergency: no ttl
    // pushsafer / ntfy
    const ps = { pushsaferPriority: '1', pushsaferPrioEnd: '2', ntfyPriority: '3', ntfyPrioEnd: '5' };
    const row = { enabled: true, name: '', instance: 'x.0', to: '', devices: ['*'] };
    assert.equal(R.payload('pushsafer', row, { text: 'T', title: 'W', event: 'end', cfg: { ...ps, pushsaferPerEvent: false } }).priority, '1');
    assert.equal(R.payload('pushsafer', row, { text: 'T', title: 'W', event: 'end', cfg: { ...ps, pushsaferPerEvent: true } }).priority, '2');
    assert.equal(R.payload('ntfy', row, { text: 'T', title: 'W', event: 'end', cfg: { ...ps, ntfyPerEvent: false } }).priority, '3');
    assert.equal(R.payload('ntfy', row, { text: 'T', title: 'W', event: 'end', cfg: { ...ps, ntfyPerEvent: true } }).priority, '5');
});

test('0.16.0 migration: checkbox only where something was changed per event, old defaults become "as general", runs once', () => {
    const old = {
        pushoverPrioStart: 0,
        pushoverPrioAbort: 1,
        pushoverPrioEnd: 0,
        pushoverSoundEnd: '',
        pushoverTtlStart: 0,
        pushoverTtlEnd: 0,
        pushsaferPriority: '',
        pushsaferPrioEnd: '',
        ntfyPriority: '3',
        ntfyPrioReminder: '5',
    };
    const set = R.migrateEventOptions(old);
    assert.equal(set.pushoverPriority, 0);
    assert.equal(set.pushoverTtl, 0);
    assert.equal(set.pushoverPerEvent, false);
    assert.equal(set.pushoverPrioStart, '');
    assert.equal(set.pushoverPrioAbort, '');
    assert.equal(set.pushoverTtlStart, '');
    assert.equal(set.pushsaferPerEvent, false);
    assert.equal(set.ntfyPerEvent, true);
    // same behaviour before and after
    const after = { ...old, ...set };
    for (const e of R.PUSHOVER_EVENTS) {
        assert.deepEqual(R.pushoverOptions(after, e), R.pushoverOptions({ ...old, pushoverPerEvent: true }, e), e);
    }
    // customised pushover (reminder priority 1, sound on end) -> checkbox on, behaviour unchanged
    const custom = { ...old, pushoverPrioReminder: 1, pushoverSoundEnd: 'magic' };
    const set2 = R.migrateEventOptions(custom);
    assert.equal(set2.pushoverPerEvent, true);
    for (const e of R.PUSHOVER_EVENTS) {
        assert.deepEqual(R.pushoverOptions({ ...custom, ...set2 }, e), R.pushoverOptions({ ...custom, pushoverPerEvent: true }, e), e);
    }
    assert.equal(R.migrateEventOptions({ ...after }), null);
});
