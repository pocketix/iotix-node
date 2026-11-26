'use strict';

// The benchmark's fake host and timing helpers. The interpreter is used only
// through the package's public API (the compiled dist/, as hosts get it).

const {ProgramRunner, ReferencedValue, ValueType} = require('..');

const now = () => process.hrtime.bigint();
const ms = (from, to) => Number(to - from) / 1e6;

class BenchValue extends ReferencedValue {
}

/**
 * An in-memory IReferenceManager and ICommander that return immediately, so
 * no I/O is timed. load() returns prebuilt values (the interpreter copies
 * them before evaluating); sendCommands() and store() only record what they
 * got. Each callback notes the time it was entered, which splits run() into
 * phases without touching the interpreter:
 *
 *   run() called ... load() entered          validation + collecting references
 *   load() returned ... sendCommands() entered  resolving references + evaluation
 *   the rest of run()                          the host calls, collecting writes, promise ticks
 */
class FakeHost {
    constructor() {
        this.valueSets = new WeakMap();
        this.values = new Map();
        this.sample = null;
        this.reset();
    }

    reset() {
        this.tLoadIn = 0n;
        this.tLoadOut = 0n;
        this.tSendIn = 0n;
        this.sent = null;
        this.stored = null;
    }

    /** The parameter values the next run reads ({"deviceId.parameter": value}). */
    use(values) {
        let prepared = this.valueSets.get(values);

        if (!prepared) {
            prepared = new Map();

            for (const [target, raw] of Object.entries(values)) {
                const [deviceId, parameterName] = target.split('.');

                prepared.set(target, Object.assign(new BenchValue(), {
                    deviceId: +deviceId,
                    parameterName,
                    type: typeof raw === 'number' ? ValueType.Number : ValueType.String,
                    value: raw
                }));
            }

            this.valueSets.set(values, prepared);
        }

        this.values = prepared;
    }

    async load(references) {
        this.tLoadIn = now();
        const out = [];

        for (const {deviceId, parameterName} of references) {
            const value = this.values.get(`${deviceId}.${parameterName}`);

            if (value) {
                out.push(value);
            }
        }

        this.tLoadOut = now();

        return out;
    }

    async sendCommands(_dry, commands) {
        this.tSendIn = now();
        this.sent = commands;

        if (this.sample) {
            this.sample();
        }
    }

    async store(references, _dry) {
        this.stored = references;
    }
}

/**
 * Parses and runs `raw` once, the way a host does for each scheduled run: a
 * new ProgramRunner, parseProgram(), run(). Returns the phase times in ms and
 * the run's result.
 */
async function timedRun(host, raw, values, language) {
    host.use(values);
    host.reset();

    const t0 = now();
    const runner = new ProgramRunner().setReferenceManager(host).setCommander(host).setLanguage(language);
    runner.parseProgram(raw);
    const t1 = now();
    const result = await runner.run(false);
    const t2 = now();

    const run = ms(t1, t2);
    const validate = ms(t1, host.tLoadIn);
    const evaluate = ms(host.tLoadOut, host.tSendIn);

    return {
        times: {
            parse: ms(t0, t1),
            validate,
            evaluate,
            other: run - validate - evaluate,
            run,
            total: ms(t0, t2)
        },
        result,
        runner
    };
}

/** Nearest-rank percentile of an ascending array. */
const percentile = (sorted, p) => sorted[Math.max(0, Math.ceil(p / 100 * sorted.length) - 1)];

function stats(values) {
    const sorted = Float64Array.from(values).sort();
    const sum = sorted.reduce((a, b) => a + b, 0);

    return {
        n: sorted.length,
        p50: percentile(sorted, 50),
        p95: percentile(sorted, 95),
        p99: percentile(sorted, 99),
        max: sorted[sorted.length - 1],
        mean: sum / sorted.length
    };
}

const heapUsed = () => process.memoryUsage().heapUsed;

const collectGarbage = () => {
    if (typeof global.gc !== 'function') {
        throw new Error('Run with node --expose-gc (npm run bench does)');
    }

    global.gc();
    global.gc();
};

/**
 * Heap use of `body` (an async function: one run, or one batch), measured
 * `times` times after the timed runs, untimed. Before each, a full GC sets
 * the baseline (taken again after the run is released, the lower counts);
 * heapUsed is then sampled in sendCommands() (when the parsed
 * program and its commands are live) and when body returns:
 *
 * - peakMB: the highest heapUsed sampled, across all `times`, in MB. It counts
 *   garbage not yet collected, so it bounds what the run needs from above.
 * - peakDeltaMB: the same peak minus that run's baseline.
 * - retainedMB: what a full GC frees once body's return value (the
 *   ProgramRunner) and the host's copies of the commands and writes are
 *   released: the parsed program, the raw copy kept for validation, the
 *   commands and the writes.
 * - baselineMB: the post-GC baseline (the process with the benchmark loaded).
 */
async function peakHeap(host, times, body) {
    let peak = 0;
    let peakDelta = 0;
    let retained = 0;
    let baseline = Infinity;
    let runPeak = 0;

    host.sample = () => {
        runPeak = Math.max(runPeak, heapUsed());
    };

    try {
        for (let i = 0; i < times; i++) {
            collectGarbage();
            const before = heapUsed();
            runPeak = before;
            // body's result is kept only in `box`, filled by an async function
            // that has finished, so clearing box.held really releases it (a
            // value awaited here directly can linger in this suspended
            // frame's registers). Retained = what that release frees.
            const box = {held: undefined};
            await (async () => {
                box.held = await body(i);
            })();
            host.sample();
            collectGarbage();
            const after = heapUsed();

            // The host still holds the commands and writes it was given.
            box.held = undefined;
            host.reset();
            collectGarbage();
            const released = heapUsed();
            const clean = Math.min(before, released);

            baseline = Math.min(baseline, clean);
            peak = Math.max(peak, runPeak);
            peakDelta = Math.max(peakDelta, runPeak - clean);
            retained = Math.max(retained, after - released);
        }
    } finally {
        host.sample = null;
    }

    const mb = bytes => bytes / 2 ** 20;

    return {baselineMB: mb(baseline), peakMB: mb(peak), peakDeltaMB: mb(peakDelta), retainedMB: mb(retained)};
}

module.exports = {FakeHost, timedRun, stats, peakHeap, collectGarbage, now, ms};
