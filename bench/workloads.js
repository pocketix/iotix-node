'use strict';

// Runs one workload and prints its raw results as JSON on stdout. Started by
// run.js, one child process per workload, with --expose-gc.
//
//   node --expose-gc bench/workloads.js <workload> [--quick]

const assert = require('assert');
const {ProgramRunner, ProgramRunnerError} = require('..');
const {FakeHost, timedRun, peakHeap, now, ms} = require('./lib');
const gen = require('./generate');

const QUICK = process.argv.includes('--quick');

// Repetitions: [timed, warm-up]. --quick divides both by 20 (smoke test only).
const reps = (timed, warmup) => QUICK
    ? [Math.max(3, Math.ceil(timed / 20)), Math.max(1, Math.ceil(warmup / 20))]
    : [timed, warmup];

const HEAP_RUNS = QUICK ? 2 : 10;

const host = new FakeHost();
const NO_LANGUAGE = {name: 'no-language', language: undefined};

const represent = commands => commands.map(command => command.represent());

const writesOf = references => {
    const writes = {};
    references.forEach(reference => writes[reference.referenceTarget] = reference.value);
    return writes;
};

/**
 * Times `raw` under each variant (with / without a language), interleaved run
 * by run and with the order alternating, so drift and JIT state affect every
 * variant alike. `check` verifies a warm-up run's result.
 */
async function measure({raw, variants, valuesFor, timed, warmup, check}) {
    const runs = Object.fromEntries(variants.map(variant => [variant.name, []]));

    for (let i = 0; i < warmup + timed; i++) {
        const order = i % 2 === 0 ? variants : [...variants].reverse();

        for (const variant of order) {
            const {times, result} = await timedRun(host, raw, valuesFor(i), variant.language);

            if (i < warmup && check) {
                check(result, i);
            } else if (i >= warmup) {
                runs[variant.name].push(times);
            }
        }
    }

    const heap = {};

    for (const variant of variants) {
        heap[variant.name] = await peakHeap(host, HEAP_RUNS,
            i => timedRun(host, raw, valuesFor(i), variant.language));
    }

    return variants.map(variant => ({variant: variant.name, runs: runs[variant.name], heap: heap[variant.name]}));
}

