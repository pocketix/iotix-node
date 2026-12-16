import {describe} from 'mocha';
import {deepStrictEqual, notStrictEqual, strictEqual} from 'assert';
import {ProgramRunner} from '../src/ProgramRunner';
import {ProgramRunnerError} from '../src/ProgramRunnerError';
import {IReferenceManager} from '../src/IReferenceManager';
import {ICommander} from '../src/ICommander';
import {ReferencedValue, ReferencedValueItemsAsObject} from '../src/ReferencedValue';
import {Command} from '../src/Command';
import {MockReferencedValue} from './MockReferencedValue';

// Tests for the execution guarantees stated in the IoTiX paper, Section 2.4:
//
//  (a) every referenced device parameter is loaded once through
//      IReferenceManager, and evaluation reads only this snapshot;
//  (b) commands are collected into an ordered list and passed in a single
//      awaited call to ICommander;
//  (c) updated parameters are stored only if dispatch succeeds;
//  (d) a Write updates the snapshot, so later conditions in the same run see it;
//  (e) the integrating system coordinates runs - IoTiX does not arbitrate
//      conflicting commands, deduplicate triggers or handle timeouts, retries
//      or partial failures; it reports each error with its phase.
//
// The fakes below record every host call with a sequence number in a shared
// CallLog, so tests can assert the exact interleaving of calls (also across
// concurrent runs). Timing is controlled with deferred promises only - no
// timers or sleeps.

type HostCall = 'load' | 'sendCommands' | 'store';

interface LoggedCall {
    seq: number;
    who: string;
    call: HostCall | 'note';
    args: string[];
}

class CallLog {
    public readonly calls: LoggedCall[] = [];

    record(who: string, call: HostCall | 'note', args: string[]): void {
        this.calls.push({seq: this.calls.length + 1, who, call, args});
    }

    names(): string[] {
        return this.calls.map(c => c.call === 'note' ? 'note' : `${c.who}.${c.call}`);
    }

    count(who: string, call: HostCall): number {
        return this.calls.filter(c => c.who === who && c.call === call).length;
    }

    trace(): string[] {
        return this.calls.map(c => c.call === 'note'
            ? `#${c.seq} -- ${c.args.join(' ')}`
            : `#${c.seq} ${c.who}.${c.call}(${c.args.join(', ')})`);
    }
}

interface Deferred<T> {
    promise: Promise<T>;
    resolve: (value: T) => void;
    reject: (reason: unknown) => void;
}

function deferred<T = void>(): Deferred<T> {
    let resolve!: (value: T) => void;
    let reject!: (reason: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });

    return {promise, resolve, reject};
}

// Lets every pending promise continuation run (setImmediate fires after the
// microtask queue is empty). Not a delay: nothing here waits on wall-clock time.
function drainMicrotasks(): Promise<void> {
    return new Promise(resolve => setImmediate(resolve));
}

function referencedValue(target: string, value: any): MockReferencedValue {
    const {deviceId, parameterName} = ReferencedValue.fromReferenceTarget(target);
    const item = new MockReferencedValue();
    item.deviceId = deviceId;
    item.parameterName = parameterName;
    item.value = value;
    item.dirty = false;
    return item;
}

/** The host's device/parameter state that IReferenceManager reads from and writes to. */
class FakeBackingStore {
    public readonly objects = new Map<string, MockReferencedValue>();

    constructor(initial: { [target: string]: any }) {
        Object.entries(initial).forEach(([target, value]) => this.set(target, value));
    }

    get(target: string): any {
        return this.objects.get(target)?.value;
    }

    // Replaces the stored object rather than mutating it, so objects handed
    // out by load() earlier keep whatever state the run left them in.
    set(target: string, value: any): void {
        this.objects.set(target, referencedValue(target, value));
    }
}

class FakeReferenceManager implements IReferenceManager {
    public readonly loaded: ReferencedValue[][] = [];
    public readonly stored: ReferencedValue[][] = [];
    public readonly storeDryFlags: boolean[] = [];

