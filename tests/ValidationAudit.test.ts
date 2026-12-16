import {describe, it} from 'mocha';
import {deepStrictEqual, ok, strictEqual} from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import {ProgramRunner} from '../src/ProgramRunner';
import {ProgramRunnerError} from '../src/ProgramRunnerError';
import {Language} from '../src/Language';
import {IReferenceManager} from '../src/IReferenceManager';
import {ICommander} from '../src/ICommander';
import {ReferencedValue, ReferencedValueItemsAsObject} from '../src/ReferencedValue';
import {Command} from '../src/Command';
import {MockReferencedValue} from './MockReferencedValue';

// Hand-edited programs auditing what the interpreter validated before it
// took a language,
// each run twice: without a language, which is how every host ran before
// validation existed, and with the shared fixtures' language (devices 21, 22
// and 23). `without` is the audited behaviour, `with` the one after the change.

const language: Language = JSON.parse(fs.readFileSync(
    path.join(__dirname, '..', 'iotix-shared-tests', 'fixtures', 'evaluation', 'language.json'), 'utf8'));

const values: {[target: string]: unknown} = {
    '21.lvl_measurement_percentage_full': 60, '22.relay1': 'open', '23.rain_mm': 0, '23.cycles': 0
};

// Unknown references are left out, as IReferenceManager.load() asks.
class Host implements IReferenceManager, ICommander {
    calls: string[] = [];

    async load(references: ReferencedValueItemsAsObject[]): Promise<ReferencedValue[]> {
        this.calls.push('load');

        return references
            .filter(({deviceId, parameterName}) => `${deviceId}.${parameterName}` in values)
            .map(({deviceId, parameterName}) => Object.assign(new MockReferencedValue(), {
                _deviceId: deviceId, _parameterName: parameterName, _value: values[`${deviceId}.${parameterName}`]
            }));
    }

    async sendCommands(): Promise<void> {
        this.calls.push('sendCommands');
    }

    async store(): Promise<void> {
        this.calls.push('store');
    }
}

type Outcome = 'accepted' | {phase: string; message: string};

const LEVEL = '21.lvl_measurement_percentage_full';
const relay = (state = 'close', block?: any[]) => ({name: '22.1.setRelay1', params: [state], ...(block ? {block} : {})});
const branch = (name: string, condition: string, block: any[] = [relay()]) => ({name, condition, block});

