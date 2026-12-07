'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { buildHistoryHtml, readOptions } = require('../lib/histhtml');
const { createFormatter } = require('../lib/texts');

const NAMES = { date: 'Datum', start: 'Start', end: 'Ende', duration: 'Dauer', energy: 'kWh', cost: 'Kosten', aborted: 'Abbruch', empty: 'Noch keine Läufe' };
const fmt = createFormatter({ currency: 'CHF' });
const t0 = new Date(2026, 11, 6, 14, 5).getTime();
const RUNS = [
    { start: t0 - 2 * 864e5, end: t0 - 2 * 864e5 + 79 * 6e4, min: 79, kwh: 0.88, cost: 0.22, aborted: false },
    { start: t0 - 864e5, end: t0 - 864e5 + 20 * 6e4, min: 20, kwh: 0.1, cost: 0.03, aborted: true },
    { start: t0, end: t0 + 95 * 6e4, min: 95, kwh: 1.2, cost: 0.3, aborted: false },
];
const build = (cfg = {}, runs = RUNS) => buildHistoryHtml({ runs, uid: 'Wasch maschine', names: NAMES, opts: readOptions(cfg), fmt, maxRuns: 50, currency: 'CHF' });

test('defaults: style, filter bar, search, sortable header, end column, no abort column, newest first', () => {
    const h = build();
    assert.match(h, /^<style>\.apm-bar input\[type=radio\]\{/);
    assert.match(h, /\.apm-list\{--apm-hd-bg:#5ed6f3;/);
    assert.match(h, /data-apm='wasch_maschine'/);
    assert.match(h, /<label class='apm-l-all' for='apm-wasch_maschine-all'>Alle <b>3<\/b><\/label>/);
    assert.match(h, /Abgeschlossen <b>2<\/b>/);
    assert.match(h, /Abbruch <b>1<\/b>/);
    assert.match(h, /<input type='search' class='apm-search' placeholder='Suchen …'/);
    const heads = [...h.matchAll(/<th class='apm-c-(\w+)' data-k='\w+'>/g)].map(m => m[1]);
    assert.deepEqual(heads, ['date', 'start', 'end', 'duration', 'energy', 'cost']);
    const rows = [...h.matchAll(/<tr class='(apm-\w+)' data-i='(\d)'/g)].map(m => m[1]);
    assert.deepEqual(rows, ['apm-done', 'apm-abort', 'apm-done']);
    assert.match(h, /<td class='apm-c-start'>14:05<\/td><td class='apm-c-end'>15:40<\/td><td class='apm-c-duration'>1:35 h<\/td><td class='apm-c-energy'>1,20<\/td><td class='apm-c-cost'>0,30<\/td>/);
    assert.match(h, /<img class='apm-init' src='data:,' alt='' style='display:none' onerror="this\.onerror=null;\(function\(\)\{[^"]*\}\)\(\);">$/);
    assert.doesNotMatch(h, /<script>/);
    assert.doesNotMatch(h, /\}\}|\{\{/, 'vis-2 would eat double braces');
});

test('columns, labels, currency and switches from the admin', () => {
    const h = build({
        tableShowEnd: false,
        tableShowAborted: true,
        histCurrency: true,
        histFilterAll: 'Tutti',
        histSearch: false,
        histSort: false,
    });
    const heads = [...h.matchAll(/<th class='apm-c-(\w+)'>/g)].map(m => m[1]);
    assert.deepEqual(heads, ['date', 'start', 'duration', 'energy', 'cost', 'aborted']);
    assert.match(h, /<td class='apm-c-cost'>0,03 CHF<\/td><td class='apm-c-aborted'>✖<\/td>/);
    assert.match(h, />Tutti <b>3<\/b>/);
    assert.doesNotMatch(h, /apm-search'/);
    assert.doesNotMatch(h, /data-k=/);
    assert.doesNotMatch(h, /apm-init/);
    const plain = build({ histStyle: false, histFilter: false, histSearch: false, histSort: false });
    assert.match(plain, /^<div class='apm-list' data-apm=/);
    assert.doesNotMatch(plain, /<style>|apm-bar|apm-init/);
});

test('style values: valid ones used, empty or broken ones fall back to the default, own CSS appended', () => {
    const h = build({
        histHeadBg: 'rgba(10, 20, 30, 0.5)',
        histHeadSize: 22,
        histRowPadV: '',
        histRowFont: 'bolditalic',
        histAlignDate: 'center',
        histAbortColor: 'red;} body{display:none',
        histCss: '.apm-tbl td { color: pink; } </style><script>x</script>',
    });
    assert.match(h, /--apm-hd-bg:rgba\(10, 20, 30, 0\.5\)/);
    assert.match(h, /\.apm-tbl th\{[^}]*font-size:22px/);
    assert.match(h, /\.apm-tbl td\{padding:11px 14px;[^}]*font-style:italic;font-weight:700/);
    assert.match(h, /\.apm-tbl \.apm-c-date\{text-align:center\}/);
    assert.match(h, /--apm-abort:#ff6b6b/);
    assert.match(h, /\.apm-tbl td \{ color: pink; \} \/style>script>x\/script><\/style>/);
    assert.equal((h.match(/<style>/g) || []).length, 1);
});

test('built-in style and own CSS switch independently, base rules always there', () => {
    const OWN = '.apm-tbl td { color: pink; }';
    const style = h => (/^<style>(.*?)<\/style>/.exec(h) || [])[1] || '';
    const base = /apm-f-done:checked\) tbody tr\.apm-abort/;
    const builtIn = /--apm-hd-bg:/;
    const own = /color: pink;/;
    const plainBar = /input:checked\+label\{font-weight:700/;

    let s = style(build({ histCss: OWN, histOwnCss: false }));
    assert.match(s, base);
    assert.match(s, builtIn);
    assert.doesNotMatch(s, own);
    assert.doesNotMatch(s, plainBar);

    s = style(build({ histCss: OWN }));
    assert.match(s, builtIn);
    assert.match(s, /--apm-btn-fg:[^}]*\}.*\.apm-tbl td \{ color: pink; \}$/, 'own CSS comes last');

    s = style(build({ histStyle: false, histCss: OWN }));
    assert.match(s, base);
    assert.doesNotMatch(s, builtIn);
    assert.match(s, own);
    assert.match(s, plainBar);

    s = style(build({ histStyle: false, histOwnCss: false, histCss: OWN }));
    assert.match(s, base);
    assert.doesNotMatch(s, builtIn);
    assert.doesNotMatch(s, own);

    // own CSS empty: nothing added
    s = style(build({ histStyle: false, histCss: '   ' }));
    assert.match(s, /font-weight:700;text-decoration:underline\}$/);
});

