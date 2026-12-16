import {describe, it} from 'mocha';
import {deepStrictEqual, ok, strictEqual, throws} from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import {checkCondition, validateProgram, ValidationViolation} from '../src/ProgramValidator';
import {ARITHMETIC_OPERATORS, BINARY_OPERATORS, ZERO_DIVISOR_OPERATORS, findReferenceTargets} from '../src/ConditionGrammar';
import {Language} from '../src/Language';
import {Condition} from '../src/Condition';
import {ReferenceRegistry} from '../src/ReferenceRegistry';
import {ProgramRunner} from '../src/ProgramRunner';
import {IReferenceManager} from '../src/IReferenceManager';
import {ICommander} from '../src/ICommander';
import {ReferencedValue, ReferencedValueItemsAsObject} from '../src/ReferencedValue';

// The checks the editors need to show every problem on its block: conditions
// against the interpreter's grammar, the Else count, empty blocks, the
// `incomplete` flag, and programs in the editors' readable form (commands by
// statement key, references by variable label).

const language = (): Language => ({
    variables: [
        {id: '1.level', label: 'Tank.level', type: 'number'},
        {id: '2.relay', label: 'Pump.relay', type: 'string'},
        {id: '2.enabled', label: 'Pump.enabled', type: 'Boolean'},
        {id: '2.untyped', label: 'Pump.untyped'},
        {id: '2.flow', label: 'Pump.flow rate', type: 'number'}
    ],
    statements: {
        _: {name: '_', component: 'compound', levels: [-1]},
        fork: {name: 'fork', component: 'compound', avoidParents: ['fork', 'switch'], extensions: {enableCondition: false}},
        if: {name: 'if', component: 'compound', avoidParents: ['switch'], extensions: {enableCondition: true}},
        elseif: {name: 'elseif', component: 'compound', parents: ['fork'], avoidPositions: ['first'], extensions: {enableCondition: true}},
        else: {name: 'else', component: 'compound', parents: ['fork'], extensions: {enableCondition: false}},
        switch: {name: 'switch', component: 'compound', avoidParents: ['fork', 'switch'], extensions: {enableCondition: false}},
        case: {name: 'case', component: 'compound', parents: ['switch'], extensions: {enableCondition: true}},
        default: {name: 'default', component: 'compound', parents: ['switch'], extensions: {enableCondition: false}},
        while: {name: 'while', component: 'compound', avoidParents: ['fork', 'switch'], extensions: {enableCondition: true}},
        write: {
            name: 'write', component: 'cmd', avoidParents: ['fork', 'switch'],
            extensions: {params: {type: 'structure', defs: [{name: 'reference', type: 'string'}, {name: 'value', type: 'string'}]}}
        },
        '2.1.setRelay': {
            name: '2.1.setRelay', component: 'cmd', label: 'Pump.setRelay', avoidParents: ['fork', 'switch'],
            extensions: {params: {type: 'structure', defs: [{name: 'state', type: 'string'}, {name: 'seconds', type: 'number'}]}}
        },
        '2.2.flags': {name: '2.2.flags', component: 'cmd', label: 'Pump.flags', extensions: {params: {type: 'array', defs: 'boolean'}}}
    }
});

// Device commands (deviceId.commandId.commandValue), which the hosts rename.
const isDeviceCommand = (key: string, statement: Language['statements'][string]) =>
    statement.component === 'cmd' && !!statement.label && /^[^.]+\.[^.]+\.[^.]+$/.test(key);

// The language as an editor holds it: device commands keyed by their label.
const readableLanguage = (from: Language): Language => {
    const statements: Language['statements'] = {};

    Object.entries(from.statements).forEach(([key, statement]) => {
        const name = isDeviceCommand(key, statement) ? statement.label! : key;

        statements[name] = {...statement, name};
    });

    return {...from, statements};
};

