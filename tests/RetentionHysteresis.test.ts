import {describe, it} from 'mocha';
import {deepStrictEqual, ok, strictEqual} from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import {ProgramRunner} from '../src/ProgramRunner';
import {IReferenceManager} from '../src/IReferenceManager';
import {ICommander} from '../src/ICommander';
import {ReferencedValue, ReferencedValueItemsAsObject} from '../src/ReferencedValue';
import {Command} from '../src/Command';
import {ValueType} from '../src/ValueType';
import {Language} from '../src/Language';
import {MockReferencedValue} from './MockReferencedValue';

// The rainwater retention program with one 50 % threshold (retention.json,
// the paper's Figure 4) against the same program with a 40/60 band
// (retention-hysteresis.json), both from the shared evaluation fixtures. A
// simulated host runs them the way a scheduler would, once per tick, against
// a simulated tank and relay:
//
//  - noisy readings: the level sensor is noisy and the relay reports its new
//    state before the next run. Counts relay switches.
//  - delayed relay feedback: the relay switches at once, but the state the
//    program reads changes only k runs after the command. Counts commands that
//    repeat the relay's current state (duplicates), and runs that should have
//    switched the relay but sent nothing because the stale state already
//    matched (missed).
//
// Hysteresis is a property of the program (the relay state parameter is its
// memory). Deduplication and a minimum switching interval are not: IoTiX
// sends every command a run produces (Section 2.4), so they belong to the
// host. Two optional host filters show where they would go.
//
// Everything is deterministic: the noise comes from a seeded generator and
// the counts below are exact. Set IOTIX_HYSTERESIS_TRACE=1 to print the
// runs.

type RelayState = 'open' | 'close';

type Fixture = {language: string; program: {block: any[]}};

const fixturesDirectory = path.join(__dirname, '..', 'iotix-shared-tests', 'fixtures', 'evaluation');
const readJson = (file: string) => JSON.parse(fs.readFileSync(path.join(fixturesDirectory, file), 'utf8'));
const programs: {[name: string]: Fixture} = {
    'retention.json': readJson('retention.json'),
    'retention-hysteresis.json': readJson('retention-hysteresis.json'),
};
const language: Language = readJson('language.json');

const LEVEL = '21.lvl_measurement_percentage_full';
const RELAY = '22.relay1';
const SET_RELAY = '22.1.setRelay1';

