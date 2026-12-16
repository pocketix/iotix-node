import {describe, it} from 'mocha';
import {deepStrictEqual, ok, strictEqual} from 'assert';
import {validateProgram, ProgramValidationError, ValidationViolation} from '../src/ProgramValidator';
import {Language} from '../src/Language';
import {ProgramRunner} from '../src/ProgramRunner';
import {ProgramRunnerError} from '../src/ProgramRunnerError';
import {IReferenceManager} from '../src/IReferenceManager';
import {ICommander} from '../src/ICommander';
import {ReferencedValue, ReferencedValueItemsAsObject} from '../src/ReferencedValue';
import {Command} from '../src/Command';

// A small language in the editors' format, named by id: the control
// statements with their nesting rules, two devices with typed parameters and
// commands. Device 2 has an "array" command (any number of booleans) and a
// command without parameters.
const language = (): Language => ({
    variables: [
        {id: '1.level', label: 'Tank.level', type: 'number'},
        {id: '2.relay', label: 'Pump.relay', type: 'string'},
        {id: '2.enabled', label: 'Pump.enabled', type: 'Boolean'},
        {id: '2.untyped', label: 'Pump.untyped'}
    ],
    statements: {
        _: {name: '_', component: 'compound', levels: [-1]},
        fork: {name: 'fork', component: 'compound', avoidParents: ['fork', 'switch'], extensions: {enableCondition: false}},
        if: {name: 'if', component: 'compound', avoidParents: ['switch'], extensions: {enableCondition: true}},
        elseif: {name: 'elseif', component: 'compound', parents: ['fork'], avoidPositions: ['first'], extensions: {enableCondition: true}},
        else: {name: 'else', component: 'compound', parents: ['fork'], positions: ['last'], avoidPositions: ['first'], extensions: {enableCondition: false}},
        while: {name: 'while', component: 'compound', avoidParents: ['fork', 'switch'], avoidLevels: [3], extensions: {enableCondition: true}},
        write: {
            name: 'write', component: 'cmd', avoidParents: ['fork', 'switch'],
            extensions: {params: {type: 'structure', defs: [{name: 'reference', type: 'string'}, {name: 'value', type: 'string'}]}}
        },
        '2.1.setRelay': {
            name: '2.1.setRelay', component: 'cmd', avoidParents: ['fork', 'switch'], levels: [0, 1, 2],
            extensions: {params: {type: 'structure', defs: [{name: 'state', type: 'string'}, {name: 'seconds', type: Number}]}}
        },
        '2.2.flags': {name: '2.2.flags', component: 'cmd', extensions: {params: {type: 'array', defs: 'boolean'}}},
        '2.3.reset': {name: '2.3.reset', component: 'cmd', positions: [0, 'middle']},
        '2.4.free': {name: '2.4.free', component: 'cmd', extensions: {params: {type: 'array', defs: 'color'}}}
    }
});

const setRelay = (params: any[] = ['close', '10']) => ({name: '2.1.setRelay', params});
const ifStatement = (condition: any, block: any[]) => ({name: 'if', condition, block});
const rules = (violations: ValidationViolation[]) => violations.map(({rule, path}) => `${rule} ${path}`);

