'use strict';

/*
 * Minimal in-memory stand-in for @iobroker/adapter-core, enough to run main.js in tests.
 * Records foreign state writes and sendTo calls.
 */

const EventEmitter = require('node:events');

const ctx = {
    clock: null,
    config: {},
    instance: null,
};

class Adapter extends EventEmitter {
    constructor(opts) {
        super();
        this.name = opts.name;
        this.namespace = `${opts.name}.0`;
        this.config = JSON.parse(JSON.stringify(ctx.config));
        // js-controller sets these instance properties, they hide methods of the same name
        this.systemConfig = {};
        this.objects = new Map();
        this.states = new Map();
        this.foreignWrites = [];
        this.sent = [];
        this.logs = [];
        const rec = level => msg => this.logs.push(`${level}: ${msg}`);
        this.log = { info: rec('info'), warn: rec('warn'), error: rec('error'), debug: rec('debug'), silly: rec('silly') };
        ctx.instance = this;
    }

    _full(id) {
        return id.startsWith(`${this.namespace}.`) ? id : `${this.namespace}.${id}`;
    }

    setTimeout(fn, ms) {
        return ctx.clock.setTimeout(fn, ms);
    }
    clearTimeout(t) {
        ctx.clock.clearTimeout(t);
    }
    setInterval() {
        return { interval: true };
    }
    clearInterval() {}

    async extendObjectAsync(id, obj) {
        const full = this._full(id);
        const old = this.objects.get(full) || {};
        this.objects.set(full, { ...old, ...obj, common: { ...(old.common || {}), ...(obj.common || {}) } });
    }

    _set(full, val, ack) {
        this.states.set(full, { val, ack: !!ack, ts: ctx.clock.t, lc: ctx.clock.t });
    }
    setState(id, val, ack) {
        this._set(this._full(id), val, ack);
    }
    async setStateAsync(id, val, ack) {
        this._set(this._full(id), val, ack);
    }
    async setStateChangedAsync(id, val, ack) {
        const full = this._full(id);
        if (this.states.get(full)?.val !== val) {
            this._set(full, val, ack);
        }
    }
    async getStateAsync(id) {
        return this.states.get(this._full(id)) || null;
    }
    async getForeignStateAsync(id) {
        return this.states.get(id) || null;
    }
    async getForeignStatesAsync(pattern) {
        // supports one "*" (e.g. "alexa2.0.Echo-Devices.*.Info.multiroomParents")
        const [pre, post = ''] = String(pattern).split('*');
        const out = {};
        for (const [id, s] of this.states) {
            if (id.startsWith(pre) && id.endsWith(post) && id.length >= pre.length + post.length) {
                out[id] = s;
            }
        }
        return out;
    }
    async setForeignStateAsync(id, val, ack) {
        this.foreignWrites.push({ id, val, ack, t: ctx.clock.t });
        this.states.set(id, { val, ack: !!ack, ts: ctx.clock.t });
    }
    async delObjectAsync(id) {
        this.objects.delete(`${this.namespace}.${id}`);
        this.states.delete(`${this.namespace}.${id}`);
        this.deleted = [...(this.deleted || []), id];
    }
    async delForeignObjectAsync(id) {
        this.objects.delete(id);
        this.states.delete(id);
        this.deleted = [...(this.deleted || []), id];
    }
    async getForeignObjectsAsync(pattern) {
        const pre = String(pattern).endsWith('*') ? String(pattern).slice(0, -1) : String(pattern);
        const out = {};
        for (const [id, o] of this.objects) {
            if (id.startsWith(pre) && o && o.type === 'state') {
                out[id] = o;
            }
        }
        return out;
    }
    async getForeignObjectAsync(id) {
        return this.objects.get(id) || null;
    }
    async setForeignObjectAsync(id, obj) {
        this.objects.set(id, JSON.parse(JSON.stringify(obj)));
        this.foreignObjectWrites = [...(this.foreignObjectWrites || []), id];
    }
    async subscribeStatesAsync() {}
    async subscribeForeignStatesAsync() {}
    sendTo(instance, command, message) {
        this.sent.push({ instance, command, message, t: ctx.clock.t });
    }

    // helper for tests: put foreign objects/states
    _putForeign(id, obj, val) {
        if (obj) {
            this.objects.set(id, obj);
        }
        if (val !== undefined) {
            this.states.set(id, { val, ack: true, ts: ctx.clock.t });
        }
    }
}

module.exports = { Adapter, _ctx: ctx };
