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

test('datapoints: deep alias structure – only next to the power datapoint, never the garage button', () => {
    const house = 'alias.0.Drassburg.Erdgeschoss';
    const p = `${house}.Waschküche.Trockner.Power`;
    const objs = {
        [p]: st('value.power', 'number', 'W'),
        [`${house}.Waschküche.Trockner.Energy`]: st('value.power.consumption', 'number', 'Wh'),
        [`${house}.Waschküche.Waschmaschine.Power`]: st('value.power', 'number', 'W'),
        [`${house}.Waschküche.Waschmaschine.Switch`]: st('switch', 'boolean', '', true),
        [`${house}.Waschküche.Waschmaschine.online`]: st('indicator.reachable', 'boolean'),
        [`${house}.Waschküche.Schalter-Trockner.State`]: st('switch', 'boolean', '', true),
        [`${house}.Garage.Tortaster.Switch`]: st('switch', 'boolean', '', true),
        [`${house}.Garage.Tortaster.online`]: st('indicator.reachable', 'boolean'),
    };
    // level 0 = the dryer folder, level 1 = the laundry room with the device name required, never the floor
    assert.deepEqual(D.levels(p), [
        { prefix: `${house}.Waschküche.Trockner`, need: null },
        { prefix: `${house}.Waschküche`, need: ['trockner'] },
    ]);
    assert.equal(D.devicePrefix(p), `${house}.Waschküche`);
    const g = D.guess(p, objs);
    assert.equal(g.energyId.id, `${house}.Waschküche.Trockner.Energy`);
    assert.equal(g.switchId.id, `${house}.Waschküche.Schalter-Trockner.State`);
    assert.deepEqual(g.switchId.more, []);
    assert.equal(g.reachId, null); // the washer's and the garage's "online" are not the dryer's
    assert.equal(g.offId.id, `${house}.Waschküche.Schalter-Trockner.State`);

    // no device word anywhere: nothing instead of a guess
    const lonely = D.guess('javascript.0.Haus.EG.Keller.Tumbler.Leistung', {
        'javascript.0.Haus.EG.Keller.Tumbler.Leistung': st('value.power', 'number', 'W'),
        'javascript.0.Haus.EG.Keller.Steckdose.Switch': st('switch', 'boolean', '', true),
        'javascript.0.Haus.EG.Keller.Steckdose.Energy': st('value.power.consumption', 'number', 'kWh'),
    });
    assert.deepEqual(lonely, { energyId: null, switchId: null, reachId: null, pingId: null, offId: null });

    // flat room folder: the device word in the power name decides between two plugs
    const flat = D.guess('0_userdata.0.Waschküche.Trockner_Power', {
        '0_userdata.0.Waschküche.Trockner_Power': st('value.power', 'number', 'W'),
        '0_userdata.0.Waschküche.Trockner_Energy': st('value.power.consumption', 'number', 'kWh'),
        '0_userdata.0.Waschküche.Waschmaschine_Energy': st('value.power.consumption', 'number', 'kWh'),
        '0_userdata.0.Waschküche.Waschmaschine_Switch': st('switch', 'boolean', '', true),
        '0_userdata.0.Waschküche.Trockner_Switch': st('switch', 'boolean', '', true),
    });
    assert.equal(flat.energyId.id, '0_userdata.0.Waschküche.Trockner_Energy');
    assert.equal(flat.switchId.id, '0_userdata.0.Waschküche.Trockner_Switch');

    // adapter.instance.state: no device folder at all
    assert.deepEqual(D.levels('x.0.power'), []);
});

test('datapoints: alias target – found real datapoints are mapped back to aliases where one exists', () => {
    const al = (role, type, unit, write, target) => ({ type: 'state', common: { role, type, unit, write: !!write, alias: { id: target } } });
    const p = 'alias.0.Haus.Waschküche.Trockner.Power';
    const aliasObjs = {
        [p]: al('value.power', 'number', 'W', false, 'shelly.0.plug1.Relay0.Power'),
        'alias.0.Haus.Waschküche.Trockner.Schalter': al('switch', 'boolean', '', true, { read: 'shelly.0.plug1.Relay0.Switch', write: 'shelly.0.plug1.Relay0.Switch' }),
    };
    const shelly = {
        'shelly.0.plug1.Relay0.Power': st('value.power', 'number', 'W'),
        'shelly.0.plug1.Relay0.Energy': st('value.power.consumption', 'number', 'Wh'),
        'shelly.0.plug1.Relay0.Switch': st('switch', 'boolean', '', true),
        'shelly.0.plug1.online': st('indicator.reachable', 'boolean'),
    };
    assert.equal(D.aliasTarget(aliasObjs[p]), 'shelly.0.plug1.Relay0.Power');
    assert.equal(D.aliasTarget(aliasObjs['alias.0.Haus.Waschküche.Trockner.Schalter']), 'shelly.0.plug1.Relay0.Switch');
    assert.equal(D.aliasTarget(st('value.power', 'number', 'W')), '');
    const g = D.guess(p, aliasObjs); // the alias folder holds only power and switch
    assert.equal(g.switchId.id, 'alias.0.Haus.Waschküche.Trockner.Schalter');
    assert.equal(g.energyId, null);
    const m = D.mergeAlias(g, D.guess('shelly.0.plug1.Relay0.Power', shelly), aliasObjs);
    assert.equal(m.switchId.id, 'alias.0.Haus.Waschküche.Trockner.Schalter'); // alias side wins
    assert.equal(m.energyId.id, 'shelly.0.plug1.Relay0.Energy'); // no alias for it: the real id
    assert.equal(m.reachId.id, 'shelly.0.plug1.online');
    assert.equal(m.offId.id, 'alias.0.Haus.Waschküche.Trockner.Schalter'); // mapped back
});
