'use strict';

const { t } = require('./i18n');

/**
 * HTML list of the last runs for vis (stats.historyHtml).
 * Brings its own <style> (built from the admin settings), filter buttons (pure CSS)
 * and a small script for search and sorting. Without the script the list and the
 * filter buttons still work; the search field is then hidden.
 */

const COLS = ['date', 'start', 'end', 'duration', 'energy', 'cost', 'aborted'];

const DEF_SHOW = { date: true, start: true, end: true, duration: true, energy: true, cost: true, aborted: false };
const DEF_ALIGN = { date: 'left', start: 'left', end: 'left', duration: 'left', energy: 'right', cost: 'right', aborted: 'center' };

/** Defaults = look of the former CSS in vis (same style as the event log). */
const DEF_STYLE = Object.freeze({
    headBg: '#5ed6f3',
    headColor: '#ffffff',
    headSize: 19,
    headFont: 'smallcaps',
    headAlign: 'left',
    headPadV: 6,
    headPadH: 14,
    rowBg1: 'rgba(8,28,42,.28)',
    rowBg2: 'rgba(8,28,42,.12)',
    rowColor: '#ffffff',
    rowSize: 19,
    rowFont: 'normal',
    rowPadV: 11,
    rowPadH: 14,
    lineColor: 'rgba(255,255,255,.10)',
    lineWidth: 1,
    mutedColor: 'rgba(255,255,255,.62)',
    abortColor: '#ff6b6b',
    btnColor: '#0f3a4f',
    emptyFont: 'italic',
});

/** @type {Readonly<{all: string, done: string, abort: string, search: string}>} */
const DEF_LABELS_DE = Object.freeze({ all: 'Alle', done: 'Abgeschlossen', abort: 'Abbruch', search: 'Suchen …' });
/** @type {Readonly<{all: string, done: string, abort: string, search: string}>} */
const DEF_LABELS_EN = Object.freeze({ all: 'All', done: 'Completed', abort: 'Abort', search: 'Search …' });

const FONTS = {
    normal: { s: 'normal', w: '400', v: 'normal', l: 'normal' },
    bold: { s: 'normal', w: '700', v: 'normal', l: 'normal' },
    italic: { s: 'italic', w: '400', v: 'normal', l: 'normal' },
    bolditalic: { s: 'italic', w: '700', v: 'normal', l: 'normal' },
    smallcaps: { s: 'normal', w: '600', v: 'small-caps', l: '.04em' },
};
const ALIGNS = ['left', 'center', 'right'];