    private readonly log: CallLog;
    private readonly backing: FakeBackingStore;
    private readonly who: string;
    private readonly opts: {
        // Return the backing store's own objects instead of copies.
        live?: boolean;
        // Runs after load() has produced its result but before the
        // runner's continuation (i.e. before evaluation) gets it.
        afterLoad?: () => void;
        load?: () => Promise<void>;
        store?: () => Promise<void>;
    };

    constructor(log: CallLog, backing: FakeBackingStore, who: string = 'host', opts: FakeReferenceManager['opts'] = {}) {
        this.log = log;
        this.backing = backing;
        this.who = who;
        this.opts = opts;
    }

    load(references: ReferencedValueItemsAsObject[]): Promise<ReferencedValue[]> {
        const targets = references.map(r => ReferencedValue.createReferenceTarget(r.deviceId, r.parameterName));
        this.log.record(this.who, 'load', targets);

        if (this.opts.load) {
            return this.opts.load().then(() => []);
        }

        const result = targets
            .filter(target => this.backing.objects.has(target))
            .map(target => {
                const stored = this.backing.objects.get(target) as MockReferencedValue;
                return this.opts.live ? stored : referencedValue(target, stored.value);
            });
        this.loaded.push(result);

        const promise = Promise.resolve(result);

        if (this.opts.afterLoad) {
            // Registered before ProgramRunner awaits the promise, so it runs first.
            promise.then(this.opts.afterLoad);
        }

        return promise;
    }

    store(references: ReferencedValue[], dry: boolean): Promise<void> {
        this.log.record(this.who, 'store', references.map(r => `${r.referenceTarget}=${JSON.stringify(r.value)}`));
        this.stored.push(references);
        this.storeDryFlags.push(dry);

        // Behaves like a host should: a dry run's values are not persisted.
        const persist = () => {
            if (!dry) {
                references.forEach(r => this.backing.set(r.referenceTarget, r.value));
            }
        };

        if (this.opts.store) {
            return this.opts.store().then(persist);
        }

        persist();
        return Promise.resolve();
    }
}

class FakeCommander implements ICommander {
    public readonly batches: string[][] = [];
    public readonly dryFlags: boolean[] = [];
    public readonly pending: Deferred<void>[] = [];

    private readonly log: CallLog;
    private readonly who: string;
    private readonly opts: {
        // Each call returns an unresolved deferred promise, kept in `pending`.
        hold?: boolean;
        send?: (dry: boolean, commands: Command[]) => Promise<void>;
    };

    constructor(log: CallLog, who: string = 'host', opts: FakeCommander['opts'] = {}) {
        this.log = log;
        this.who = who;
        this.opts = opts;
    }

    sendCommands(dry: boolean, commands: Command[]): Promise<void> {
        const names = commands.map(c => c.represent().name);
        this.log.record(this.who, 'sendCommands', names);
        this.batches.push(names);
        this.dryFlags.push(dry);

        if (this.opts.send) {
            return this.opts.send(dry, commands);
        }

        if (this.opts.hold) {
            const d = deferred<void>();
            this.pending.push(d);
            return d.promise;
        }

        return Promise.resolve();
    }
}

// Program building blocks, in the shape the editors save.
const cmd = (name: string) => ({name, params: []});
const write = (target: string, value: any) => ({name: 'write', params: [target, value]});
const ifThen = (condition: string, block: any[]) => ({name: 'if', condition, block});
const elseThen = (block: any[]) => ({name: 'else', condition: '', block});
const fork = (...branches: any[]) => ({name: 'fork', block: branches, condition: ''});

function runnerFor(program: any[], references: IReferenceManager, commander: ICommander): ProgramRunner {
    return new ProgramRunner()
        .setReferenceManager(references)
        .setCommander(commander)
        .parseProgram({block: program});
}

async function rejectionOf(promise: Promise<unknown>): Promise<any> {
    try {
        await promise;
    } catch (e) {
        return e;
    }

    throw new Error('Expected the promise to reject');
}