describe('ProgramValidator', () => {
    it('accepts a program that conforms to the language', () => {
        const program = {
            block: [
                {name: 'write', params: ['2.enabled', 'true']},
                {
                    name: 'fork', condition: '', block: [
                        ifStatement('1.level > 50 && 2.relay === \'open\'', [setRelay()]),
                        {name: 'elseif', condition: '2.enabled == true', block: [{name: '2.2.flags', params: ['true', false]}]},
                        {name: 'else', condition: '', block: [{name: '2.3.reset', params: []}]}
                    ]
                },
                {name: 'while', condition: '1.level < 0', block: [{name: 'write', params: ['1.level', '5']}]},
                {name: '2.4.free', params: ['anything', 1]}
            ]
        };

        deepStrictEqual(validateProgram(program, language()), []);
    });

    it('rejects unknown statements, devices and commands', () => {
        const violations = validateProgram({
            block: [
                {name: 'notify', condition: '', block: [setRelay()]},
                {name: '9.1.x', params: []},
                {name: '2.9.x', params: []},
                {name: 'constructor', params: []},
                [ifStatement('1.level > 1', [setRelay()])],
                'if'
            ]
        }, language());

        deepStrictEqual(rules(violations), [
            'unknown-statement block[0]',
            'unknown-device block[1]',
            'unknown-command block[2]',
            'unknown-statement block[3]',
            'unknown-statement block[4]',
            'unknown-statement block[5]'
        ]);
        strictEqual(violations[1].message, 'device 9 is not known');
        strictEqual(violations[2].message, 'device 2 has no such command');
    });

    it('still checks the children of an unknown statement', () => {
        deepStrictEqual(rules(validateProgram({block: [{name: 'notify', block: [{name: '2.9.x', params: []}]}]}, language())),
            ['unknown-statement block[0]', 'unknown-command block[0].block[0]']);
    });

    it('rejects a wrong number of command parameters, and params that are not an array', () => {
        const violations = validateProgram({
            block: [setRelay(['close']), setRelay(['close', '1', '2']), {name: '2.3.reset', params: ['x']}, {name: '2.1.setRelay', params: 'close'}]
        }, language());

        deepStrictEqual(rules(violations), ['arity block[0]', 'arity block[1]', 'arity block[2]', 'arity block[3]']);
        strictEqual(violations[0].message, 'takes 2 parameter(s) (state, seconds), got 1');
        strictEqual(violations[2].message, 'takes no parameters, got 1');
        strictEqual(violations[3].message, 'params must be an array, got "close"');
    });

    it('rejects command parameters of the wrong basic type, read from the saved strings', () => {
        const violations = validateProgram({
            block: [
                setRelay(['close', 'abc']),
                setRelay(['close', '']),
                setRelay([1, '1e3']),
                {name: '2.2.flags', params: ['true', 'yes', 0]}
            ]
        }, language());

        deepStrictEqual(rules(violations), [
            'argument-type block[0].params[1]',
            'argument-type block[1].params[1]',
            'argument-type block[2].params[0]',
            'argument-type block[3].params[1]',
            'argument-type block[3].params[2]'
        ]);
        strictEqual(violations[0].message, 'parameter "seconds" must be a number, got "abc"');
        strictEqual(violations[3].message, 'parameter 1 must be a boolean, got "yes"');
    });

    it('checks a Write\'s target against the variables and its value against the parameter type', () => {
        const violations = validateProgram({
            block: [
                {name: 'write', params: ['1.level', 'abc']},
                {name: 'write', params: ['2.nope', '1']},
                {name: 'write', params: ['9.level', '1']},
                {name: 'write', params: ['level', '1']},
                {name: 'write', params: ['2.untyped', 'anything']},
                {name: 'write', params: ['2.enabled', 'false']}
            ]
        }, language());

        deepStrictEqual(rules(violations), [
            'argument-type block[0].params[1]',
            'unknown-parameter block[1].params[0]',
            'unknown-device block[2].params[0]',
            'unknown-parameter block[3].params[0]'
        ]);
        strictEqual(violations[0].message, 'parameter 1.level is a number, got "abc"');
        strictEqual(violations[3].message, '"level" is not a device parameter ("deviceId.parameter")');
    });

    it('checks every reference in a condition, once each, in both condition forms', () => {
        const violations = validateProgram({
            block: [
                ifStatement('2.nope > 1 && 2.nope < 5 || 9.x == 1', [setRelay()]),
                ifStatement({operator: '>', operands: [{operator: 'parameter', operands: ['2.gone']}, {operator: '+', operands: [1, 2]}]}, [setRelay()]),
                ifStatement({operator: '>', operands: [{operator: 'parameter', operands: ['1.level']}, 1]}, [setRelay()])
            ]
        }, language());

        deepStrictEqual(rules(violations), [
            'unknown-parameter block[0].condition',
            'unknown-device block[0].condition',
            'unknown-parameter block[1].condition'
        ]);
        strictEqual(violations[0].message, 'device 2 has no parameter "nope"');
    });

    it('requires a condition where enableCondition is true and refuses one elsewhere', () => {
        const violations = validateProgram({
            block: [
                ifStatement('', [setRelay()]),
                {name: 'while', block: [setRelay()]},
                {name: 'fork', condition: '1.level > 1', block: [ifStatement(' ', [setRelay()]), {name: 'else', condition: '1.level > 2', block: [setRelay()]}]}
            ]
        }, language());

        deepStrictEqual(rules(violations), [
            'condition block[0].condition',
            'condition block[1].condition',
            'condition block[2].condition',
            'condition block[2].block[0].condition',
            'condition block[2].block[1].condition'
        ]);
    });

    it('applies parents and avoidParents, with "_" as the parent of top-level statements', () => {
        const violations = validateProgram({
            block: [
                {name: 'fork', condition: '', block: [ifStatement('1.level > 1', [setRelay()]), {name: 'while', condition: '1.level > 1', block: [setRelay()]}]},
                {name: 'fork', condition: '', block: [ifStatement('1.level > 1', [setRelay()]), {name: 'fork', condition: '', block: [ifStatement('1.level > 1', [{name: '2.3.reset', params: []}])]}]},
                {name: 'else', condition: '', block: [setRelay()]}
            ]
        }, language());

        deepStrictEqual(rules(violations), ['parent block[0].block[1]', 'parent block[1].block[1]', 'parent block[2]']);
        strictEqual(violations[0].message, 'must not be inside "fork"');
        strictEqual(violations[2].message, 'must be inside one of ["fork"], but is at the top level (parent "_")');
    });

    it('applies levels and avoidLevels, counting top-level statements as level 0', () => {
        const nested = (depth: number, inner: any): any => depth === 0 ? inner : ifStatement('1.level > 1', [nested(depth - 1, inner)]);
        const violations = validateProgram({
            block: [
                nested(3, setRelay()),
                nested(3, {name: 'while', condition: '1.level > 1', block: [{name: '2.3.reset', params: []}]})
            ]
        }, language());

        deepStrictEqual(rules(violations), ['level block[0].block[0].block[0].block[0]', 'level block[1].block[0].block[0].block[0]']);
        strictEqual(violations[0].message, 'must be at nesting level [0,1,2], but is at level 3');
        strictEqual(violations[1].message, 'must not be at nesting level 3');
    });

    it('applies positions and avoidPositions with the editors\' first / middle / last / index meaning', () => {
        const reset = {name: '2.3.reset', params: []};
        const violations = validateProgram({
            block: [
                {name: 'fork', condition: '', block: [{name: 'else', condition: '', block: [setRelay()]}, ifStatement('1.level > 1', [setRelay()])]},
                {name: 'fork', condition: '', block: [ifStatement('1.level > 1', [setRelay()]), {name: 'elseif', condition: '1.level > 0', block: [reset]}]},
                ifStatement('1.level > 1', [reset, reset, setRelay(), reset])
            ]
        }, language());

        deepStrictEqual(rules(violations), [
            'position block[0].block[0]',
            'position block[0].block[0]',
            'position block[2].block[3]'
        ]);
        strictEqual(violations[2].message, 'must be at position [0,"middle"] of its block, but is at position 3 of 4 (0-based)');
    });

    it('rejects a command that contains statements', () => {
        const violations = validateProgram({block: [{...setRelay(), block: [setRelay()]}, {...setRelay(), block: []}]}, language());

        deepStrictEqual(rules(violations), ['children block[0]']);
    });

    it('collects every violation instead of stopping at the first', () => {
        const violations = validateProgram({
            block: [
                {name: 'fork', condition: '', block: [{name: 'else', condition: '', block: [setRelay(['close'])]}, ifStatement('2.nope > 1', [{name: '9.1.x', params: []}])]}
            ]
        }, language());

        deepStrictEqual(rules(violations), [
            'position block[0].block[0]',
            'position block[0].block[0]',
            'arity block[0].block[0].block[0]',
            'unknown-parameter block[0].block[1].condition',
            'unknown-device block[0].block[1].block[0]'
        ]);

        const error = new ProgramValidationError(violations);

        strictEqual(error.name, 'ProgramValidationError');
        strictEqual(error.violations, violations);
        ok(error.message.startsWith('Program does not conform to the language: block[0].block[0] "else": [position] must be at position ["last"]'));
        ok(error.message.indexOf('; block[0].block[1].block[0] "9.1.x": [unknown-device] device 9 is not known') !== -1);
    });

    it('treats a language without statements or variables as empty', () => {
        deepStrictEqual(rules(validateProgram({block: [setRelay()]}, {} as Language)), ['unknown-device block[0]']);
        deepStrictEqual(rules(validateProgram({block: [ifStatement('1.level > 1', [])]}, {
            variables: {} as any,
            statements: {if: {component: 'compound', extensions: {enableCondition: true}}}
        })), ['unknown-device block[0].condition', 'empty-block block[0].block']);
        deepStrictEqual(validateProgram(undefined, language()), []);
    });
});

