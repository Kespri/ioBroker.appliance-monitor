'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const F = require('../lib/format');
const R = require('../lib/recipients');

const msg = {
    text: '*Waschmaschine* ist fertig <3',
    device: 'Waschmaschine',
    event: 'end',
    details: [
        ['Laufzeit', '1 Std. 19 Min.'],
        ['Kosten', '0.22 CHF'],
    ],
};
const cfg = { msgHeader: '🏠 *Zuhause*', msgHeaderLine: true, msgEmoji: true, emailHtml: true };

test('plain and speakable: no stars, speech without emojis', () => {
    assert.equal(F.plain('*a* und *b c*'), 'a und b c');
    assert.equal(F.plain('2 * 3 = 6'), '2 * 3 = 6');
    assert.equal(F.speakable('✅ *Waschmaschine* ist fertig 🧺'), 'Waschmaschine ist fertig');
    assert.equal(F.speakable('⏸️ Pause ⚠️ jetzt'), 'Pause jetzt');
});

test('emoji per event: default, own value, empty = none, all off', () => {
    assert.equal(F.emojiFor({}, 'end'), '✅');
    assert.equal(F.emojiFor({ emojiEnd: '🧺' }, 'end'), '🧺');
    assert.equal(F.emojiFor({ emojiEnd: '' }, 'end'), '');
    assert.equal(F.emojiFor({ msgEmoji: false }, 'end'), '');
    assert.equal(F.emojiFor({}, undefined), '');
    // own text already starts with an emoji: no second one
    assert.equal(F.compose('whatsapp', { ...msg, text: '🎉 fertig' }, {}).text, '🎉 fertig');
});

test('compose per service', () => {
    assert.equal(F.compose('whatsapp', msg, cfg).text, `🏠 *Zuhause*\n${F.LINE}\n✅ *Waschmaschine* ist fertig <3`);
    assert.equal(F.compose('whatsapp', msg, { ...cfg, msgHeaderLine: false }).text, '🏠 *Zuhause*\n✅ *Waschmaschine* ist fertig <3');
    assert.equal(F.compose('whatsapp', msg, {}).text, '✅ *Waschmaschine* ist fertig <3'); // no header
    assert.equal(F.compose('signal', msg, cfg).text, `🏠 Zuhause\n${F.LINE}\n✅ Waschmaschine ist fertig <3`);
    assert.equal(F.compose('matrix', msg, { msgEmoji: false }).text, 'Waschmaschine ist fertig <3');
    const tg = F.compose('telegram', msg, cfg);
    assert.equal(tg.parseMode, 'HTML');
    assert.equal(tg.text, `<b>🏠 Zuhause</b>\n${F.LINE}\n✅ <b>Waschmaschine</b> ist fertig &lt;3`);
    const po = F.compose('pushover', msg, cfg);
    assert.deepEqual(po, { title: '🏠 Zuhause – Waschmaschine', text: '✅ <b>Waschmaschine</b> ist fertig &lt;3', pushoverHtml: true });
    assert.equal(F.compose('pushover', msg, {}).title, 'Waschmaschine');
    assert.equal(F.compose('discord', msg, cfg).text, '## 🏠 Zuhause\n✅ **Waschmaschine** ist fertig <3');
    assert.equal(F.compose('whatsapp', { ...msg, device: 'Tumbler' }, { msgHeader: '{name}' }).text, 'Tumbler\n---------------\n✅ *Waschmaschine* ist fertig <3');
});

test('e-mail: subject, plain text with details, HTML with table; HTML can be switched off', () => {
    const e = F.compose('email', msg, cfg);
    assert.equal(e.title, '✅ 🏠 Zuhause – Waschmaschine');
    assert.equal(e.text, `🏠 Zuhause\n${F.LINE}\n✅ Waschmaschine ist fertig <3\nLaufzeit: 1 Std. 19 Min.\nKosten: 0.22 CHF`);
    assert.match(e.html, /<h2[^>]*>🏠 Zuhause<\/h2>/);
    assert.match(e.html, /<hr/);
    assert.match(e.html, /✅ <b>Waschmaschine<\/b> ist fertig &lt;3/);
    assert.match(e.html, /<td[^>]*>Laufzeit<\/td><td[^>]*><b>1 Std. 19 Min.<\/b><\/td>/);
    const off = F.compose('email', msg, { ...cfg, emailHtml: false });
    assert.equal(off.html, undefined);
    // payload carries the parts
    const p = R.payload('email', R.fullRow({ instance: 'email.0', to: 'a@b.ch' }), e);
    assert.deepEqual(Object.keys(p).sort(), ['html', 'subject', 'text', 'to']);
    assert.equal(R.payload('telegram', R.fullRow({ instance: 't.0' }), tgParts()).parse_mode, 'HTML');
    assert.equal(R.payload('pushover', R.fullRow({ instance: 'p.0' }), { ...F.compose('pushover', msg, cfg), event: 'end', cfg: {} }).html, 1);
});

/** @returns {any} telegram parts */
function tgParts() {
    return F.compose('telegram', msg, cfg);
}

test('pushsafer: plain text, header in title, sound/priority as text, device', () => {
    const f = F.compose('pushsafer', msg, cfg);
    assert.deepEqual(f, { title: '🏠 Zuhause – Waschmaschine', text: '✅ Waschmaschine ist fertig <3' });
    const row = R.fullRow({ instance: 'pushsafer.0', to: 'gs12' });
    const c = { pushsaferSound: '5', pushsaferPriority: '0', pushsaferPrioAbort: '2' };
    assert.deepEqual(R.payload('pushsafer', row, { ...f, event: 'end', cfg: c }), { message: f.text, title: f.title, device: 'gs12', sound: '5', priority: '0' });
    assert.equal(R.payload('pushsafer', row, { ...f, event: 'abort', cfg: c }).priority, '2');
    // empty = settings of the instance
    assert.deepEqual(R.payload('pushsafer', R.fullRow({ instance: 'pushsafer.0' }), { ...f, event: 'end', cfg: {} }), { message: f.text, title: f.title });
});

test('ntfy: markdown, topic per row, priority, title header-safe', () => {
    const f = F.compose('ntfy', msg, cfg);
    assert.equal(f.text, '✅ **Waschmaschine** ist fertig <3');
    assert.equal(f.markdown, true);
    const p = R.payload('ntfy', R.fullRow({ instance: 'ntfy-client.0', to: 'waesche' }), { ...f, event: 'soon', cfg: { ntfyPriority: '3', ntfyPrioSoon: '4' } });
    assert.equal(p.topic, 'waesche');
    assert.equal(p.priority, '4');
    assert.equal(p.markdown, true);
    // emoji/umlauts in the title: RFC 2047, the ntfy server decodes it
    assert.equal(p.title, `=?UTF-8?B?${Buffer.from('🏠 Zuhause – Waschmaschine').toString('base64')}?=`);
    assert.equal(R.headerText('Tumbler'), 'Tumbler');
    assert.deepEqual(R.payload('ntfy', R.fullRow({ instance: 'ntfy-client.0' }), { text: 'x', title: 'Tumbler', event: 'end', cfg: {} }), { message: 'x', title: 'Tumbler' });
    // new services have no old single fields to migrate
    assert.equal(R.migrate({ pushsaferRecipients: [], ntfyRecipients: [] }), null);
});
