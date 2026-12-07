'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const D = require('../lib/datapoints');

const st = (role, type, unit, write) => ({ type: 'state', common: { role, type, unit, write: !!write } });

test('datapoints: Homematic IP plug (HmIP-PSM) – counter in the power channel, real relay state, UNREACH', () => {
    const p = 'hm-rpc.1.ABC.6.POWER';
    const objs = {
        'hm-rpc.1.ABC.0.UNREACH': st('indicator.unreach', 'boolean'),
        'hm-rpc.1.ABC.0.CONFIG_PENDING': st('indicator', 'boolean'),
        'hm-rpc.1.ABC.1.PRESS_SHORT': st('button', 'boolean', '', true),
        'hm-rpc.1.ABC.2.STATE': st('state', 'boolean'),
        'hm-rpc.1.ABC.3.STATE': st('switch', 'boolean', '', true),
        'hm-rpc.1.ABC.4.STATE': st('switch', 'boolean', '', true),
        'hm-rpc.1.ABC.6.POWER': st('value.power', 'number', 'W'),
        'hm-rpc.1.ABC.6.ENERGY_COUNTER': st('value.power.consumption', 'number', 'Wh'),
        'hm-rpc.1.ABC.6.CURRENT': st('value.current', 'number', 'mA'),
    };
    assert.equal(D.devicePrefix(p), 'hm-rpc.1.ABC');
    const g = D.guess(p, objs);
    assert.equal(g.energyId.id, 'hm-rpc.1.ABC.6.ENERGY_COUNTER');
    assert.equal(g.switchId.id, 'hm-rpc.1.ABC.2.STATE');
    assert.deepEqual(g.switchId.more, ['hm-rpc.1.ABC.3.STATE', 'hm-rpc.1.ABC.4.STATE']);
    assert.equal(g.reachId.id, 'hm-rpc.1.ABC.0.UNREACH');
    // liveness query: highest virtual channel (>= 4) above the read-only status channel
    assert.equal(g.pingId.id, 'hm-rpc.1.ABC.4.STATE');
    assert.equal(D.APPLY_ALL.includes('pingId'), false);
    // power saving: virtual channel 3, never the read-only actual state
    assert.equal(g.offId.id, 'hm-rpc.1.ABC.3.STATE');
    assert.equal(D.APPLY_ALL.includes('offId'), false);
});

test('datapoints: liveness query never proposes a real relay of a classic multi-switch', () => {
    const g = D.guess('hm-rpc.0.XYZ.5.POWER', {
        'hm-rpc.0.XYZ.1.STATE': st('switch', 'boolean', '', true),
        'hm-rpc.0.XYZ.2.STATE': st('switch', 'boolean', '', true),
        'hm-rpc.0.XYZ.3.STATE': st('switch', 'boolean', '', true),
        'hm-rpc.0.XYZ.4.STATE': st('switch', 'boolean', '', true),
        'hm-rpc.0.XYZ.5.POWER': st('value.power', 'number', 'W'),
    });
    assert.equal(g.pingId, null);
});

test('datapoints: Shelly and Tasmota; plug without counter/switch -> no suggestion', () => {
    const sh = D.guess('shelly.0.plug1.Relay0.Power', {
        'shelly.0.plug1.Relay0.Power': st('value.power', 'number', 'W'),
        'shelly.0.plug1.Relay0.Energy': st('value.power.consumption', 'number', 'Wh'),
        'shelly.0.plug1.Relay0.Switch': st('switch', 'boolean', '', true),
        'shelly.0.plug1.online': st('indicator.reachable', 'boolean'),
    });
    assert.equal(sh.energyId.id, 'shelly.0.plug1.Relay0.Energy');
    assert.equal(sh.switchId.id, 'shelly.0.plug1.Relay0.Switch');
    assert.equal(sh.reachId.id, 'shelly.0.plug1.online');
    assert.equal(sh.offId.id, 'shelly.0.plug1.Relay0.Switch');

    const ta = D.guess('sonoff.0.wm.ENERGY_Power', {
        'sonoff.0.wm.ENERGY_Power': st('value.power', 'number', 'W'),
        'sonoff.0.wm.ENERGY_Total': st('value.power.consumption', 'number', 'kWh'),
        'sonoff.0.wm.ENERGY_Today': st('value.power.consumption', 'number', 'kWh'),
        'sonoff.0.wm.POWER': st('switch', 'boolean', '', true),
        'sonoff.0.wm.alive': st('indicator.reachable', 'boolean'),
    });
    assert.equal(ta.energyId.id, 'sonoff.0.wm.ENERGY_Total');
    assert.equal(ta.switchId.id, 'sonoff.0.wm.POWER');
    assert.equal(ta.reachId.id, 'sonoff.0.wm.alive');

    const bare = D.guess('zigbee.0.abc.load_power', { 'zigbee.0.abc.load_power': st('value.power', 'number', 'W') });
    assert.deepEqual(bare, { energyId: null, switchId: null, reachId: null, pingId: null, offId: null });
    assert.equal(D.devicePrefix('x.0'), '');
    assert.equal(D.clean('undefined'), '');
});