// The hosts' serialized -> readable replacement (iotix-react
// capabilityAndVariablesReplacers.ts): ids by labels, as whole tokens.
const toReadable = (program: any, from: Language): any => {
    const replace = (text: string, what: string, by: string) =>
        text.replace(new RegExp(`(?<![\\w.])${what.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w.])`, 'g'), by);
    let text = JSON.stringify(program);

    Object.entries(from.statements).forEach(([key, statement]) => {
        if (isDeviceCommand(key, statement)) {
            text = replace(text, key, statement.label!);
        }
    });
    from.variables.forEach(variable => text = replace(text, variable.id!, variable.label));

    return JSON.parse(text);
};

const setRelay = (params: any[] = ['close', '10']) => ({name: '2.1.setRelay', params});
const ifStatement = (condition: any, block: any[] = [setRelay()]) => ({name: 'if', condition, block});
const rules = (violations: ValidationViolation[]) => violations.map(({rule, path}) => `${rule} ${path}`);
const messages = (condition: string) => validateProgram({block: [ifStatement(condition)]}, language()).map(({rule, message}) => `${rule}: ${message}`);

const interpreterError = (condition: string): string => {
    try {
        new Condition(condition, new ReferenceRegistry());
    } catch (e: any) {
        return e.message;
    }

    throw new Error(`the interpreter accepted ${condition}`);
};

const fixturesDirectory = path.join(__dirname, '..', 'iotix-shared-tests', 'fixtures', 'evaluation');
const readJson = (file: string) => JSON.parse(fs.readFileSync(path.join(fixturesDirectory, file), 'utf8'));

describe('ProgramValidator: references by label', () => {
    it('accepts a program in the editors\' readable form', () => {
        const program = {
            block: [
                {name: 'write', params: ['2.enabled', 'true']},
                {
                    name: 'fork', condition: '', block: [
                        ifStatement('1.level > 50 && 2.relay === \'open\' && 2.flow >= 1.5', [setRelay()]),
                        {name: 'elseif', condition: '2.enabled == true', block: [{name: '2.2.flags', params: ['true']}]},
                        {name: 'else', condition: '', block: [{name: 'write', params: ['2.flow', '3']}]}
                    ]
                }
            ]
        };
        const readable = toReadable(program, language());

        strictEqual(readable.block[1].block[0].condition, 'Tank.level > 50 && Pump.relay === \'open\' && Pump.flow rate >= 1.5');
        strictEqual(readable.block[1].block[0].block[0].name, 'Pump.setRelay');
        deepStrictEqual(validateProgram(program, language()), []);
        deepStrictEqual(validateProgram(readable, readableLanguage(language())), []);
    });

    it('reports an unknown parameter of a device known by label, and an unknown device', () => {
        const violations = validateProgram({
            block: [
                ifStatement('Tank.nope > 1 && Nowhere.level > 1'),
                {name: 'write', params: ['Pump.gone', '1']},
                {name: 'write', params: ['Tank.level', 'abc']}
            ]
        }, language());

        deepStrictEqual(violations.map(({rule, path, message}) => `${rule} ${path}: ${message}`), [
            'unknown-parameter block[0].condition: device Tank has no parameter "nope"',
            'unknown-device block[0].condition: device Nowhere (in Nowhere.level) is not known',
            'unknown-parameter block[1].params[0]: device Pump has no parameter "gone"',
            'argument-type block[2].params[1]: parameter Tank.level is a number, got "abc"'
        ]);
    });

    it('reports a command a device known by label does not have, in the readable form', () => {
        const violations = validateProgram({block: [{name: 'Pump.explode', params: []}, {name: 'Nowhere.x', params: []}]},
            readableLanguage(language()));

        deepStrictEqual(violations.map(({rule, message}) => `${rule}: ${message}`), [
            'unknown-command: device Pump has no such command',
            'unknown-statement: is not a statement of the language'
        ]);
    });

    it('finds labels with spaces as whole tokens, and only ids without labels', () => {
        const labels = language().variables.map(variable => variable.label);

        deepStrictEqual(findReferenceTargets('Pump.flow rate > 1 && Pump.flow rates > 1 && 2.flow > 1', labels),
            ['Pump.flow rate', 'Pump.flow', '2.flow']);
        deepStrictEqual(findReferenceTargets('Pump.flow rate > 1 && 2.flow > 1'), ['Pump.flow', '2.flow']);
    });

    it('accepts every valid shared fixture in both forms', () => {
        const files = fs.readdirSync(fixturesDirectory).filter(name => name.endsWith('.json') && !name.startsWith('language'));

        ok(files.length >= 2);

        files.forEach(file => {
            const fixture = readJson(file);
            const fixtureLanguage: Language = readJson(fixture.language);

            deepStrictEqual(validateProgram(fixture.program, fixtureLanguage), [], file);
            deepStrictEqual(validateProgram(toReadable(fixture.program, fixtureLanguage), readableLanguage(fixtureLanguage)), [], `${file}, readable`);
        });
    });
});