const workloads = {
    // 1 + 6: the two evaluation fixtures, each case with its own inputs (round
    // robin), with and without the fixtures' language.
    async realistic() {
        const language = gen.loadLanguage();
        const variants = [NO_LANGUAGE, {name: 'language', language}];
        const cases = [];

        for (const file of ['retention.json', 'irrigation.json']) {
            const fixture = gen.loadFixture(file);
            const [timed, warmup] = reps(5000, 500);
            const results = await measure({
                raw: fixture.program,
                variants,
                valuesFor: i => fixture.cases[i % fixture.cases.length].values,
                timed,
                warmup,
                check: (result, i) => {
                    const expected = fixture.cases[i % fixture.cases.length];
                    assert.deepStrictEqual(represent(result.commands), expected.commands, `${file}: ${expected.name}`);
                    assert.deepStrictEqual(writesOf(result.toUpdate), expected.writes, `${file}: ${expected.name}`);
                }
            });

            for (const r of results) {
                cases.push({
                    case: file.replace('.json', ''),
                    params: {nodes: countNodes(fixture.program.block), inputs: fixture.cases.length},
                    ...r
                });
            }
        }

        return cases;
    },

    // 2 + 6: flat programs of N top-level statements.
    async statements() {
        const language = gen.loadLanguage();
        const variants = [NO_LANGUAGE, {name: 'language', language}];
        const plan = [[10, ...reps(5000, 500)], [100, ...reps(3000, 300)], [1000, ...reps(1000, 100)], [10000, ...reps(100, 10)]];
        const cases = [];

        for (const [statements, timed, warmup] of plan) {
            const {program, nodes, expectedCommands} = gen.flatProgram(statements);
            const results = await measure({
                raw: program,
                variants,
                valuesFor: () => gen.SYNTHETIC_VALUES,
                timed,
                warmup,
                check: result => assert.strictEqual(result.commands.length, expectedCommands)
            });

            for (const r of results) {
                cases.push({case: `${statements} statements`, params: {statements, nodes, depth: 1, commands: expectedCommands}, ...r});
            }
        }

        return cases;
    },

    // 3: If nested `depth` levels deep, about 1,000 statements per program.
    async depth() {
        const cases = [];

        for (const depth of [1, 5, 10, 20, 50]) {
            const chains = gen.chainsFor(depth, 1000);
            const {program, nodes, expectedCommands} = gen.nestedProgram(depth, chains);
            const [timed, warmup] = reps(1000, 100);
            const [r] = await measure({
                raw: program,
                variants: [NO_LANGUAGE],
                valuesFor: () => gen.SYNTHETIC_VALUES,
                timed,
                warmup,
                check: result => assert.strictEqual(result.commands.length, expectedCommands)
            });

            cases.push({case: `depth ${depth}`, params: {depth, chains, nodes, commands: expectedCommands}, ...r});
        }

        return cases;
    },

    // 3, limit: the deepest single If chain that parse + run accepts. The
    // interpreter recurses once per level, so the limit is Node's stack; it
    // depends on whether the code is already optimized (optimized frames are
    // smaller), so each probe runs in a fresh process, cold or after a warm-up.
    async 'depth-limit'() {
        const {spawnSync} = require('child_process');
        const cases = [];

        for (const mode of ['cold', 'warm']) {
            for (const variant of ['no-language', 'language']) {
                const child = spawnSync(process.execPath, [__filename, 'depth-limit-probe', variant, mode], {stdio: ['ignore', 'pipe', 'inherit']});

                if (child.status !== 0) {
                    throw new Error(`depth-limit-probe ${variant} ${mode} failed`);
                }

                cases.push(JSON.parse(child.stdout.toString()).cases);
            }
        }

        return cases;
    },

    async 'depth-limit-probe'(variantName, mode) {
        const variant = variantName === 'language' ? {name: 'language', language: gen.loadLanguage()} : NO_LANGUAGE;
        const attempt = async depth => {
            const {program} = gen.nestedProgram(depth, 1);

            try {
                await timedRun(host, program, gen.SYNTHETIC_VALUES, variant.language);
                return null;
            } catch (error) {
                return describeError(error);
            }
        };

        if (mode === 'warm') {
            const {program} = gen.nestedProgram(50, 20);

            for (let i = 0; i < (QUICK ? 50 : 1000); i++) {
                await timedRun(host, program, gen.SYNTHETIC_VALUES, variant.language);
            }
        }

        // Double from 100 until a depth fails, then bisect.
        let ok = 50;
        let failing = null;
        let failure = null;

        for (let depth = 100; depth <= 1 << 20; depth *= 2) {
            const error = await attempt(depth);

            if (error) {
                failing = depth;
                failure = error;
                break;
            }

            ok = depth;
        }

        if (failing !== null) {
            while (failing - ok > 1) {
                const middle = Math.floor((ok + failing) / 2);
                const error = await attempt(middle);

                if (error) {
                    failing = middle;
                    failure = error;
                } else {
                    ok = middle;
                }
            }
        }

        return {
            case: `depth limit (${mode})`,
            variant: variant.name,
            params: {mode, deepestAccepted: ok, shallowestRejected: failing},
            failure,
            runs: []
        };
    },

    // 4: N copies of the irrigation program, parsed and run one after another
    // in one loop, as the ACADA job ran the programs it loaded. Program i gets
    // the inputs of the fixture's case i mod 6. No language, as in ACADA.
    async programs() {
        const fixture = gen.loadFixture('irrigation.json');
        const plan = [[1, ...reps(3000, 300)], [10, ...reps(500, 50)], [100, ...reps(100, 10)], [1000, ...reps(50, 5)]];
        const cases = [];

        for (const [count, timed, warmup] of plan) {
            // Separate objects, as if each came from the database.
            const copies = Array.from({length: count}, () => JSON.parse(JSON.stringify(fixture.program)));
            const batch = async perProgram => {
                const t0 = now();

                for (let i = 0; i < count; i++) {
                    const {times} = await timedRun(host, copies[i], fixture.cases[i % fixture.cases.length].values, undefined);

                    if (perProgram) {
                        perProgram.push(times);
                    }
                }

                return ms(t0, now());
            };

            const batches = [];
            const perProgram = [];

            for (let b = 0; b < warmup + timed; b++) {
                const measured = b >= warmup;
                const total = await batch(measured ? perProgram : null);

                if (measured) {
                    batches.push(total);
                }
            }

            const heap = await peakHeap(host, QUICK ? 1 : 3, () => batch(null));

            cases.push({
                case: `${count} programs`,
                variant: 'no-language',
                params: {programs: count, nodes: countNodes(fixture.program.block)},
                batches,
                runs: perProgram,
                heap
            });
        }

        return cases;
    },

    // 5: a While running N iterations (a binary counter, see generate.js),
    // and the first count over the cap, which the interpreter must reject.
    async loops() {
        const language = gen.loopLanguage();
        const values = gen.loopValues();
        const plan = [[10, ...reps(3000, 300)], [100, ...reps(1000, 100)], [1000, ...reps(300, 30)], [10000, ...reps(60, 6)]];
        const cases = [];

        // The programs are valid against the language (checked once, untimed).
        for (const [iterations] of [...plan, [10001]]) {
            const {program} = gen.loopProgram(iterations);
            const {violations} = validated(program, language);
            assert.deepStrictEqual(violations, [], `loop ${iterations}`);
        }

        for (const [iterations, timed, warmup] of plan) {
            const {program, nodes} = gen.loopProgram(iterations);
            const [r] = await measure({
                raw: program,
                variants: [NO_LANGUAGE],
                valuesFor: () => values,
                timed,
                warmup,
                check: result => {
                    assert.strictEqual(result.commands.length, iterations);
                    // Every bit the counter ever reached is written; it ends at `iterations`.
                    const written = Math.floor(Math.log2(iterations)) + 1;
                    assert.deepStrictEqual(writesOf(result.toUpdate),
                        Object.fromEntries(Array.from({length: written}, (_, i) =>
                            [`90.b${i}`, String((iterations >> i) & 1)])));
                }
            });

            cases.push({case: `${iterations} iterations`, params: {iterations, nodes}, ...r});
        }

        // 10,001 iterations: parse + run until the rejection, timed the same way.
        const iterations = 10001;
        const {program, nodes} = gen.loopProgram(iterations);
        const [timed, warmup] = reps(60, 6);
        const runs = [];
        let failure = null;

        for (let i = 0; i < warmup + timed; i++) {
            host.use(values);
            host.reset();
            const t0 = now();

            try {
                const runner = new ProgramRunner().setReferenceManager(host).setCommander(host);
                runner.parseProgram(program);
                await runner.run(false);
            } catch (error) {
                const t1 = now();
                failure = describeError(error);
                assert.ok(error instanceof ProgramRunnerError && error.phase === 'evaluate', failure.message);
                assert.strictEqual(host.sent, null, 'no command may be sent');

                if (i >= warmup) {
                    runs.push({total: ms(t0, t1)});
                }

                continue;
            }

            assert.fail('10,001 iterations were not rejected');
        }

        cases.push({case: `${iterations} iterations (rejected)`, variant: 'no-language', params: {iterations, nodes}, failure, runs});

        return cases;
    }
};

const validated = (program, language) => ({violations: require('..').validateProgram(program, language)});

const describeError = error => ({
    phase: error instanceof ProgramRunnerError ? error.phase : null,
    name: (error && error.cause && error.cause.name) || (error && error.name),
    message: String(error && error.message).slice(0, 300)
});

function countNodes(block) {
    return block.reduce((sum, statement) =>
        sum + 1 + (Array.isArray(statement.block) ? countNodes(statement.block) : 0), 0);
}

async function main() {
    const name = process.argv[2];

    if (!workloads[name]) {
        throw new Error(`Unknown workload "${name}"; one of ${Object.keys(workloads).join(', ')}`);
    }

    const cases = await workloads[name](...process.argv.slice(3).filter(arg => !arg.startsWith('--')));
    process.stdout.write(JSON.stringify({workload: name, quick: QUICK, cases}));
}

main().catch(error => {
    console.error(error);
    process.exit(1);
});
