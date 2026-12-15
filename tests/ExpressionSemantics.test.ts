import {describe, it} from 'mocha';
import {deepStrictEqual, ok, strictEqual, throws} from 'assert';
import {Condition} from '../src/Condition';
import {ReferenceRegistry} from '../src/ReferenceRegistry';
import {MockReferencedValue} from './MockReferencedValue';
import {While} from '../src/While';
import {ProgramRunner} from '../src/ProgramRunner';
import {IReferenceManager} from '../src/IReferenceManager';
import {ICommander} from '../src/ICommander';
import {ReferencedValue, ReferencedValueItemsAsObject} from '../src/ReferencedValue';
import {Command} from '../src/Command';

// The expression semantics (coercion, precedence, limits), each pinned by a
// test here.

const evaluate = (expression: string, values: {[target: string]: unknown} = {}) => {
    const registry = new ReferenceRegistry();
    const condition = new Condition(expression, registry);

    registry.references.forEach(reference => {
        registry.referenceTable[reference.referenceTarget] = Object.assign(new MockReferencedValue(), {
            _value: values[reference.referenceTarget]
        });
    });

    return condition.evaluate();
};

const table = (rows: [string, unknown][], values?: {[target: string]: unknown}) =>
    rows.forEach(([expression, expected]) => strictEqual(evaluate(expression, values), expected, expression));

class Host implements IReferenceManager, ICommander {
    sent: Command[] = [];
    private readonly values: {[target: string]: unknown};

    constructor(values: {[target: string]: unknown} = {}) {
        this.values = values;
    }

    async load(references: ReferencedValueItemsAsObject[]): Promise<ReferencedValue[]> {
        return references.map(({deviceId, parameterName}) => Object.assign(new MockReferencedValue(), {
            _deviceId: deviceId, _parameterName: parameterName, _value: this.values[`${deviceId}.${parameterName}`]
        }));
    }

    async sendCommands(_dry: boolean, commands: Command[]): Promise<void> {
        this.sent = commands;
    }

    async store(): Promise<void> {
    }
}

const run = async (block: any[], values: {[target: string]: unknown} = {}) => {
    const host = new Host(values);
    const {commands} = await new ProgramRunner().setReferenceManager(host).setCommander(host).parseProgram({block}).run(true);

    return commands.map(command => command.represent());
};