describe('ProgramValidator: expression', () => {
    it('reports a condition outside the grammar with the interpreter\'s message', () => {
        [
            '1.level >',
            '1.level > 50 ? 1 : 0',
            'alert(1.level)',
            'hours(1.level) > 3',
            '1.level % 2 == 0',
            '!(1.level > 1)',
            'level > 5',
            '1.level.x > 1',
            '1.level(now) > 1',
            '\'abc'
        ].forEach(condition => {
            const violations = validateProgram({block: [ifStatement(condition)]}, language())
                .filter(violation => violation.rule === 'expression');

            deepStrictEqual(violations.map(({path, statement, message}) => ({path, statement, message})),
                [{path: 'block[0].condition', statement: 'if', message: interpreterError(condition)}], condition);
        });
    });

    it('gives a character position in the condition as written, here and in the interpreter', () => {
        strictEqual(interpreterError('1.level >'), 'Could not parse condition "1.level >": Expected expression after > at character 9');
        deepStrictEqual(messages('1.level >'), ['expression: Could not parse condition "1.level >": Expected expression after > at character 9']);
        deepStrictEqual(messages('Pump.flow rate + (2.relay'),
            ['expression: Could not parse condition "Pump.flow rate + (2.relay": Unclosed ( at character 25']);
        strictEqual(interpreterError('1.level(now) > 1'), 'Unsupported function "1.level" in condition');
    });

    it('still checks the references of a condition it cannot parse', () => {
        deepStrictEqual(messages('9.x >'), [
            'expression: Could not parse condition "9.x >": Expected expression after > at character 5',
            'unknown-device: device 9 (in 9.x) is not known'
        ]);
    });

    it('reports a literal 0 divisor as the interpreter does at evaluation', () => {
        ['1.level / 0 > 1', '1.level / -0 > 1', '1.level / \'0\' > 1', '1.level / 0.0 > 1', 'Tank.level / 0 > 1 || 1.level / 0 > 2'].forEach(condition =>
            deepStrictEqual(messages(condition), ['expression: Division by zero'], condition));
        ['1.level / 2 > 1', '1.level * 0 > 1', '0 / 1.level > 1', '1.level - 0 > 1', '1.level / (1 - 1) > 1'].forEach(condition =>
            deepStrictEqual(messages(condition), [], condition));
    });

    it('reports arithmetic on a string or boolean parameter, never on an untyped or numeric one', () => {
        deepStrictEqual(messages('2.relay * 2 > 1'),
            ['expression: Cannot use non-numeric value of 2.relay (a string) in an arithmetic operation']);
        deepStrictEqual(messages('1 + Pump.enabled > 1'),
            ['expression: Cannot use non-numeric value of Pump.enabled (a boolean) in an arithmetic operation']);
        deepStrictEqual(messages('Pump.flow rate - Pump.relay > 1'),
            ['expression: Cannot use non-numeric value of Pump.relay (a string) in an arithmetic operation']);
        ['2.untyped * 2 > 1', '1.level * 2 > 1', '-2.relay > 1', '2.relay === \'open\'', '2.relay > 1', 'hours(now) + 1 > 2'].forEach(condition =>
            deepStrictEqual(messages(condition), [], condition));
    });

    it('takes which operators are arithmetic and which divide by zero from the interpreter\'s Operators', () => {
        BINARY_OPERATORS.forEach(operator => {
            const evaluate = (condition: string) => () => new Condition(condition, new ReferenceRegistry()).evaluate();
            const divides = (ZERO_DIVISOR_OPERATORS as readonly string[]).includes(operator);
            const arithmetic = (ARITHMETIC_OPERATORS as readonly string[]).includes(operator);

            if (divides) {
                throws(evaluate(`1 ${operator} 0`), /Division by zero/);
            } else {
                evaluate(`1 ${operator} 0`)();
            }

            if (arithmetic) {
                throws(evaluate(`'abc' ${operator} 1`), /Cannot use non-numeric value/);
            } else {
                evaluate(`'abc' ${operator} 1`)();
            }
        });
    });

    it('keeps checking structured conditions by their references only', () => {
        const violations = validateProgram({
            block: [
                ifStatement({operator: '/', operands: [{operator: 'parameter', operands: ['Tank.level']}, 0]}),
                ifStatement({operator: '>', operands: [{operator: 'parameter', operands: ['Tank.nope']}, 1]})
            ]
        }, language());

        deepStrictEqual(rules(violations), ['unknown-parameter block[1].condition']);
    });
});