const esc = s =>
    String(s ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/'/g, '&#39;')
        .replace(/"/g, '&quot;');

/** @param {any} v value @returns {boolean} true if empty */
const empty = v => v === undefined || v === null || String(v).trim() === '';

/**
 * Color from the admin (hex, rgb/rgba, hsl or a name); anything else -> default.
 *
 * @param {any} v value
 * @param {string} d default
 * @returns {string} css color
 */
function color(v, d) {
    const s = String(v ?? '').trim();
    return s && s.length <= 60 && /^[#a-zA-Z0-9(),.%\s-]+$/.test(s) ? s : d;
}

/**
 * Pixel number from the admin; empty or out of range -> default.
 *
 * @param {any} v value
 * @param {number} d default
 * @returns {number} px
 */
function px(v, d) {
    if (empty(v)) {
        return d;
    }
    const n = Number(String(v).replace(',', '.'));
    return Number.isFinite(n) && n >= 0 && n <= 200 ? n : d;
}

/**
 * @param {any} v value
 * @param {string[]} list allowed values
 * @param {string} d default
 * @returns {string} value
 */
const pick = (v, list, d) => (list.includes(String(v ?? '').trim()) ? String(v).trim() : d);

/**
 * @param {any} v checkbox value
 * @param {boolean} d default
 * @returns {boolean} value
 */
const flag = (v, d) => (typeof v === 'boolean' ? v : d);

/**
 * Settings from the adapter config (keys like histHeadBg, tableShowEnd ...).
 *
 * @param {Record<string, any>} c adapter config
 * @returns {any} normalized options
 */
function readOptions(c = {}) {
    const cap = k => k.charAt(0).toUpperCase() + k.slice(1);
    const s = {};
    for (const [k, d] of Object.entries(DEF_STYLE)) {
        const v = c[`hist${cap(k)}`];
        if (typeof d === 'number') {
            s[k] = px(v, d);
        } else if (k.endsWith('Font')) {
            s[k] = pick(v, Object.keys(FONTS), d);
        } else if (k.endsWith('Align')) {
            s[k] = pick(v, ALIGNS, d);
        } else {
            s[k] = color(v, d);
        }
    }
    const show = {};
    const align = {};
    for (const col of COLS) {
        show[col] = flag(c[`tableShow${cap(col)}`], DEF_SHOW[col]);
        align[col] = pick(c[`histAlign${cap(col)}`], ALIGNS, DEF_ALIGN[col]);
    }
    const text = (v, d) => (empty(v) ? d : String(v).trim());
    return {
        style: s,
        show,
        align,
        withStyle: flag(c.histStyle, true),
        ownCss: flag(c.histOwnCss, true),
        filter: flag(c.histFilter, true),
        search: flag(c.histSearch, true),
        sort: flag(c.histSort, true),
        currency: flag(c.histCurrency, false),
        labels: {
            all: text(c.histFilterAll, t(DEF_LABELS_DE, DEF_LABELS_EN).all),
            done: text(c.histFilterDone, t(DEF_LABELS_DE, DEF_LABELS_EN).done),
            abort: text(c.histFilterAbort, t(DEF_LABELS_DE, DEF_LABELS_EN).abort),
            search: text(c.histSearchText, t(DEF_LABELS_DE, DEF_LABELS_EN).search),
        },
        css: String(c.histCss ?? '').replace(/</g, ''),
    };
}

/**
 * Rules the controls need to work (always delivered, whatever the style settings).
 * Without the built-in style a few plain rules keep the buttons usable.
 *
 * @param {any} o options from readOptions
 * @returns {string} css
 */
function baseCss(o) {
    const css = [
        '.apm-bar input[type=radio]{position:absolute;opacity:0;pointer-events:none}',
        '.apm-bar label{cursor:pointer}',
        '.apm-search{display:none}',
        '.apm-js .apm-search{display:block}',
        '.apm-list:has(.apm-f-done:checked) tbody tr.apm-abort,.apm-list:has(.apm-f-abort:checked) tbody tr.apm-done,.apm-list tr.apm-hide{display:none}',
        '.apm-sort .apm-tbl th[data-k]{cursor:pointer;user-select:none}',
    ];
    if (!o.withStyle) {
        css.push(
            '.apm-bar{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-bottom:8px}',
            '.apm-bar label{padding:4px 10px;border:1px solid currentColor;border-radius:6px}',
            '.apm-bar input:checked+label{font-weight:700;text-decoration:underline}',
        );
    }
    return css.join('');
}

/**
 * Built-in style from the admin settings.
 *
 * @param {any} o options from readOptions
 * @returns {string} css
 */
function styleCss(o) {
    const s = o.style;
    const hf = FONTS[s.headFont];
    const rf = FONTS[s.rowFont];
    const ef = FONTS[s.emptyFont];
    const vars = [
        `--apm-hd-bg:${s.headBg}`,
        `--apm-hd-fg:${s.headColor}`,
        `--apm-bg1:${s.rowBg1}`,
        `--apm-bg2:${s.rowBg2}`,
        `--apm-fg:${s.rowColor}`,
        `--apm-line:${s.lineColor}`,
        `--apm-muted:${s.mutedColor}`,
        `--apm-abort:${s.abortColor}`,
        `--apm-btn-fg:${s.btnColor}`,
    ].join(';');
    const css = [
        `.apm-list{${vars};box-sizing:border-box;width:100%;height:100%;display:flex;flex-direction:column;gap:10px;color:var(--apm-fg);line-height:1.35}`,
        '.apm-list *{box-sizing:border-box}',
        // bar: filter buttons and search
        '.apm-bar{display:flex;flex-wrap:wrap;gap:10px;align-items:center;flex:0 0 auto}',
        `.apm-bar label{cursor:pointer;padding:8px 18px;min-height:44px;display:inline-flex;align-items:center;gap:8px;border-radius:10px;border:1px solid var(--apm-hd-bg);background:rgba(8,28,42,.35);color:var(--apm-fg);font-size:${s.rowSize}px;font-variant:small-caps;letter-spacing:.03em;user-select:none;-webkit-tap-highlight-color:transparent}`,
        '.apm-bar label b{font-weight:700;font-variant:normal}',
        '.apm-bar label.apm-l-abort b{color:var(--apm-abort)}',
        '.apm-bar input:checked+label{background:var(--apm-hd-bg);color:var(--apm-btn-fg)}',
        '.apm-bar input:checked+label b{color:var(--apm-btn-fg)}',
        `.apm-search{margin-left:auto;min-height:44px;min-width:200px;padding:8px 14px;border-radius:10px;border:1px solid var(--apm-hd-bg);background:rgba(8,28,42,.35);color:var(--apm-fg);font-size:${s.rowSize}px;outline:none}`,
        '.apm-search::placeholder{color:var(--apm-muted)}',
        // table
        '.apm-scroll{flex:1 1 auto;min-height:0;overflow-y:auto;-webkit-overflow-scrolling:touch;border-radius:6px}',
        '.apm-tbl{width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums}',
        `.apm-tbl th{position:sticky;top:0;z-index:1;background:var(--apm-hd-bg);color:var(--apm-hd-fg);text-shadow:0 1px 2px rgba(0,0,0,.35);font-size:${s.headSize}px;font-style:${hf.s};font-weight:${hf.w};font-variant:${hf.v};letter-spacing:${hf.l};text-align:${s.headAlign};padding:${s.headPadV}px ${s.headPadH}px;white-space:nowrap;width:1%}`,
        `.apm-tbl td{padding:${s.rowPadV}px ${s.rowPadH}px;border-bottom:${s.lineWidth}px solid var(--apm-line);white-space:nowrap;vertical-align:middle;font-size:${s.rowSize}px;font-style:${rf.s};font-weight:${rf.w};font-variant:${rf.v};letter-spacing:${rf.l};width:1%}`,
        '.apm-tbl tr>:last-child{width:auto}',
        '.apm-tbl tbody tr:nth-child(odd) td{background:var(--apm-bg1)}',
        '.apm-tbl tbody tr:nth-child(even) td{background:var(--apm-bg2)}',
        '.apm-js .apm-tbl tbody tr.apm-odd td{background:var(--apm-bg1)}',
        '.apm-js .apm-tbl tbody tr.apm-even td{background:var(--apm-bg2)}',
        '.apm-tbl td.apm-c-date{color:var(--apm-muted)}',
        ...COLS.map(col => `.apm-tbl .apm-c-${col}{text-align:${o.align[col]}}`),
        '.apm-tbl tbody td:first-child{border-left:4px solid transparent}',
        '.apm-tbl tr.apm-abort td:first-child{border-left-color:var(--apm-abort)}',
        '.apm-tbl tr.apm-abort td{color:var(--apm-abort)}',
        `.apm-tbl td.apm-empty{color:var(--apm-muted);text-align:center;padding:18px 14px;font-style:${ef.s};font-weight:${ef.w};font-variant:${ef.v}}`,
        '.apm-sort .apm-tbl th[data-k]{-webkit-tap-highlight-color:transparent}',
        '.apm-tbl th .apm-arrow{display:inline-block;min-width:1em;margin-left:4px;font-size:.8em}',
    ].join('');
    return css;
}

/**
 * The <style> block: base rules, built-in style and own CSS, each as switched on.
 *
 * @param {any} o options from readOptions
 * @returns {string} style element or ''
 */
function styleBlock(o) {
    const own = o.ownCss && o.css.trim() ? o.css.replace(/\s+/g, ' ').trim() : '';
    const css = (o.filter || o.search || o.sort ? baseCss(o) : '') + (o.withStyle ? styleCss(o) : '') + own;
    return css ? `<style>${css}</style>` : '';
}

/**
 * Small script for search and sorting, started by an inline handler.
 *
 * @param {string} uid list id
 * @returns {string} img element carrying the script
 */
function scriptBlock(uid) {
    const js = `(function(){
var L=document.querySelectorAll(".apm-list[data-apm='${uid}']:not([data-apm-init])");
for(var n=0;n<L.length;n++){init(L[n]);}
function init(r){
r.setAttribute('data-apm-init','1');r.classList.add('apm-js');
var tb=r.querySelector('tbody');if(!tb){return;}
var rows=[].slice.call(tb.querySelectorAll('tr[data-i]'));
var q=r.querySelector('.apm-search');var sk='';var sd=0;
function num(x,k){var v=parseFloat(x.getAttribute('data-'+k));return isNaN(v)?-1e15:v;}
function stripe(){var i=0;rows.forEach(function(x){x.classList.remove('apm-odd','apm-even');if(getComputedStyle(x).display!=='none'){x.classList.add(i%2?'apm-even':'apm-odd');i++;}});}
function search(){var t=q?q.value.toLowerCase().trim():'';rows.forEach(function(x){x.classList.toggle('apm-hide',t!==''&&x.textContent.toLowerCase().indexOf(t)<0);});stripe();}
function sort(){var s=rows.slice();s.sort(function(a,b){var d=sk?(num(a,sk)-num(b,sk))*sd:0;return d||num(a,'i')-num(b,'i');});s.forEach(function(x){tb.appendChild(x);});
[].forEach.call(r.querySelectorAll('th[data-k]'),function(th){var a=th.querySelector('.apm-arrow');if(a){a.textContent=th.getAttribute('data-k')===sk?(sd<0?'\\u25BC':'\\u25B2'):'';}});stripe();}
[].forEach.call(r.querySelectorAll('th[data-k]'),function(th){th.addEventListener('click',function(){var k=th.getAttribute('data-k');if(sk!==k){sk=k;sd=-1;}else if(sd<0){sd=1;}else{sk='';sd=0;}sort();});});
[].forEach.call(r.querySelectorAll('.apm-bar input[type=radio]'),function(x){x.addEventListener('change',stripe);});
if(q){q.addEventListener('input',search);}
stripe();}
})();`;
    // vis-2 puts bound values in with innerHTML: <script> would not run there, an inline handler does.
    // The empty image fails to load at once and starts the code.
    const attr = js.replace(/\n/g, '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    return `<img class='apm-init' src='data:,' alt='' style='display:none' onerror="this.onerror=null;${attr}">`;
}

/**
 * Build the HTML list.
 *
 * @param {object} p parameters
 * @param {any[]} p.runs runs (oldest first) { start, end, min, kwh, cost, aborted }
 * @param {string} p.uid unique id of the list (device key)
 * @param {Record<string, string>} p.names column names + empty text { date, start, end, duration, energy, cost, aborted, empty }
 * @param {any} p.opts options from readOptions
 * @param {any} p.fmt formatter from texts.createFormatter
 * @param {number} p.maxRuns number of runs shown
 * @param {string} [p.currency] currency (only shown when opts.currency)
 * @returns {string} html
 */
function buildHistoryHtml({ runs, uid, names, opts, fmt, maxRuns, currency = '' }) {
    const id = String(uid || 'x')
        .toLowerCase()
        .replace(/[^a-z0-9_-]/g, '_');
    const o = opts || readOptions({});
    const cols = COLS.filter(c => o.show[c]);
    if (!cols.length) {
        cols.push('date');
    }
    const list = [...(runs || [])].reverse().slice(0, maxRuns);
    const nAbort = list.filter(r => r.aborted).length;
    const cur = o.currency && currency ? ` ${currency}` : '';
    const dayMin = ts => {
        const d = new Date(ts);
        return d.getHours() * 60 + d.getMinutes();
    };
    const cell = {
        date: r => fmt.date(r.start),
        start: r => fmt.time(r.start),
        end: r => (r.end ? fmt.time(r.end) : ''),
        duration: r => fmt.durationShort(r.min * 60000),
        energy: r => fmt.number(r.kwh, 2),
        cost: r => `${fmt.number(r.cost, 2)}${cur}`,
        aborted: r => (r.aborted ? '✖' : ''),
    };
    const key = {
        date: r => r.start,
        start: r => dayMin(r.start),
        end: r => (r.end ? dayMin(r.end) : ''),
        duration: r => r.min,
        energy: r => r.kwh,
        cost: r => r.cost,
        aborted: r => (r.aborted ? 1 : 0),
    };

    let h = styleBlock(o);
    h += `<div class='apm-list${o.sort ? ' apm-sort' : ''}' data-apm='${id}'>`;

    if (list.length && (o.filter || o.search)) {
        h += "<div class='apm-bar'>";
        if (o.filter) {
            const radio = (k, label, n, checked) =>
                `<input type='radio' class='apm-f-${k}' name='apm-f-${id}' id='apm-${id}-${k}'${checked ? ' checked' : ''}>` +
                `<label class='apm-l-${k}' for='apm-${id}-${k}'>${esc(label)} <b>${n}</b></label>`;
            h += radio('all', o.labels.all, list.length, true);
            h += radio('done', o.labels.done, list.length - nAbort, false);
            h += radio('abort', o.labels.abort, nAbort, false);
        }
        if (o.search) {
            h += `<input type='search' class='apm-search' placeholder='${esc(o.labels.search)}' aria-label='${esc(o.labels.search)}'>`;
        }
        h += '</div>';
    }

    h += "<div class='apm-scroll'><table class='apm-tbl'><thead><tr>";
    for (const c of cols) {
        h += `<th class='apm-c-${c}'${o.sort ? ` data-k='${c}'` : ''}>${esc(names[c])}${o.sort ? "<span class='apm-arrow'></span>" : ''}</th>`;
    }
    h += '</tr></thead><tbody>';
    list.forEach((r, i) => {
        const data = o.sort ? ` data-i='${i}'${cols.map(c => ` data-${c}='${key[c](r)}'`).join('')}` : ` data-i='${i}'`;
        h += `<tr class='${r.aborted ? 'apm-abort' : 'apm-done'}'${data}>`;
        for (const c of cols) {
            h += `<td class='apm-c-${c}'>${esc(cell[c](r))}</td>`;
        }
        h += '</tr>';
    });
    if (!list.length) {
        h += `<tr><td class='apm-empty' colspan='${cols.length}'>${esc(names.empty)}</td></tr>`;
    }
    h += '</tbody></table></div></div>';
    if (list.length && (o.search || o.sort)) {
        h += scriptBlock(id);
    }
    // vis-2 turns "}}" and "{{" into single braces (binding syntax): keep them apart (script and own CSS)
    return h.replace(/\}(?=\})/g, '} ').replace(/\{(?=\{)/g, '{ ');
}

module.exports = { buildHistoryHtml, readOptions, COLS, DEF_STYLE, DEF_SHOW, DEF_ALIGN, DEF_LABELS: DEF_LABELS_DE, DEF_LABELS_EN };