describe('Expression semantics', () => {
    describe('coercion', () => {
        it('== and === are strict and never coerce; != and !== are their negations', () => {
            table([
                ["5 == '5'", false], ['5 === 5', true], ["5 != '5'", true], ["5 !== '5'", true],
                ['true == 1', false], ["'true' == true", false], ['null == 0', false]
            ]);
            table([['1.s == 5', false], ["1.s == '5'", true], ['1.zero == 0', false], ["1.t == 'true'", true], ['1.t == true', false]],
                {'1.s': '5', '1.zero': '0', '1.t': 'true'});
        });

        it('< <= > >= compare two strings by code units and anything else as numbers', () => {
            table([
                ["'5' < 10", true], ["'10' < '9'", true], ["'b' > 'a'", true], ['10 < 9', false],
                ["'abc' < 10", false], ["'abc' > 10", false], ["'abc' >= 10", false], ['true < 2', true], ["'' < 1", true]
            ]);
            table([['1.s > 4', true], ['1.abc > 1', false], ['1.empty < 1', true]], {'1.s': '5', '1.abc': 'abc', '1.empty': ''});
        });

        it('+ - * / convert both operands with Number(), never concatenate, and reject NaN and division by zero', () => {
            table([["'2' + 3", 5], ['true + 1', 2], ["'' + 1", 1], ['null + 1', 1], ['10 / 4', 2.5], ["'6' * '2'", 12]]);
            throws(() => evaluate("'abc' + 1"), /Cannot use non-numeric value "abc" in an arithmetic operation/);
            throws(() => evaluate('1.abc * 2', {'1.abc': 'abc'}), /Cannot use non-numeric value "abc"/);
            throws(() => evaluate('1 / 0'), /Division by zero/);
            throws(() => evaluate('0 / 0'), /Division by zero/);
        });

        it('unary minus is JavaScript negation', () => {
            table([['--5', 5], ['-5 + 2', -3], ["-'3' == -3", true]]);
        });

        it('&& and || short-circuit and return one of their operands, not a boolean', () => {
            table([["1 && 'x'", 'x'], ["0 || ''", ''], ["0 || 'x'", 'x'], ['0 && 1', 0]]);
        });

        it('a branch runs when its condition is truthy in JavaScript, so the string "0" counts as true', async () => {
            const command = {name: '2.1.on', params: ['x']};
            const branch = (condition: string) => run([{name: 'if', condition, block: [command]}], {'1.zero': '0', '1.number0': 0});

            deepStrictEqual(await branch('1.zero'), [command]);
            deepStrictEqual(await branch('5'), [command]);
            deepStrictEqual(await branch("'abc'"), [command]);
            deepStrictEqual(await branch('1.number0'), []);
            deepStrictEqual(await branch("''"), []);
        });

        it('date functions read local time; month(now) is 0-based and day(now) is the day of the month', () => {
            const now = new Date();

            strictEqual(evaluate('month(now)'), now.getMonth());
            strictEqual(evaluate('day(now)'), now.getDate());
        });
    });

    describe('precedence (jsep defaults): || < && < equality < relational < + - < * / < unary -', () => {
        it('binds && tighter than ||', () => {
            table([['1 || 0 && 0', 1], ['0 && 1 || 1', 1], ['(1 || 0) && 0', 0]]);
        });

        it('gives and/or the precedence of &&/||, mixed freely with them', () => {
            table([['1 or 0 and 0', 1], ['0 and 1 or 1', 1], ['(1 or 0) and 0', 0], ['1 || 0 and 0', 1], ['0 and 1 || 1', 1]]);
            table([['1 and 2 > 1', true], ["0 or 'x'", 'x']]);
        });

        it('binds * / tighter than + -, and both are left-associative', () => {
            table([['1 + 2 * 3', 7], ['(1 + 2) * 3', 9], ['8 / 2 / 2', 2], ['8 - 2 - 2', 4]]);
        });

        it('binds relational tighter than equality, and equality tighter than &&', () => {
            table([['5 > 3 == true', true], ['1 == 1 == true', true], ['3 > 2 > 1', false], ['1 < 2 < 3', true], ['1 + 2 > 2 && 1', 1]]);
        });

        it('binds unary minus tighter than any binary operator', () => {
            table([['-2 * 3', -6], ['-2 + 3', 1]]);
        });
    });

    describe('evaluation limits', () => {
        it('lets a While run its body 10,000 times and rejects the 10,001st iteration', () => {
            const loop = (iterations: number) => {
                const w = new While({condition: '1 == 1', block: [{name: '2.1.on', params: ['x']}]}, new ReferenceRegistry());
                let checks = 0;

                (w as any).condition = {evaluate: () => checks++ < iterations};

                return w.evaluate();
            };

            strictEqual(loop(10000).length, 10000);
            throws(() => loop(10001), /While loop exceeded 10000 iterations/);
        });

        it('counts iterations per While, so nested Whiles multiply', () => {
            const outer = new While({condition: '1 == 1', block: [{name: 'while', condition: '1 == 1', block: [{name: '2.1.on', params: ['x']}]}]},
                new ReferenceRegistry());
            let outerChecks = 0;
            let innerChecks = 0;

            (outer as any).condition = {evaluate: () => outerChecks++ < 3};
            ((outer as any).block.commands[0] as any).condition = {evaluate: () => innerChecks++ % 5001 < 5000};

            strictEqual(outer.evaluate().flat(Infinity).length, 15000);
        });

        it('has no limit on the number of commands per run', async () => {
            const commands = await run(Array.from({length: 100000}, (_, index) => ({name: `2.${index}.on`, params: ['x']})));

            strictEqual(commands.length, 100000);
        });

        it('has no designed nesting limit: deep programs end in a parse-phase stack overflow', () => {
            let block: any[] = [{name: '2.1.on', params: ['x']}];

            for (let depth = 0; depth < 20000; depth++) {
                block = [{name: 'if', condition: '1 == 1', block}];
            }

            const error: any = (() => {
                try {
                    new ProgramRunner().parseProgram({block});
                } catch (e) {
                    return e;
                }
            })();

            strictEqual(error.phase, 'parse');
            ok(error.cause instanceof RangeError);
        });
    });
});