describe('ProgramValidator: else-count', () => {
    it('reports every Else after the first of a fork or switch, as If.ts rejects them', () => {
        const violations = validateProgram({
            block: [
                {
                    name: 'fork', condition: '', block: [
                        ifStatement('1.level > 1'),
                        {name: 'else', condition: '', block: [setRelay()]},
                        {name: 'else', block: [setRelay()]},
                        {name: 'else', condition: null, block: [setRelay()]}
                    ]
                },
                {
                    name: 'switch', condition: '', block: [
                        {name: 'case', condition: '1.level > 1', block: [setRelay()]},
                        {name: 'default', condition: '', block: [setRelay()]},
                        {name: 'default', condition: '', block: [setRelay()]}
                    ]
                },
                {name: 'fork', condition: '', block: [ifStatement('1.level > 1'), {name: 'else', condition: '', block: [setRelay()]}]}
            ]
        }, language());

        deepStrictEqual(rules(violations), [
            'else-count block[0].block[2]',
            'else-count block[0].block[3]',
            'else-count block[1].block[2]'
        ]);
        strictEqual(violations[0].statement, 'else');
        strictEqual(violations[0].message, 'Too many else branches: a fork can have only one branch without a condition');
        strictEqual(violations[2].message, 'Too many else branches: a switch can have only one branch without a condition');
    });

    it('blames a new branch that still needs its condition, not the Else after it', () => {
        const violations = validateProgram({
            block: [{
                name: 'fork', condition: '', block: [
                    ifStatement('1.level > 1'),
                    {name: 'elseif', condition: '', block: [setRelay()]},
                    {name: 'else', condition: '', block: [setRelay()]}
                ]
            }]
        }, language());

        deepStrictEqual(rules(violations), ['condition block[0].block[1].condition']);
    });
});