// mulberry32: a small seeded PRNG, so the "noisy" sequences are fixed.
function seededRandom(seed: number): () => number {
    let state = seed >>> 0;

    return () => {
        state = (state + 0x6D2B79F5) >>> 0;
        let t = state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

const round1 = (value: number) => Math.round(value * 10) / 10;

// Uniform noise in [-amplitude, amplitude], rounded to 0.1 %.
function noisy(trueLevels: number[], amplitude: number, seed: number): number[] {
    const random = seededRandom(seed);

    return trueLevels.map(level => round1(level + (random() * 2 - 1) * amplitude));
}

const RUNS = 200;
const NOISE = 5;
const SEED = 17;

// The level sits at the threshold: 50 % ± 5.
const aroundHalf = noisy(Array(RUNS).fill(50), NOISE, SEED);

// The tank fills from 30 % to 70 % and drains back (0.4 % per run), ± 5:
// one real crossing of the threshold each way. Without noise it isolates
// the effect of delayed feedback.
const ramp = Array.from({length: RUNS}, (_, run) => round1(30 + 40 * (1 - Math.abs(run - RUNS / 2) / (RUNS / 2))));
const fillAndDrain = noisy(ramp, NOISE, SEED);

// The relay state each program commands at a level, or null inside the band.
const commandedState: {[program: string]: (level: number) => RelayState | null} = {
    'retention.json': level => level > 50 ? 'close' : 'open',
    'retention-hysteresis.json': level => level > 60 ? 'close' : level < 40 ? 'open' : null,
};

type HostFilter =
    | {kind: 'none'}
    // Drop a command that repeats the state last commanded to the relay.
    | {kind: 'deduplicate'}
    // Drop a command that would switch the relay sooner than `runs` runs
    // after its last switch. The program asks again on the next run.
    | {kind: 'minimumInterval'; runs: number};

type RunRecord = {
    run: number;
    level: number;
    seen: RelayState;        // relay state the program read
    actual: RelayState;      // relay state before this run's commands
    sent: RelayState | null; // command the program produced
    effect: 'switch' | 'duplicate' | 'dropped' | null;
};

// A host with one level sensor and one relay. Commands reach the relay at
// once; the relay's reported state (what load() returns) follows k runs
// later: a command sent in run t is first seen in run t + k. k = 1 is
// immediate feedback (seen in the very next run).
class SimulatedHost implements IReferenceManager, ICommander {
    actual: RelayState = 'open';
    reported: RelayState = 'open';
    lastSwitch = -Infinity;
    run = 0;
    level = 0;
    records: RunRecord[] = [];
    private pending: {visibleAt: number; state: RelayState}[] = [];
    private readonly k: number;
    private readonly filter: HostFilter;

    constructor(k: number, filter: HostFilter) {
        ok(k >= 1, 'k counts runs from the command to the first run that sees it');
        this.k = k;
        this.filter = filter;
    }

    startRun(run: number, level: number): void {
        this.run = run;
        this.level = level;

        while (this.pending.length > 0 && this.pending[0].visibleAt <= run) {
            this.reported = this.pending.shift()!.state;
        }

        this.records.push({run, level, seen: this.reported, actual: this.actual, sent: null, effect: null});
    }

    async load(references: ReferencedValueItemsAsObject[]): Promise<ReferencedValue[]> {
        return references.map(({deviceId, parameterName}) => {
            const target = `${deviceId}.${parameterName}`;
            const value = target === LEVEL ? this.level : this.reported;

            return Object.assign(new MockReferencedValue(), {
                deviceId,
                parameterName,
                type: typeof value === 'number' ? ValueType.Number : ValueType.String,
                value,
            });
        });
    }

    async sendCommands(_dry: boolean, commands: Command[]): Promise<void> {
        const record = this.records[this.records.length - 1];

        for (const command of commands) {
            const {name, params} = command.represent();
            strictEqual(name, SET_RELAY);
            strictEqual(record.sent, null, 'one command per run');
            const state: RelayState = params[0];
            record.sent = state;

            if (this.filter.kind === 'deduplicate' && state === this.actual) {
                record.effect = 'dropped';
                continue;
            }

            if (this.filter.kind === 'minimumInterval' && state !== this.actual
                && this.run - this.lastSwitch < this.filter.runs) {
                record.effect = 'dropped';
                continue;
            }

            if (state === this.actual) {
                record.effect = 'duplicate';
            } else {
                record.effect = 'switch';
                this.actual = state;
                this.lastSwitch = this.run;
            }

            this.pending.push({visibleAt: this.run + this.k, state});
        }
    }

    async store(references: ReferencedValue[]): Promise<void> {
        deepStrictEqual(references, [], 'the retention programs write nothing');
    }
}

async function simulate(program: string, levels: number[], k: number, filter: HostFilter = {kind: 'none'}) {
    const host = new SimulatedHost(k, filter);

    for (let run = 0; run < levels.length; run++) {
        host.startRun(run, levels[run]);
        // Parsed and validated on every run, as a host loading the stored
        // program and the current language for each scheduled run would.
        await new ProgramRunner()
            .setReferenceManager(host)
            .setCommander(host)
            .setLanguage(language)
            .parseProgram(programs[program].program)
            .run(false);
    }

    const count = (effect: RunRecord['effect']) => host.records.filter(r => r.effect === effect).length;
    const wanted = commandedState[program];

    return {
        records: host.records,
        switches: count('switch'),
        duplicates: count('duplicate'),
        dropped: count('dropped'),
        commands: host.records.filter(r => r.sent !== null).length,
        // Runs whose reading asked to switch the relay, but which sent
        // nothing because they read a stale state that already matched.
        missed: host.records.filter(r => r.sent === null && wanted(r.level) !== null
            && wanted(r.level) !== r.actual).length,
    };
}

type Result = Awaited<ReturnType<typeof simulate>>;

const formatRun = (r: RunRecord) =>
    `${String(r.run).padStart(4)}  ${r.level.toFixed(1).padStart(5)}  ${r.seen.padEnd(5)}  ${r.actual.padEnd(5)}  `
    + `${r.sent === null ? '-' : `setRelay1(${r.sent})`}${r.effect ? `  ${r.effect}` : ''}`;

function trace(title: string, result: Result, from: number, to: number): void {
    if (!process.env.IOTIX_HYSTERESIS_TRACE) {
        return;
    }

    console.log(`\n${title}: ${result.switches} switches, ${result.duplicates} duplicates, `
        + `${result.missed} missed, ${result.dropped} dropped`);
    console.log(' run  level  seen   relay  command');
    result.records.slice(from, to).forEach(r => console.log(formatRun(r)));
}

// Runs where the relay state the program read differs from the relay's.
const stale = (r: RunRecord) => r.seen !== r.actual;

describe('Retention with one threshold vs hysteresis, simulated host', () => {
    it('uses level sequences that cross the threshold and stay within the noise', () => {
        strictEqual(aroundHalf.length, RUNS);
        ok(aroundHalf.every(level => level >= 45 && level <= 55));
        ok(fillAndDrain.every(level => level >= 25 && level <= 75));
        ok(aroundHalf.filter(level => level > 50).length > 80 && aroundHalf.filter(level => level <= 50).length > 80);
    });

    describe('noisy readings, relay feedback before the next run (k = 1)', () => {
        it('level at 50 % ± 5: one threshold chatters, hysteresis never switches', async () => {
            const single = await simulate('retention.json', aroundHalf, 1);
            const band = await simulate('retention-hysteresis.json', aroundHalf, 1);
            trace('around 50 %, retention.json', single, 0, 12);

            strictEqual(single.switches, 106);
            strictEqual(band.switches, 0);
            // With immediate feedback every command switches the relay, and
            // every run that should switch it does.
            strictEqual(single.duplicates + band.duplicates, 0);
            strictEqual(single.missed + band.missed, 0);
            // A switch whenever the reading lands on the other side of 50.
            const crossings = aroundHalf.filter((level, run) =>
                (level > 50) !== (run === 0 ? false : aroundHalf[run - 1] > 50)).length;
            strictEqual(single.switches, crossings);
        });

        it('tank fills and drains: hysteresis switches once each way, one threshold many times', async () => {
            const single = await simulate('retention.json', fillAndDrain, 1);
            const band = await simulate('retention-hysteresis.json', fillAndDrain, 1);
            trace('fill and drain, retention.json', single, 40, 70);
            trace('fill and drain, retention-hysteresis.json', band, 70, 80);

            strictEqual(single.switches, 10);
            strictEqual(band.switches, 2);
            deepStrictEqual(band.records.filter(r => r.effect === 'switch').map(r => r.sent), ['close', 'open']);
            // The band (20 %) is wider than the noise (10 % peak to peak), so
            // a reading inside it can never undo a switch.
            const switchRuns = band.records.filter(r => r.effect === 'switch');
            ok(switchRuns[0].level > 60 && switchRuns[1].level < 40);
        });

        it('a host-side minimum switching interval also limits the single threshold', async () => {
            const limited = await simulate('retention.json', aroundHalf, 1, {kind: 'minimumInterval', runs: 10});
            const switchRuns = limited.records.filter(r => r.effect === 'switch').map(r => r.run);

            strictEqual(limited.switches, 19);
            ok(switchRuns.every((run, i) => i === 0 || run - switchRuns[i - 1] >= 10));
            // The program keeps asking; the host drops what comes too soon.
            strictEqual(limited.dropped, 91);
        });
    });

    describe('delayed relay feedback (k = 3)', () => {
        const K = 3;

        for (const program of ['retention.json', 'retention-hysteresis.json']) {
            it(`${program}: resends the command while the program still reads the old state`, async () => {
                const delayed = await simulate(program, fillAndDrain, K);
                const immediate = await simulate(program, fillAndDrain, 1);
                trace(`fill and drain, k = ${K}, ${program}`, delayed,
                    program === 'retention.json' ? 44 : 70, program === 'retention.json' ? 60 : 80);

                strictEqual(immediate.duplicates + immediate.missed, 0);
                ok(delayed.duplicates > 0);
                // Every duplicate comes from a run that read a stale state ...
                ok(delayed.records.filter(r => r.effect === 'duplicate').every(stale));
                // ... and every stale run whose reading still asks for the
                // relay's new state resends it. (A stale run that sent nothing
                // read a level that asked for the old state, or, with
                // hysteresis, a level inside the band.)
                for (const r of delayed.records.filter(stale)) {
                    const wanted = commandedState[program](r.level);

                    if (wanted === r.actual) {
                        strictEqual(r.sent, r.actual, `run ${r.run}`);
                    } else {
                        strictEqual(r.sent, null, `run ${r.run}`);
                    }
                }
            });
        }

        for (const program of ['retention.json', 'retention-hysteresis.json']) {
            it(`${program} without noise: each switch is followed by exactly k - 1 duplicates`, async () => {
                const delayed = await simulate(program, ramp, K);
                trace(`ramp without noise, k = ${K}, ${program}`, delayed,
                    program === 'retention.json' ? 49 : 74, program === 'retention.json' ? 55 : 80);
                const commandRuns = delayed.records.filter(r => r.sent !== null);
                const switchRuns = commandRuns.filter(r => r.effect === 'switch').map(r => r.run);

                strictEqual(delayed.switches, 2);
                strictEqual(delayed.duplicates, 2 * (K - 1));
                strictEqual(delayed.missed, 0);
                deepStrictEqual(commandRuns.map(r => r.run),
                    ([] as number[]).concat(...switchRuns.map(run => [run, run + 1, run + 2])));
                deepStrictEqual(commandRuns.map(r => r.sent), ['close', 'close', 'close', 'open', 'open', 'open']);
            });
        }

        it('counts both sequences; a host that deduplicates sends no duplicates and switches the same', async () => {
            const counts: {[run: string]: number[]} = {};

            for (const [sequence, levels] of [['fill and drain', fillAndDrain], ['around 50 %', aroundHalf]] as [string, number[]][]) {
                for (const program of ['retention.json', 'retention-hysteresis.json']) {
                    const delayed = await simulate(program, levels, K);
                    const deduplicated = await simulate(program, levels, K, {kind: 'deduplicate'});

                    counts[`${sequence}, ${program}`] = [delayed.switches, delayed.duplicates, delayed.missed];
                    strictEqual(deduplicated.duplicates, 0);
                    strictEqual(deduplicated.dropped, delayed.duplicates);
                    // Dropping a duplicate changes nothing the relay does.
                    deepStrictEqual(deduplicated.records.map(r => r.actual), delayed.records.map(r => r.actual));
                }
            }

            // [switches, duplicates, missed]
            deepStrictEqual(counts, {
                'fill and drain, retention.json': [8, 7, 9],
                'fill and drain, retention-hysteresis.json': [2, 1, 0],
                'around 50 %, retention.json': [50, 51, 49],
                'around 50 %, retention-hysteresis.json': [0, 0, 0],
            });
        });
    });
});