class Host implements IReferenceManager, ICommander {
    calls: string[] = [];
    sent: Command[] = [];

    async load(references: ReferencedValueItemsAsObject[]): Promise<ReferencedValue[]> {
        this.calls.push('load');

        return references.map(({deviceId, parameterName}) => Object.assign(new (class extends ReferencedValue {})(), {
            deviceId, parameterName, value: parameterName === 'level' ? 72 : 'open'
        }));
    }

    async sendCommands(_dry: boolean, commands: Command[]): Promise<void> {
        this.calls.push('sendCommands');
        this.sent = commands;
    }

    async store(): Promise<void> {
        this.calls.push('store');
    }
}

const program = {block: [ifStatement('1.level > 50', [setRelay()])]};

const rejection = async (run: () => Promise<unknown>): Promise<any> => {
    try {
        await run();
    } catch (error) {
        return error;
    }

    throw new Error('expected run() to reject');
};

describe('ProgramRunner validation phase', () => {
    it('validates after parse and before load, so an invalid program loads, sends and stores nothing', async () => {
        const host = new Host();
        const runner = new ProgramRunner().setReferenceManager(host).setCommander(host).setLanguage(language())
            .parseProgram({block: [ifStatement('1.level > 50', [setRelay(['close', 'abc']), {name: '2.9.x', params: []}])]});
        const error = await rejection(() => runner.run());

        ok(error instanceof ProgramRunnerError);
        strictEqual(error.phase, 'validate');
        ok(error.cause instanceof ProgramValidationError);
        deepStrictEqual(rules(error.cause.violations), ['argument-type block[0].block[0].params[1]', 'unknown-command block[0].block[1]']);
        ok(error.message.startsWith('ProgramRunner failed during "validate": Program does not conform to the language: '));
        deepStrictEqual(host.calls, []);
    });

    it('runs a valid program as before', async () => {
        const host = new Host();
        const {commands} = await new ProgramRunner().setReferenceManager(host).setCommander(host).setLanguage(language())
            .parseProgram(program).run();

        deepStrictEqual(commands.map(command => command.represent()), [setRelay()]);
        deepStrictEqual(host.calls, ['load', 'sendCommands', 'store']);
    });

    it('rejects a saved program on its next run after a device loses the command it uses', async () => {
        const host = new Host();
        const runner = new ProgramRunner().setReferenceManager(host).setCommander(host).parseProgram(program);
        const before = language();
        const after = language();

        delete after.statements['2.1.setRelay'];

        await runner.setLanguage(before).run();
        strictEqual(host.sent.length, 1);

        host.calls = [];
        const error = await rejection(() => runner.setLanguage(after).run());

        strictEqual(error.phase, 'validate');
        deepStrictEqual(error.cause.violations, [{
            rule: 'unknown-command', path: 'block[0].block[0]', statement: '2.1.setRelay', message: 'device 2 has no such command'
        }]);
        deepStrictEqual(host.calls, []);
    });

    it('skips validation when the host gives no language, as before', async () => {
        const host = new Host();
        const runner = new ProgramRunner().setReferenceManager(host).setCommander(host)
            .parseProgram({block: [{name: '9.9.anything', params: [1, 2, 3]}]});

        strictEqual(runner.language, undefined);
        deepStrictEqual((await runner.run()).commands.map(command => command.represent()), [{name: '9.9.anything', params: [1, 2, 3]}]);

        runner.setLanguage(language());
        strictEqual((await rejection(() => runner.run())).phase, 'validate');

        runner.setLanguage(undefined);
        await runner.run();
    });

    it('validates the program as parsed, not as the caller changes its object later', async () => {
        const host = new Host();
        const raw = {block: [ifStatement('1.level > 50', [setRelay()])]};
        const runner = new ProgramRunner().setReferenceManager(host).setCommander(host).setLanguage(language()).parseProgram(raw);

        raw.block[0].block[0].name = '2.9.x';

        deepStrictEqual((await runner.run()).commands.map(command => command.represent()), [setRelay()]);
    });

    it('reports a language that cannot be read as a validate-phase error', async () => {
        const host = new Host();
        const runner = new ProgramRunner().setReferenceManager(host).setCommander(host)
            .setLanguage({variables: [], statements: {if: {component: 'compound', levels: 1 as any}}}).parseProgram(program);
        const error = await rejection(() => runner.run());

        strictEqual(error.phase, 'validate');
        ok(error.cause instanceof TypeError);
        deepStrictEqual(host.calls, []);
    });

    it('keeps the old behaviour when run() comes before parseProgram()', async () => {
        const host = new Host();
        const error = await rejection(() => new ProgramRunner().setReferenceManager(host).setCommander(host).setLanguage(language()).run());

        strictEqual(error.phase, 'load');
    });
});
