'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const T = require('../lib/texts');
const { echoActive, alexaStateId } = require('../lib/notifier');

test('formatDuration', () => {
    assert.equal(T.formatDuration(20_000), 'weniger als 1 Minute');
    assert.equal(T.formatDuration(60_000), '1 Minute');
    assert.equal(T.formatDuration(45 * 60_000), '45 Minuten');
    assert.equal(T.formatDuration(60 * 60_000), '1 Stunde');
    assert.equal(T.formatDuration(125 * 60_000), '2 Stunden 5 Minuten');
    assert.equal(T.formatDurationShort(125 * 60_000), '2:05 h');
});

test('formatEnergy / formatCost', () => {
    assert.equal(T.formatEnergy(50), '50 Wattstunden');
    assert.equal(T.formatEnergy(850), '0,85 Kilowattstunden');
    assert.equal(T.formatEnergy(1234), '1,23 Kilowattstunden');
    assert.equal(T.formatCost(0.214, 'CHF'), '21 Rappen');
    assert.equal(T.formatCost(1.5, 'CHF'), '1,50 Franken');
    assert.equal(T.formatCost(0.3, 'EUR'), '30 Cent');
});

test('render removes unknown placeholders and stray spaces', () => {
    assert.equal(T.render('{name} ist fertig. Kosten {cost}.', { name: 'Tumbler', cost: '' }), 'Tumbler ist fertig. Kosten.');
    assert.equal(T.render('{name} {unknown} läuft', { name: 'A' }), 'A läuft');
});

test('quiet window across midnight', () => {
    const at = (h, m) => new Date(2026, 11, 4, h, m);
    assert.equal(T.inTimeWindow('22:00', '07:00', at(23, 0)), true);
    assert.equal(T.inTimeWindow('22:00', '07:00', at(6, 59)), true);
    assert.equal(T.inTimeWindow('22:00', '07:00', at(7, 0)), false);
    assert.equal(T.inTimeWindow('22:00', '07:00', at(12, 0)), false);
    assert.equal(T.inTimeWindow('', '07:00', at(3, 0)), false);
});

test('echo active window (00:00-23:59 = always, to inclusive)', () => {
    const at = (h, m) => new Date(2026, 11, 4, h, m);
    assert.equal(echoActive('00:00', '23:59', at(23, 59)), true);
    assert.equal(echoActive('', '', at(3, 0)), true);
    assert.equal(echoActive('08:00', '20:00', at(20, 0)), true);
    assert.equal(echoActive('08:00', '20:00', at(20, 1)), false);
    assert.equal(echoActive('08:00', '20:00', at(7, 59)), false);
});

test('alexa state id normalisation', () => {
    assert.equal(alexaStateId('alexa2.0.Echo-Devices.G1', false), 'alexa2.0.Echo-Devices.G1.Commands.speak');
    assert.equal(alexaStateId('alexa2.0.Echo-Devices.G1.Commands.speak', true), 'alexa2.0.Echo-Devices.G1.Commands.announcement');
});

test('formatter: Italian words, joiner, decimal point, currency words, 12h time, date format', () => {
    const f = T.createFormatter({
        hourOne: '{n} ora',
        hourMany: '{n} ore',
        minuteOne: '{n} minuto',
        minuteMany: '{n} minuti',
        joiner: ' e ',
        lessThanMinute: 'meno di un minuto',
        shortMin: '{m} min',
        shortHours: '{h}h{mm}',
        wh: '{n} wattora',
        kwh: '{n} chilowattora',
        decimal: '.',
        currency: 'EUR',
        costMain: '{n} euro',
        costSub: '{n} centesimi',
        timeFormat: '12h',
        dateFormat: 'DD/MM/YYYY',
    });
    assert.equal(f.duration(65 * 60_000), '1 ora e 5 minuti');
    assert.equal(f.duration(125 * 60_000), '2 ore e 5 minuti');
    assert.equal(f.duration(60_000), '1 minuto');
    assert.equal(f.duration(10_000), 'meno di un minuto');
    assert.equal(f.durationShort(125 * 60_000), '2h05');
    assert.equal(f.energy(1234), '1.23 chilowattora');
    assert.equal(f.energy(40), '40 wattora');
    assert.equal(f.cost(0.22), '22 centesimi');
    assert.equal(f.cost(1.5), '1.50 euro');
    assert.equal(f.time(new Date(2026, 11, 4, 14, 5).getTime()), '2:05 PM');
    assert.equal(f.time(new Date(2026, 11, 4, 0, 7).getTime()), '12:07 AM');
    assert.equal(f.date(new Date(2026, 11, 4, 14, 5).getTime()), '04/12/2026');
});

test('formatter: empty overrides keep German defaults, "-" disables the sub unit', () => {
    const f = T.createFormatter({ hourOne: '', joiner: '', currency: 'CHF', costSub: '-', timeFormat: '' });
    assert.equal(f.duration(61 * 60_000), '1 Stunde 1 Minute');
    assert.equal(f.cost(0.22), '0,22 Franken');
    assert.equal(f.time(new Date(2026, 11, 4, 14, 5).getTime()), '14:05');
    assert.equal(f.date(new Date(2026, 11, 4).getTime()), '04.12.');
    assert.equal(T.createFormatter({ currency: 'NOK' }).cost(2), '2,00 NOK');
});

test('presets: text fallback device > global, message falls back to speech', () => {
    const { resolveDevice } = require('../lib/presets');
    const g = { endText: 'G-Ende', msgEndText: 'G-Msg-Ende', startText: 'G-Start' };
    const a = resolveDevice({ type: 'washer' }, g);
    assert.equal(a.endText, 'G-Ende');
    assert.equal(a.msgEndText, 'G-Msg-Ende');
    assert.equal(a.startText, 'G-Start');
    assert.equal(a.msgStartText, 'G-Start');
    assert.match(a.abortText, /abgebrochen/);
    assert.equal(a.msgAbortText, a.abortText);
    const b = resolveDevice({ type: 'washer', endText: 'D-Ende' }, g);
    assert.equal(b.endText, 'D-Ende');
    assert.equal(b.msgEndText, 'D-Ende', 'device speech text beats the global message text');
    const c = resolveDevice({ type: 'washer', endText: 'D-Ende', msgEndText: 'D-Msg' }, g);
    assert.equal(c.msgEndText, 'D-Msg');
});

test('currency: signs from the system settings, empty = no unit', () => {
    assert.equal(T.createFormatter({ currency: '€' }).cost(1.5), '1,50 Euro');
    assert.equal(T.createFormatter({ currency: '€' }).words.currency, '€');
    assert.equal(T.createFormatter({ currency: 'Fr.' }).cost(0.3), '30 Rappen');
    assert.equal(T.createFormatter({ currency: 'chf' }).cost(2), '2,00 Franken');
    assert.equal(T.createFormatter({ currency: '' }).cost(1.5), '1,50');
    assert.equal(T.createFormatter({}).cost(0.2), '0,20');
    assert.equal(T.currencyCode('$'), 'USD');
});
