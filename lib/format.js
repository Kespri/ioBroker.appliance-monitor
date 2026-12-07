'use strict';

/*
 * Layout of the text messages per service.
 * The user writes one neutral markup in the texts: *bold* (like WhatsApp).
 * Each service gets its own form: WhatsApp *..*, Telegram/Pushover/E-Mail <b>..</b>, Discord **..**,
 * Signal/Matrix/Pushsafer (plain text) without stars, ntfy Markdown **..**. Speech gets neither stars nor emojis.
 */

const EMOJI_DEFAULTS = {
    start: '▶️',
    end: '✅',
    reminder: '⏰',
    abort: '⚠️',
    soon: '⏳',
    pause: '⏸️',
    resume: '⏯️',
    outage: '⚡',
    outageEnd: '🔌',
    plugOff: '💤',
};
const LINE = '---------------';
const BOLD = /\*([^*\n]+)\*/g;
const cap = e => e.charAt(0).toUpperCase() + e.slice(1);
const str = v => (v === undefined || v === null ? '' : String(v).trim());

/**
 * @param {string} s text
 * @returns {string} HTML escaped
 */
function esc(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/**
 * @param {string} s text with *bold*
 * @returns {string} text without the stars
 */
function plain(s) {
    return String(s ?? '').replace(BOLD, '$1');
}

/**
 * Text for speech: no stars, no emojis.
 *
 * @param {string} s text
 * @returns {string} speakable text
 */
function speakable(s) {
    return plain(s)
        .replace(/(?:[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}]|\uFE0F|\u200D|\u20E3)/gu, '')
        .replace(/[ \t]{2,}/g, ' ')
        .trim();
}

/**
 * @param {Record<string, any>} cfg adapter config
 * @param {string} [event] event key
 * @returns {string} emoji of the event ('' = off)
 */
function emojiFor(cfg, event) {
    if (!event || !cfg || cfg.msgEmoji === false) {
        return '';
    }
    const v = cfg[`emoji${cap(event)}`];
    return v === undefined || v === null ? EMOJI_DEFAULTS[event] || '' : str(v);
}

/**
 * Layout settings from the config.
 *
 * @param {Record<string, any>} cfg adapter config
 * @param {string} [event] event key
 * @param {string} [device] device name ({name} in the header)
 * @returns {{header: string, line: boolean, emoji: string, html: boolean}} settings
 */
function settings(cfg, event, device) {
    const c = cfg || {};
    return {
        header: str(c.msgHeader).replace(/\{name\}/g, str(device)),
        line: c.msgHeaderLine !== false,
        emoji: emojiFor(c, event),
        html: c.emailHtml !== false,
    };
}

/**
 * Message parts for one service.
 *
 * @param {string} svc service key (whatsapp, telegram, pushover, signal, email, matrix, discord)
 * @param {{text: string, device: string, event?: string, details?: Array<[string, string]>}} m message
 * @param {Record<string, any>} cfg adapter config
 * @returns {{text: string, title?: string, html?: string, parseMode?: string, pushoverHtml?: boolean, markdown?: boolean}} parts
 */
function compose(svc, m, cfg) {
    const s = settings(cfg, m.event, m.device);
    const body = String(m.text ?? '');
    // own text already starts with an emoji: no second one
    const lead = s.emoji && !/^\s*[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}]/u.test(body) ? `${s.emoji} ` : '';
    const join = parts => parts.filter(p => p !== null && p !== undefined && p !== '').join('\n');
    switch (svc) {
        case 'whatsapp':
            return { text: join([s.header, s.header && s.line ? LINE : '', lead + body]) };
        case 'pushsafer': {
            // plain text, header in the title like Pushover
            const title = s.header ? `${plain(s.header)} – ${m.device}` : m.device;
            return { title, text: lead + plain(body) };
        }
        case 'ntfy': {
            const title = s.header ? `${plain(s.header)} – ${m.device}` : m.device;
            return { title, text: lead + body.replace(BOLD, '**$1**'), markdown: true };
        }
        case 'signal':
        case 'matrix':
            return { text: join([plain(s.header), s.header && s.line ? LINE : '', lead + plain(body)]) };
        case 'telegram': {
            const b = esc(body).replace(BOLD, '<b>$1</b>');
            return { text: join([s.header && `<b>${esc(plain(s.header))}</b>`, s.header && s.line ? LINE : '', esc(lead) + b]), parseMode: 'HTML' };
        }
        case 'pushover': {
            const title = s.header ? `${plain(s.header)} – ${m.device}` : m.device;
            return { title, text: esc(lead) + esc(body).replace(BOLD, '<b>$1</b>'), pushoverHtml: true };
        }
        case 'discord':
            return { text: join([s.header && `## ${plain(s.header)}`, lead + body.replace(BOLD, '**$1**')]) };
        case 'email': {
            const subject = `${lead}${s.header ? `${plain(s.header)} – ` : ''}${m.device}`;
            const text = join([plain(s.header), s.header && s.line ? LINE : '', lead + plain(body), ...(m.details || []).map(([k, v]) => `${k}: ${v}`)]);
            if (!s.html) {
                return { title: subject, text };
            }
            const rows = (m.details || []).map(([k, v]) => `<tr><td style="padding:2px 12px 2px 0;color:#666">${esc(k)}</td><td style="padding:2px 0"><b>${esc(v)}</b></td></tr>`).join('');
            const html = [
                '<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.4">',
                s.header ? `<h2 style="margin:0 0 6px 0">${esc(plain(s.header))}</h2>` : '',
                s.header && s.line ? '<hr style="border:0;border-top:1px solid #ccc;margin:0 0 10px 0">' : '',
                `<p style="margin:0 0 10px 0">${esc(lead)}${esc(body).replace(BOLD, '<b>$1</b>').replace(/\n/g, '<br>')}</p>`,
                rows ? `<table style="border-collapse:collapse">${rows}</table>` : '',
                '</div>',
            ].join('');
            return { title: subject, text, html };
        }
        default:
            return { text: plain(body) };
    }
}

module.exports = { EMOJI_DEFAULTS, LINE, esc, plain, speakable, emojiFor, settings, compose };