const rows: {input: string; block: any[]; without: Outcome; with: Outcome}[] = [
    {
        input: 'unknown statement type without params', block: [branch('notify', '')],
        without: {phase: 'parse', message: 'No fitting commendable'}, with: {phase: 'parse', message: 'No fitting commendable'}
    },
    {
        input: 'unknown statement type with params', block: [{name: 'notify', params: ['x']}],
        without: {phase: 'parse', message: 'Malformed command name "notify"'}, with: {phase: 'parse', message: 'Malformed command name "notify"'}
    },
    {
        input: 'unknown command on a known device', block: [{name: '22.99.selfDestruct', params: ['now']}],
        without: 'accepted', with: {phase: 'validate', message: '[unknown-command] device 22 has no such command'}
    },
    {
        input: 'unknown device', block: [{name: '999.1.setRelay1', params: ['close']}],
        without: 'accepted', with: {phase: 'validate', message: '[unknown-device] device 999 is not known'}
    },
    {
        input: 'no command parameters', block: [{name: '22.1.setRelay1', params: []}],
        without: 'accepted', with: {phase: 'validate', message: '[arity] takes 1 parameter(s) (state), got 0'}
    },
    {
        input: 'three command parameters', block: [{name: '22.1.setRelay1', params: ['a', 'b', 'c']}],
        without: 'accepted', with: {phase: 'validate', message: '[arity] takes 1 parameter(s) (state), got 3'}
    },
    {
        input: '"abc" where a Number is expected', block: [{name: '23.2.setDuration', params: ['abc']}],
        without: 'accepted', with: {phase: 'validate', message: '[argument-type] parameter "seconds" must be a number, got "abc"'}
    },
    {
        input: 'params not an array', block: [{name: '22.1.setRelay1', params: 'close'}],
        without: 'accepted', with: {phase: 'validate', message: '[arity] params must be an array, got "close"'}
    },
    {
        input: 'a child inside a command', block: [relay('close', [relay('open')])],
        without: 'accepted', with: {phase: 'validate', message: '[children] is a command and cannot contain statements'}
    },
    {
        input: 'Else without a Fork', block: [branch('else', '')],
        without: {phase: 'parse', message: 'No fitting commendable'}, with: {phase: 'parse', message: 'No fitting commendable'}
    },
    {
        input: 'Case without a Switch', block: [branch('case', `${LEVEL} > 1`)],
        without: {phase: 'parse', message: 'No fitting commendable'}, with: {phase: 'parse', message: 'No fitting commendable'}
    },
    {
        input: 'command directly inside a Fork', block: [{name: 'fork', condition: '', block: [branch('if', `${LEVEL} > 99`), relay()]}],
        without: {phase: 'parse', message: 'undefined is not iterable'}, with: {phase: 'parse', message: 'undefined is not iterable'}
    },
    {
        input: 'While directly inside a Fork', block: [{name: 'fork', condition: '', block: [branch('if', `${LEVEL} > 99`), branch('while', '23.cycles < 3')]}],
        without: 'accepted', with: {phase: 'validate', message: '"while": [parent] must not be inside "fork"'}
    },
    {
        input: 'If directly inside a Switch', block: [{name: 'switch', condition: '', block: [branch('if', `${LEVEL} > 1`)]}],
        without: 'accepted', with: {phase: 'validate', message: '"if": [parent] must not be inside "switch"'}
    },
    {
        input: 'Fork directly inside a Fork', block: [{name: 'fork', condition: '', block: [branch('if', `${LEVEL} > 1`), {name: 'fork', condition: '', block: [branch('if', `${LEVEL} > 1`)]}]}],
        without: 'accepted', with: {phase: 'validate', message: '"fork": [parent] must not be inside "fork"'}
    },
    {
        input: 'Else as the first branch of a Fork', block: [{name: 'fork', condition: '', block: [branch('else', ''), branch('if', `${LEVEL} > 1`)]}],
        without: 'accepted', with: {phase: 'validate', message: '"else": [position] must be at position ["last"]'}
    },
    {
        input: 'two Else branches', block: [{name: 'fork', condition: '', block: [branch('if', `${LEVEL} > 1`), branch('else', ''), branch('else', '')]}],
        without: {phase: 'parse', message: 'Too many else branches'}, with: {phase: 'parse', message: 'Too many else branches'}
    },
    {
        input: 'empty block', block: [branch('if', `${LEVEL} > 1`, [])],
        without: {phase: 'parse', message: 'Empty block'}, with: {phase: 'parse', message: 'Empty block'}
    },
    {
        input: 'If with an empty condition', block: [branch('if', '')],
        without: 'accepted', with: {phase: 'validate', message: '"if": [condition] needs a condition'}
    },
    {
        input: 'If without a condition', block: [{name: 'if', block: [relay()]}],
        without: 'accepted', with: {phase: 'validate', message: '"if": [condition] needs a condition'}
    },
    {
        input: 'While with an empty condition', block: [branch('while', '')],
        without: 'accepted', with: {phase: 'validate', message: '"while": [condition] needs a condition'}
    },
    {
        input: 'Write with three params', block: [{name: 'write', params: ['23.cycles', '1', '2']}],
        without: {phase: 'parse', message: 'Malformed write'}, with: {phase: 'parse', message: 'Malformed write'}
    },
    {
        input: 'Write of "abc" to a numeric parameter', block: [{name: 'write', params: ['23.cycles', 'abc']}],
        without: 'accepted', with: {phase: 'validate', message: '[argument-type] parameter 23.cycles is a number, got "abc"'}
    },
    {
        input: 'malformed expression', block: [branch('if', `${LEVEL} >`)],
        without: {phase: 'parse', message: 'Could not parse condition'}, with: {phase: 'parse', message: 'Could not parse condition'}
    },
    {
        input: 'operator outside the whitelist', block: [branch('if', `${LEVEL} % 2 == 0`)],
        without: {phase: 'parse', message: 'Unsupported operator "%"'}, with: {phase: 'parse', message: 'Unsupported operator "%"'}
    },
    {
        input: 'bare identifier', block: [branch('if', 'level > 5')],
        without: {phase: 'parse', message: 'Unrecognized identifier "level"'}, with: {phase: 'parse', message: 'Unrecognized identifier "level"'}
    },
    {
        input: 'parameter the device does not have', block: [branch('if', '22.nope > 5')],
        without: {phase: 'load', message: 'Could not resolve reference target(s): 22.nope'},
        with: {phase: 'validate', message: '[unknown-parameter] device 22 has no parameter "nope"'}
    },
    {
        input: 'parameter of an unknown device', block: [branch('if', '999.level > 5')],
        without: {phase: 'load', message: 'Could not resolve reference target(s): 999.level'},
        with: {phase: 'validate', message: '[unknown-device] device 999 (in 999.level) is not known'}
    },
    {
        input: 'Write to a parameter the device does not have', block: [{name: 'write', params: ['22.nope', '1']}],
        without: {phase: 'load', message: 'Could not resolve reference target(s): 22.nope'},
        with: {phase: 'validate', message: '[unknown-parameter] device 22 has no parameter "nope"'}
    },
    {
        input: 'condition that is a bare literal', block: [branch('if', '5')],
        without: 'accepted', with: 'accepted'
    },
    {
        input: 'arithmetic on a non-numeric value', block: [branch('if', "'abc' + 1 > 0")],
        without: {phase: 'evaluate', message: 'Cannot use non-numeric value "abc"'}, with: {phase: 'evaluate', message: 'Cannot use non-numeric value "abc"'}
    },
    {
        input: 'division by zero', block: [branch('if', `${LEVEL} / 0 > 1`)],
        without: {phase: 'evaluate', message: 'Division by zero'}, with: {phase: 'validate', message: '"if": [expression] Division by zero'}
    }
];