describe('ProgramRunner guarantee (a): one load, evaluation reads only the snapshot', () => {
    it('loads a parameter referenced several times exactly once, in a single load() call', async () => {
        const log = new CallLog();
        const backing = new FakeBackingStore({'5.temp': 22, '6.mode': 'day'});
        const references = new FakeReferenceManager(log, backing);
        const commander = new FakeCommander(log);

        // 5.temp is read three times, 6.mode is read once and written once.
        const program = [
            fork(
                ifThen('5.temp > 20 && 5.temp < 30', [
                    ifThen('5.temp !== 25', [cmd('3.1.open')])
                ]),
                elseThen([cmd('3.1.close')])
            ),
            ifThen('6.mode === \'day\'', [write('6.mode', 'night')])
        ];

        await runnerFor(program, references, commander).run();

        strictEqual(log.count('host', 'load'), 1);
        deepStrictEqual(log.calls[0].args, ['5.temp', '6.mode']);
        // No other reads of device state happen during evaluation.
        deepStrictEqual(log.names(), ['host.load', 'host.sendCommands', 'host.store']);
        deepStrictEqual(commander.batches, [['3.1.open']]);
    });

    it('decides on the loaded snapshot even when the backing store changes after load() returns', async () => {
        const log = new CallLog();
        const backing = new FakeBackingStore({'5.temp': 22});
        const references = new FakeReferenceManager(log, backing, 'host', {
            afterLoad: () => {
                backing.set('5.temp', 35);
                log.record('host', 'note', ['backing store: 5.temp 22 -> 35']);
            }
        });
        const commander = new FakeCommander(log);

        // Reads 5.temp in two separate conditions; with the snapshot (22)
        // only the first fires, with the changed store (35) only the second
        // and third would.
        const program = [
            fork(
                ifThen('5.temp < 30', [cmd('3.1.open')]),
                elseThen([cmd('3.1.close')])
            ),
            ifThen('5.temp >= 30', [cmd('9.1.alarm')])
        ];

        await runnerFor(program, references, commander).run();

        // The change happened before dispatch (and so before evaluation,
        // which runs synchronously right before sendCommands)...
        deepStrictEqual(log.names(), ['host.load', 'note', 'host.sendCommands', 'host.store']);
        strictEqual(backing.get('5.temp'), 35);
        // ...yet every decision follows the loaded value 22.
        deepStrictEqual(commander.batches, [['3.1.open']]);
    });

    it('does not mutate the objects load() returned (Program evaluates on copies)', async () => {
        const log = new CallLog();
        const backing = new FakeBackingStore({'5.temp': 22, '6.mode': 'day'});
        // Hand the runner the host's own objects, as a host with a shared
        // device-state cache would.
        const references = new FakeReferenceManager(log, backing, 'host', {live: true});
        const commander = new FakeCommander(log);
        const program = [
            ifThen('5.temp < 30', [write('6.mode', 'night'), cmd('3.1.open')])
        ];

        await runnerFor(program, references, commander).run();

        const [loaded] = references.loaded;
        // The runner really got the host's own object (5.temp was not stored).
        strictEqual(loaded[0], backing.objects.get('5.temp'));
        deepStrictEqual(loaded.map(r => [r.referenceTarget, r.value, r.dirty]), [
            ['5.temp', 22, false],
            ['6.mode', 'day', false]
        ]);

        const [stored] = references.stored;
        deepStrictEqual(stored.map(r => [r.referenceTarget, r.value, r.dirty]), [['6.mode', 'night', true]]);
        notStrictEqual(stored[0], loaded[1]);
    });
});