describe('ProgramValidator: empty-block', () => {
    it('reports the program\'s own empty block, and every compound statement\'s', () => {
        deepStrictEqual(validateProgram({block: []}, language()),
            [{rule: 'empty-block', path: 'block', statement: '_', message: 'Empty block', incomplete: true}]);

        const violations = validateProgram({
            block: [
                ifStatement('1.level > 1', []),
                {name: 'while', condition: '1.level > 1'},
                {name: 'fork', condition: '', block: []},
                {name: 'fork', condition: '', block: [ifStatement('1.level > 1'), {name: 'elseif', condition: '1.level > 0', block: []}, {name: 'else', condition: '', block: []}]},
                {name: 'switch', condition: '', block: [{name: 'case', condition: '1.level > 1', block: []}, {name: 'default', condition: '', block: []}]},
                {...setRelay(), block: []},
                {name: 'notify', block: []}
            ]
        }, language());

        deepStrictEqual(violations.map(({rule, path, statement}) => `${rule} ${path} ${statement}`), [
            'empty-block block[0].block if',
            'empty-block block[1].block while',
            'empty-block block[2].block fork',
            'empty-block block[3].block[1].block elseif',
            'empty-block block[3].block[2].block else',
            'empty-block block[4].block[0].block case',
            'empty-block block[4].block[1].block default',
            'unknown-statement block[6] notify'
        ]);
        strictEqual(violations[0].message, 'Empty block');
        strictEqual(violations[2].message, 'Empty block: needs at least one branch');
    });

    it('matches what the parser rejects as empty', () => {
        [
            {block: []},
            {block: [ifStatement('1.level > 1', [])]},
            {block: [{name: 'while', condition: '1.level > 1', block: []}]},
            {block: [{name: 'fork', condition: '', block: []}]},
            {block: [{name: 'switch', condition: '', block: [{name: 'case', condition: '1.level > 1', block: []}]}]}
        ].forEach(program => {
            throws(() => new ProgramRunner().parseProgram(program), JSON.stringify(program));
            ok(validateProgram(program, language()).some(violation => violation.rule === 'empty-block'), JSON.stringify(program));
        });
    });
});

describe('ProgramValidator: incomplete', () => {
    it('marks a missing condition, an empty block and too few structure parameters, and nothing else', () => {
        const violations = validateProgram({
            block: [
                ifStatement('', []),
                setRelay(['close']),
                setRelay([]),
                setRelay(['close', '1', '2']),
                {name: 'fork', condition: '1.level > 1', block: [ifStatement('1.level > 1')]},
                {name: 'write', params: ['2.relay']}
            ]
        }, language());

        deepStrictEqual(violations.map(({rule, path, incomplete}) => `${rule} ${path}${incomplete ? ' incomplete' : ''}`), [
            'condition block[0].condition incomplete',
            'empty-block block[0].block incomplete',
            'arity block[1] incomplete',
            'arity block[2] incomplete',
            'arity block[3]',
            'condition block[4].condition',
            'arity block[5] incomplete'
        ]);
        ok(violations.filter(violation => !violation.incomplete).every(violation => !('incomplete' in violation)));
    });

    it('is still a violation the runner rejects', async () => {
        const host = new (class implements IReferenceManager, ICommander {
            calls: string[] = [];

            async load(references: ReferencedValueItemsAsObject[]): Promise<ReferencedValue[]> {
                this.calls.push('load');
                return [];
            }

            async sendCommands(): Promise<void> {
                this.calls.push('sendCommands');
            }

            async store(): Promise<void> {
                this.calls.push('store');
            }
        })();
        const runner = new ProgramRunner().setReferenceManager(host).setCommander(host).setLanguage(language())
            .parseProgram({block: [setRelay(['close'])]});

        try {
            await runner.run();
        } catch (error: any) {
            strictEqual(error.phase, 'validate');
            deepStrictEqual(error.cause.violations.map((violation: ValidationViolation) => violation.incomplete), [true]);
            deepStrictEqual(host.calls, []);
            return;
        }

        throw new Error('expected run() to reject');
    });
});

describe('checkCondition', () => {
    it('checks one condition against the language, by id or label', () => {
        deepStrictEqual(checkCondition('', language()), []);
        deepStrictEqual(checkCondition('   ', language()), []);
        deepStrictEqual(checkCondition('Tank.level > 50 && Pump.flow rate < 2', language()), []);
        deepStrictEqual(checkCondition('Tank.level > 50 and Pump.flow rate < 2 or Tank.level < 10', language()), []);
        deepStrictEqual(checkCondition('1.level > 50', language()), []);
        deepStrictEqual(checkCondition('Tank.nope / 0 > 1 &&', language()), [
            {rule: 'expression', message: 'Could not parse condition "Tank.nope / 0 > 1 &&": Expected expression after && at character 20'},
            {rule: 'unknown-parameter', message: 'device Tank has no parameter "nope"'}
        ]);
        deepStrictEqual(checkCondition('Pump.relay / 0 > 1', language()), [
            {rule: 'expression', message: 'Cannot use non-numeric value of Pump.relay (a string) in an arithmetic operation'},
            {rule: 'expression', message: 'Division by zero'}
        ]);
    });
});