const outcome = async (block: any[], withLanguage: boolean): Promise<{outcome: Outcome; calls: string[]}> => {
    const host = new Host();
    const runner = new ProgramRunner().setReferenceManager(host).setCommander(host).setLanguage(withLanguage ? language : undefined);

    try {
        runner.parseProgram({block});
        await runner.run(true);

        return {outcome: 'accepted', calls: host.calls};
    } catch (error: any) {
        ok(error instanceof ProgramRunnerError, `expected a ProgramRunnerError, got ${error}`);

        return {outcome: {phase: error.phase, message: error.message}, calls: host.calls};
    }
};

const check = (actual: Outcome, expected: Outcome) => {
    if (expected === 'accepted' || actual === 'accepted') {
        deepStrictEqual(actual, expected);
        return;
    }

    strictEqual(actual.phase, expected.phase, actual.message);
    ok(actual.message.indexOf(expected.message) !== -1, `"${actual.message}" does not contain "${expected.message}"`);
};

describe('Audit: hand-edited programs with and without a language', () => {
    for (const row of rows) {
        it(`${row.input}: without a language ${row.without === 'accepted' ? 'accepted' : row.without.phase}, with one ${row.with === 'accepted' ? 'accepted' : row.with.phase}`, async () => {
            check((await outcome(row.block, false)).outcome, row.without);

            const {outcome: withLanguage, calls} = await outcome(row.block, true);

            check(withLanguage, row.with);

            if (withLanguage !== 'accepted' && withLanguage.phase === 'validate') {
                deepStrictEqual(calls, []);
            }
        });
    }
});