test('empty list: text instead of rows, no bar and no script; names are escaped', () => {
    const h = buildHistoryHtml({ runs: [], uid: 'x', names: { ...NAMES, empty: '<keine>' }, opts: readOptions({}), fmt, maxRuns: 50 });
    assert.match(h, /<td class='apm-empty' colspan='6'>&lt;keine&gt;<\/td>/);
    assert.doesNotMatch(h, /class='apm-bar'|apm-init/);
});

test('script: search hides rows, header click sorts down, up, back to default', () => {
    const h = build();
    // tiny DOM stand-in, enough for the script
    const mkEl = (attrs = {}, text = '') => {
        const cls = new Set();
        const ev = {};
        return {
            attrs,
            text,
            style: {},
            classList: {
                add: (...c) => c.forEach(x => cls.add(x)),
                remove: (...c) => c.forEach(x => cls.delete(x)),
                toggle: (c, on) => (on ? cls.add(c) : cls.delete(c)),
                has: c => cls.has(c),
            },
            getAttribute: k => attrs[k],
            setAttribute: (k, v) => (attrs[k] = v),
            addEventListener: (e, f) => (ev[e] = f),
            fire: e => ev[e] && ev[e](),
            get textContent() {
                return this.text;
            },
            set textContent(v) {
                this.text = v;
            },
        };
    };
    const rowsHtml = [...h.matchAll(/<tr class='apm-\w+'([^>]*)>(.*?)<\/tr>/g)];
    const rows = rowsHtml.map(m => {
        const attrs = Object.fromEntries([...m[1].matchAll(/(data-\w+)='([^']*)'/g)].map(a => [a[1], a[2]]));
        return mkEl(attrs, m[2].replace(/<[^>]+>/g, ' '));
    });
    const order = [];
    const tbody = {
        querySelectorAll: () => rows,
        appendChild: x => {
            const i = order.indexOf(x);
            if (i >= 0) {
                order.splice(i, 1);
            }
            order.push(x);
        },
    };
    const ths = ['date', 'start', 'end', 'duration', 'energy', 'cost'].map(k => {
        const th = mkEl({ 'data-k': k });
        th.arrow = mkEl();
        th.querySelector = () => th.arrow;
        return th;
    });
    const search = mkEl();
    search.value = '';
    const root = mkEl({});
    root.querySelector = s => (s === 'tbody' ? tbody : s === '.apm-search' ? search : null);
    root.querySelectorAll = s => (s === 'th[data-k]' ? ths : []);
    const ctx = {
        document: { querySelectorAll: () => [root] },
        getComputedStyle: x => ({ display: x.classList.has('apm-hide') ? 'none' : 'table-row' }),
    };
    const code = /onerror="([^"]*)">$/
        .exec(h)[1]
        .replace(/&quot;/g, '"')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&');
    const img = { onerror: 1 };
    vm.runInNewContext(`(function(){${code}}).call(img)`, { ...ctx, img });
    assert.equal(img.onerror, null);
    assert.equal(root.attrs['data-apm-init'], '1');
    assert.ok(root.classList.has('apm-js'));

    search.value = '05.12';
    search.fire('input');
    assert.deepEqual(
        rows.map(r => r.classList.has('apm-hide')),
        [true, false, true],
    );
    search.value = '';
    search.fire('input');

    const dur = ths[3];
    const durations = () => order.map(r => r.attrs['data-duration']);
    dur.fire('click');
    assert.deepEqual(durations(), ['95', '79', '20']);
    assert.equal(dur.arrow.text, '▼');
    dur.fire('click');
    assert.deepEqual(durations(), ['20', '79', '95']);
    assert.equal(dur.arrow.text, '▲');
    dur.fire('click');
    assert.deepEqual(
        order.map(r => r.attrs['data-i']),
        ['0', '1', '2'],
    );
    assert.equal(dur.arrow.text, '');
});