describe('ProgramValidator: invalid shared fixtures', () => {
    // What the validator reports for each invalid fixture with the language of
    // its first case that names one (the fixtures' language.json otherwise).
    // Every fixture except runaway-loop, which only fails after 10,000 loop
    // iterations, has at least one violation.
    const expected: {[file: string]: string[]} = {
        'capability-removed.json': ['unknown-command block[0].block[0].block[0].block[0]', 'unknown-command block[0].block[1].block[0].block[0]'],
        'command-with-children.json': ['children block[0]'],
        'division-by-zero.json': ['expression block[0].condition'],
        'empty-block.json': ['empty-block block[0].block'],
        'incomplete-expression.json': ['expression block[0].condition'],
        'malformed-command.json': ['unknown-statement block[0]'],
        'malformed-write.json': ['arity block[0]'],
        'missing-condition.json': ['condition block[0].condition'],
        'nesting-parent.json': ['parent block[0].block[1]'],
        'nesting-position.json': ['position block[0].block[0]', 'position block[0].block[0]'],
        'non-numeric-arithmetic.json': ['expression block[0].condition'],
        'non-numeric-command-ids.json': ['unknown-device block[0]'],
        'runaway-loop.json': [],
        'two-else-branches.json': ['position block[0].block[1]', 'else-count block[0].block[2]'],
        'unknown-command.json': ['unknown-command block[0].block[0]'],
        'unknown-device.json': ['unknown-device block[0].block[0]'],
        'unknown-parameter.json': ['unknown-parameter block[0].condition'],
        'unknown-statement.json': ['unknown-statement block[0]'],
        'unresolved-reference.json': ['unknown-device block[0].condition', 'unknown-device block[0].condition'],
        'unsupported-function.json': ['expression block[0].condition'],
        'unsupported-syntax.json': ['expression block[0].condition'],
        'write-wrong-type.json': ['argument-type block[0].params[1]'],
        'wrong-argument-type.json': ['argument-type block[0].block[0].params[0]'],
        'wrong-arity.json': ['arity block[0].block[0]']
    };

    it('covers every invalid fixture', () => {
        deepStrictEqual(fs.readdirSync(path.join(fixturesDirectory, 'invalid')).filter(name => name.endsWith('.json')).sort(),
            Object.keys(expected).sort());
    });

    Object.entries(expected).forEach(([file, expectedRules]) => it(file, () => {
        const fixture = readJson(path.join('invalid', file));
        const languageFile = fixture.cases.map((item: any) => item.language).find((name: string | undefined) => name) ?? 'language.json';
        const fixtureLanguage: Language = readJson(languageFile);

        deepStrictEqual(rules(validateProgram(fixture.program, fixtureLanguage)), expectedRules);
        deepStrictEqual(rules(validateProgram(toReadable(fixture.program, fixtureLanguage), readableLanguage(fixtureLanguage))), expectedRules,
            'readable form');
    }));
});

describe('Validator files copied into the editors', () => {
    const imports = (file: string) => {
        const source = fs.readFileSync(path.join(__dirname, '..', 'src', file), 'utf8');
        const regex = /^import[^;]*?from\s+'([^']+)'/gm;
        const found: string[] = [];
        let match: RegExpExecArray | null;

        while ((match = regex.exec(source)) !== null) {
            found.push(match[1]);
        }

        return found;
    };

    it('depend only on each other and jsep', () => {
        deepStrictEqual(imports('ProgramValidator.ts'), ['./Language', './ConditionGrammar', './ConditionGrammar']);
        deepStrictEqual(imports('ConditionGrammar.ts'), ['jsep']);
        deepStrictEqual(imports('Language.ts'), []);
    });
});