describe('ProgramRunner guarantee (b): one ordered, awaited sendCommands() call', () => {
    it('sends all commands from nested blocks in one call, in top-to-bottom program order', async () => {
        const log = new CallLog();
        const backing = new FakeBackingStore({'5.temp': 22, '6.mode': 'day', '1.flag': 0});
        const references = new FakeReferenceManager(log, backing);
        const commander = new FakeCommander(log);

        const program = [
            cmd('1.1.first'),
            fork(
                ifThen('5.temp > 20', [
                    cmd('2.1.second'),
                    ifThen('6.mode === \'day\'', [cmd('2.1.third')]),
                    cmd('2.1.fourth')
                ]),
                elseThen([cmd('2.1.never')])
            ),
            {
                name: 'switch',
                condition: '',
                block: [
                    {name: 'case', condition: '6.mode === \'night\'', block: [cmd('3.1.never')]},
                    {name: 'default', condition: '', block: [cmd('3.1.fifth')]}
                ]
            },
            {
                name: 'while',
                condition: '1.flag === 0',
                block: [cmd('4.1.sixth'), write('1.flag', 1)]
            },
            cmd('5.1.seventh')
        ];

        await runnerFor(program, references, commander).run();

        strictEqual(log.count('host', 'sendCommands'), 1);
        deepStrictEqual(commander.batches, [[
            '1.1.first', '2.1.second', '2.1.third', '2.1.fourth', '3.1.fifth', '4.1.sixth', '5.1.seventh'
        ]]);
    });

    it('does not resolve run() until the sendCommands() promise resolves', async () => {
        const log = new CallLog();
        const backing = new FakeBackingStore({'5.temp': 22});
        const references = new FakeReferenceManager(log, backing);
        const commander = new FakeCommander(log, 'host', {hold: true});

        let settled = false;
        const run = runnerFor([ifThen('5.temp < 30', [cmd('3.1.open')])], references, commander)
            .run()
            .then(result => {
                settled = true;
                return result;
            });

        await drainMicrotasks();

        strictEqual(commander.pending.length, 1);
        strictEqual(settled, false);
        deepStrictEqual(log.names(), ['host.load', 'host.sendCommands']);

        commander.pending[0].resolve();
        const {commands} = await run;

        strictEqual(settled, true);
        deepStrictEqual(commands.map(c => c.represent().name), ['3.1.open']);
        deepStrictEqual(log.names(), ['host.load', 'host.sendCommands', 'host.store']);
    });
});

describe('ProgramRunner guarantee (c): store only after successful dispatch', () => {
    it('calls load -> sendCommands -> store and stores exactly the written parameters', async () => {
        const log = new CallLog();
        const backing = new FakeBackingStore({'5.temp': 22, '6.mode': 'day', '7.count': 0, '8.level': 3});
        const references = new FakeReferenceManager(log, backing);
        const commander = new FakeCommander(log);

        // 5.temp is only read; 6.mode and 8.level are written; the write to
        // 7.count sits in a branch that is not taken.
        const program = [
            fork(
                ifThen('5.temp < 30', [write('6.mode', 'night'), cmd('3.1.open')]),
                elseThen([write('7.count', 1)])
            ),
            write('8.level', 4)
        ];

        await runnerFor(program, references, commander).run();

        deepStrictEqual(log.trace(), [
            '#1 host.load(5.temp, 6.mode, 7.count, 8.level)',
            '#2 host.sendCommands(3.1.open)',
            '#3 host.store(6.mode="night", 8.level=4)'
        ]);
        deepStrictEqual(commander.dryFlags, [false]);
        deepStrictEqual(references.storeDryFlags, [false]);
        deepStrictEqual(backing.get('6.mode'), 'night');
        deepStrictEqual(backing.get('7.count'), 0);
        deepStrictEqual(backing.get('8.level'), 4);
    });

    it('never calls store() when sendCommands() rejects, and reports phase "sendCommands"', async () => {
        const log = new CallLog();
        const backing = new FakeBackingStore({'6.mode': 'day'});
        const references = new FakeReferenceManager(log, backing);
        const commander = new FakeCommander(log, 'host', {
            send: () => Promise.reject(new Error('broker unavailable'))
        });

        const error = await rejectionOf(
            runnerFor([write('6.mode', 'night'), cmd('3.1.open')], references, commander).run()
        );

        strictEqual(error instanceof ProgramRunnerError, true);
        strictEqual(error.phase, 'sendCommands');
        strictEqual(error.cause.message, 'broker unavailable');
        strictEqual(log.count('host', 'store'), 0);
        strictEqual(backing.get('6.mode'), 'day');
    });

    it('never calls store() after a partial dispatch; only the host knows which commands went out', async () => {
        const log = new CallLog();
        const backing = new FakeBackingStore({'6.mode': 'day'});
        const references = new FakeReferenceManager(log, backing);
        const accepted: string[] = [];
        const commander = new FakeCommander(log, 'host', {
            send: async (_dry, commands) => {
                for (const command of commands) {
                    const name = command.represent().name;

                    if (accepted.length === 1) {
                        throw new Error(`device ${command.deviceId} did not acknowledge ${name}`);
                    }

                    accepted.push(name);
                    log.record('host', 'note', [`device ${command.deviceId} accepted ${name}`]);
                }
            }
        });

        const program = [write('6.mode', 'night'), cmd('3.1.open'), cmd('4.1.on'), cmd('5.1.off')];
        const error = await rejectionOf(runnerFor(program, references, commander).run());

        strictEqual(error instanceof ProgramRunnerError, true);
        strictEqual(error.phase, 'sendCommands');
        strictEqual(error.cause.message, 'device 4 did not acknowledge 4.1.on');
        deepStrictEqual(log.trace(), [
            '#1 host.load(6.mode)',
            '#2 host.sendCommands(3.1.open, 4.1.on, 5.1.off)',
            '#3 -- device 3 accepted 3.1.open'
        ]);
        // The Write is not persisted, although one command reached a device.
        strictEqual(backing.get('6.mode'), 'day');
        // The interpreter's error carries the phase and the host's own error,
        // nothing about which commands were delivered: that is known only to
        // the commander (here: `accepted`).
        deepStrictEqual(Object.keys(error).sort(), ['cause', 'name', 'phase']);
        deepStrictEqual(accepted, ['3.1.open']);
    });
});

