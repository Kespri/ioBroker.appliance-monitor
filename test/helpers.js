'use strict';

/** Deterministic clock with timers for tests. */
class FakeClock {
    constructor(start = Date.UTC(2026, 11, 4, 8, 0, 0)) {
        this.t = start;
        this.timers = new Map();
        this.seq = 0;
        this.now = () => this.t;
        this.setTimeout = (fn, ms) => {
            const id = ++this.seq;
            this.timers.set(id, { at: this.t + Math.max(0, ms), fn });
            return id;
        };
        this.clearTimeout = id => this.timers.delete(id);
    }

    /** Advance time to `to`, firing due timers in order. */
    advanceTo(to) {
        for (;;) {
            let next = null;
            for (const [id, tm] of this.timers) {
                if (tm.at <= to && (!next || tm.at < next[1].at)) {
                    next = [id, tm];
                }
            }
            if (!next) {
                break;
            }
            this.timers.delete(next[0]);
            this.t = Math.max(this.t, next[1].at);
            next[1].fn();
        }
        this.t = Math.max(this.t, to);
    }

    advance(ms) {
        this.advanceTo(this.t + ms);
    }
}

module.exports = { FakeClock };
