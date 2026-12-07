'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ADMIN = path.join(__dirname, '..', 'admin');
const I18N = path.join(ADMIN, 'i18n');
const PROPS = ['label', 'help', 'text', 'title', 'titleAttr'];

const load = f => JSON.parse(fs.readFileSync(f, 'utf8'));
const placeholders = s => (String(s).match(/\{[^{}\s]+\}/g) || []).sort();

function collect(node, out) {
    if (Array.isArray(node)) {
        node.forEach(n => collect(n, out));
    } else if (node && typeof node === 'object') {
        for (const [k, v] of Object.entries(node)) {
            if (PROPS.includes(k) && typeof v === 'string') {
                out.add(v);
            } else {
                collect(v, out);
            }
        }
    }
    return out;
}

test('jsonConfig: i18n an, jeder Text hat einen englischen Schlüssel', () => {
    const cfg = load(path.join(ADMIN, 'jsonConfig.json'));
    assert.strictEqual(cfg.i18n, true);
    const en = load(path.join(I18N, 'en.json'));
    const missing = [...collect(cfg, new Set())].filter(s => /[A-Za-z]/.test(s) && !(s in en));
    assert.deepStrictEqual(missing, []);
});

test('i18n: alle Sprachen haben dieselben Schlüssel und Platzhalter wie Englisch', () => {
    const en = load(path.join(I18N, 'en.json'));
    for (const f of fs.readdirSync(I18N).filter(f => f.endsWith('.json'))) {
        const tr = load(path.join(I18N, f));
        assert.deepStrictEqual(Object.keys(tr).sort(), Object.keys(en).sort(), `${f}: Schlüssel`);
        for (const [k, v] of Object.entries(tr)) {
            assert.ok(typeof v === 'string' && v.length > 0, `${f}: leer bei ${k}`);
            const exp = placeholders(k).map(p => p.replace(/<[^>]*>/, '<'));
            const got = placeholders(v).map(p => p.replace(/<[^>]*>/, '<'));
            assert.deepStrictEqual(got, exp, `${f}: Platzhalter bei ${k}`);
        }
    }
});