describe('ProgramRunner guarantee (d): a Write is visible within its run only', () => {
    it('lets a later If see a value written earlier in the same run, deciding the command', async () => {
        const program = [
            write('6.mode', 'night'),
            fork(
                ifThen('6.mode === \'night\'', [cmd('3.1.close')]),
                elseThen([cmd('3.1.open')])
            )
        ];
        // Same program without the Write, as a control.
        const control = program.slice(1);

        const log = new CallLog();
        const commander = new FakeCommander(log);

        await runnerFor(program, new FakeReferenceManager(log, new FakeBackingStore({'6.mode': 'day'})), commander).run();
        await runnerFor(control, new FakeReferenceManager(log, new FakeBackingStore({'6.mode': 'day'})), commander).run();

        deepStrictEqual(commander.batches, [['3.1.close'], ['3.1.open']]);
    });

    it('keeps the written value out of the backing store until store() is called', async () => {
        const log = new CallLog();
        const backing = new FakeBackingStore({'6.mode': 'day'});
        const references = new FakeReferenceManager(log, backing);
        const commander = new FakeCommander(log, 'host', {hold: true});

        const run = runnerFor(
            [write('6.mode', 'night'), ifThen('6.mode === \'night\'', [cmd('3.1.close')])],
            references,
            commander
        ).run();

        await drainMicrotasks();

        // Evaluation is over (the command depending on the Write was sent),
        // but outside the run the parameter still has its old value.
        deepStrictEqual(commander.batches, [['3.1.close']]);
        strictEqual(log.count('host', 'store'), 0);
        strictEqual(backing.get('6.mode'), 'day');

        commander.pending[0].resolve();
        await run;

        strictEqual(log.count('host', 'store'), 1);
        strictEqual(backing.get('6.mode'), 'night');
    });
});

describe('ProgramRunner guarantee (e): no coordination between runs', () => {
    it('sends conflicting commands from sequential runs as they come, without error or deduplication', async () => {
        const log = new CallLog();
        const backing = new FakeBackingStore({});
        const references = new FakeReferenceManager(log, backing);
        const commander = new FakeCommander(log);

        await runnerFor([cmd('3.1.open')], references, commander).run();
        await runnerFor([cmd('3.1.close')], references, commander).run();

        deepStrictEqual(commander.batches, [['3.1.open'], ['3.1.close']]);
        deepStrictEqual(log.trace(), [
            '#1 host.load()',
            '#2 host.sendCommands(3.1.open)',
            '#3 host.store()',
            '#4 host.load()',
            '#5 host.sendCommands(3.1.close)',
            '#6 host.store()'
        ]);
    });

    it('lets overlapping runs read the same snapshot, both dispatch, and the last store() win', async () => {
        // Two programs guard device 3 with the same "lock" parameter. Run in
        // sequence, only one of them would act; overlapping, both see the
        // lock as free. IoTiX does not arbitrate - that is the host's job.
        const log = new CallLog();
        const backing = new FakeBackingStore({'7.lock': 'free'});
        const programA = [ifThen('7.lock === \'free\'', [write('7.lock', 'A'), cmd('3.1.open')])];
        const programB = [ifThen('7.lock === \'free\'', [write('7.lock', 'B'), cmd('3.1.close')])];

        const commanderA = new FakeCommander(log, 'A', {hold: true});
        const commanderB = new FakeCommander(log, 'B', {hold: true});
        const referencesA = new FakeReferenceManager(log, backing, 'A');
        const referencesB = new FakeReferenceManager(log, backing, 'B');
        const runA = runnerFor(programA, referencesA, commanderA).run();
        const runB = runnerFor(programB, referencesB, commanderB).run();

        await drainMicrotasks();

        // Both runs loaded the same snapshot; both dispatches are in flight
        // and neither run has stored anything.
        deepStrictEqual(referencesA.loaded[0].map(r => r.value), ['free']);
        deepStrictEqual(referencesB.loaded[0].map(r => r.value), ['free']);
        deepStrictEqual(log.names(), ['A.load', 'B.load', 'A.sendCommands', 'B.sendCommands']);

        // The later run's dispatch completes first.
        commanderB.pending[0].resolve();
        await drainMicrotasks();
        commanderA.pending[0].resolve();

        const [resultA, resultB] = await Promise.all([runA, runB]);

        deepStrictEqual(log.trace(), [
            '#1 A.load(7.lock)',
            '#2 B.load(7.lock)',
            '#3 A.sendCommands(3.1.open)',
            '#4 B.sendCommands(3.1.close)',
            '#5 B.store(7.lock="B")',
            '#6 A.store(7.lock="A")'
        ]);
        deepStrictEqual(resultA.commands.map(c => c.represent().name), ['3.1.open']);
        deepStrictEqual(resultB.commands.map(c => c.represent().name), ['3.1.close']);
        // Last store wins.
        strictEqual(backing.get('7.lock'), 'A');
    });

    it('sends the commands again when the same program is triggered twice with the same inputs', async () => {
        const log = new CallLog();
        const backing = new FakeBackingStore({'2.temp': 28});
        const references = new FakeReferenceManager(log, backing);
        const commander = new FakeCommander(log);
        const runner = runnerFor([ifThen('2.temp > 25', [cmd('4.1.on')])], references, commander);

        await runner.run();
        await runner.run();

        deepStrictEqual(commander.batches, [['4.1.on'], ['4.1.on']]);
        deepStrictEqual(log.names(), [
            'host.load', 'host.sendCommands', 'host.store',
            'host.load', 'host.sendCommands', 'host.store'
        ]);
    });
});

// tests/ProgramRunnerError.test.ts already covers the parse, load,
// sendCommands and store phases; this fills the gaps (evaluate phase, and
// which host calls still happen once a phase has failed).
describe('ProgramRunner guarantee (e): error phase labelling', () => {
    it('wraps a failure during evaluation as an "evaluate" phase error and sends nothing', async () => {
        const log = new CallLog();
        const backing = new FakeBackingStore({'1.flag': 0});
        const references = new FakeReferenceManager(log, backing);
        const commander = new FakeCommander(log);

        // The body never changes 1.flag, so the loop hits its iteration cap.
        const program = [{name: 'while', condition: '1.flag === 0', block: [cmd('3.1.open')]}];
        const error = await rejectionOf(runnerFor(program, references, commander).run());

        strictEqual(error instanceof ProgramRunnerError, true);
        strictEqual(error.phase, 'evaluate');
        strictEqual(error.cause.message, 'While loop exceeded 10000 iterations');
        deepStrictEqual(log.names(), ['host.load']);
    });

    it('reports the failing phase and makes no host calls after it', async () => {
        const failing = (message: string) => () => Promise.reject(new Error(message));
        const cases: {phase: string; calls: string[]; setup: (log: CallLog) => ProgramRunner}[] = [
            {
                phase: 'load',
                calls: ['host.load'],
                setup: log => runnerFor(
                    [cmd('3.1.open')],
                    new FakeReferenceManager(log, new FakeBackingStore({}), 'host', {load: failing('load failed')}),
                    new FakeCommander(log)
                )
            },
            {
                phase: 'evaluate',
                calls: ['host.load'],
                setup: log => runnerFor(
                    [{name: 'while', condition: '1.flag === 0', block: [cmd('3.1.open')]}],
                    new FakeReferenceManager(log, new FakeBackingStore({'1.flag': 0})),
                    new FakeCommander(log)
                )
            },
            {
                phase: 'sendCommands',
                calls: ['host.load', 'host.sendCommands'],
                setup: log => runnerFor(
                    [cmd('3.1.open')],
                    new FakeReferenceManager(log, new FakeBackingStore({})),
                    new FakeCommander(log, 'host', {send: failing('send failed')})
                )
            },
            {
                phase: 'store',
                calls: ['host.load', 'host.sendCommands', 'host.store'],
                setup: log => runnerFor(
                    [cmd('3.1.open')],
                    new FakeReferenceManager(log, new FakeBackingStore({}), 'host', {store: failing('store failed')}),
                    new FakeCommander(log)
                )
            }
        ];

        for (const testCase of cases) {
            const log = new CallLog();
            const error = await rejectionOf(testCase.setup(log).run());

            strictEqual(error instanceof ProgramRunnerError, true, testCase.phase);
            strictEqual(error.phase, testCase.phase);
            deepStrictEqual(log.names(), testCase.calls, testCase.phase);
        }

        // A parse error is raised by parseProgram(), before any host call.
        const log = new CallLog();
        let parseError: any;

        try {
            new ProgramRunner()
                .setReferenceManager(new FakeReferenceManager(log, new FakeBackingStore({})))
                .setCommander(new FakeCommander(log))
                .parseProgram({block: [{foo: 'bar'}]});
        } catch (e) {
            parseError = e;
        }

        strictEqual(parseError instanceof ProgramRunnerError, true);
        strictEqual(parseError.phase, 'parse');
        deepStrictEqual(log.names(), []);
    });
});

describe('ProgramRunner dry run', () => {
    it('passes dry = true to both sendCommands() and store(), so the host can skip persisting', async () => {
        const log = new CallLog();
        const backing = new FakeBackingStore({'6.mode': 'day'});
        const references = new FakeReferenceManager(log, backing);
        const commander = new FakeCommander(log);

        const {toUpdate} = await runnerFor([write('6.mode', 'night'), cmd('3.1.open')], references, commander).run(true);

        // The dry flag reaches the commander and the reference manager alike;
        // the run still reports what it would have stored.
        deepStrictEqual(commander.dryFlags, [true]);
        deepStrictEqual(references.storeDryFlags, [true]);
        deepStrictEqual(log.trace(), [
            '#1 host.load(6.mode)',
            '#2 host.sendCommands(3.1.open)',
            '#3 host.store(6.mode="night")'
        ]);
        deepStrictEqual(toUpdate.map(r => [r.referenceTarget, r.value]), [['6.mode', 'night']]);
        strictEqual(backing.get('6.mode'), 'day');
    });
});
