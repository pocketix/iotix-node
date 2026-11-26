/*
 * Checks a program against a language and reports every problem with its
 * path in the program.
 *
 * Copied verbatim, with ConditionGrammar.ts and Language.ts, into iotix-react
 * and iotixng, which show the violations on the blocks they belong to. Keep
 * the copies in sync with iotix-node's. Depends on those two files only (and,
 * through ConditionGrammar.ts, on jsep).
 */
import type {Language, LanguageParameterType, LanguagePosition, LanguageStatement, LanguageVariable} from './Language';
import type {ConditionNode, ConditionReference} from './ConditionGrammar';
import {ARITHMETIC_OPERATORS, ConditionSyntaxError, ZERO_DIVISOR_OPERATORS, findReferences, parseCondition} from './ConditionGrammar';

/**
 * The rules a program is checked against, one per kind of violation:
 *
 * - `unknown-statement`: a statement whose name is not in the language and is
 *   not shaped like a command.
 * - `unknown-device`: a command, condition or Write naming a device that has
 *   no command and no parameter in the language.
 * - `unknown-command`: a command of a known device that is not in the language.
 * - `unknown-parameter`: a condition or Write naming a parameter its device
 *   does not have.
 * - `arity`: a command with the wrong number of parameters, or with `params`
 *   that is not an array.
 * - `argument-type`: a command parameter, or a Write value, of the wrong
 *   basic type (number, string, boolean).
 * - `parent`, `level`, `position`: the metamodel's `parents`/`avoidParents`,
 *   `levels`/`avoidLevels` and `positions`/`avoidPositions`, with the
 *   editors' meaning (`checkPosition.ts` in iotix-react). Top-level
 *   statements are at level 0 with the parent `_`; children of a compound
 *   statement are one level deeper.
 * - `children`: a `cmd` statement with a non-empty `block`.
 * - `condition`: a compound statement whose `enableCondition` is true without a
 *   condition, or one whose `enableCondition` is not true with a condition.
 * - `expression`: a condition string outside the interpreter's grammar (the
 *   interpreter's parse error), or one that always fails when evaluated: a
 *   literal 0 divisor, or arithmetic on a parameter whose `type` is string or
 *   boolean.
 * - `else-count`: more than one branch without a condition in a `fork` or
 *   `switch`, reported on each one after the first.
 * - `empty-block`: a compound statement, or the program, with an empty block.
 *
 * References (in conditions and Writes) are resolved by a variable's `id`,
 * else by its `label`, so a program can be checked both in the form the
 * interpreter runs (named by id) and in the form the editors show (named by
 * label and by the editor's statement keys).
 */
type ValidationRule =
    | 'unknown-statement'
    | 'unknown-device'
    | 'unknown-command'
    | 'unknown-parameter'
    | 'arity'
    | 'argument-type'
    | 'parent'
    | 'level'
    | 'position'
    | 'children'
    | 'condition'
    | 'expression'
    | 'else-count'
    | 'empty-block';

type ValidationViolation = {
    rule: ValidationRule;
    /** Where in the program, e.g. `block[0].block[1]`, `block[2].params[0]` or `block[0].condition`. */
    path: string;
    /** The name of the statement the violation is in (`_` for the program's own block). */
    statement: string;
    message: string;
    /**
     * Set on the violations every newly added block has until it is filled
     * in: a missing condition, an empty block, and a structure command with
     * fewer parameters than it takes. Editors may show them as unfinished
     * rather than wrong; a program with any violation is still rejected.
     */
    incomplete?: true;
};

/** A problem of one condition, from checkCondition(). */
type ConditionProblem = {rule: ValidationRule; message: string};

/**
 * Every way a program breaks the language it was validated against. Surfaces
 * as a ProgramRunnerError with phase "validate".
 */
class ProgramValidationError extends Error {
    public readonly violations: ValidationViolation[];

    constructor(violations: ValidationViolation[]) {
        super(`Program does not conform to the language: ${violations.map(formatViolation).join('; ')}`);
        // Keeps instanceof working when compiled to ES5.
        Object.setPrototypeOf(this, new.target.prototype);
        this.name = 'ProgramValidationError';
        this.violations = violations;
    }
}

const ROOT = '_';
// The statements the interpreter knows by name (Write.NAME, Fork.NAME and
// Switch.NAME in iotix-node).
const WRITE = 'write';
const BRANCH_CONTAINERS = ['fork', 'switch'];
// A command named by id (deviceId.commandId.commandValue), and one named by
// an editor's statement key (Device.command).
const COMMAND_NAME = /^([^.]+)\.[^.]+\.[^.]+$/;
const READABLE_COMMAND_NAME = /^([^.]+)\.[^.]+$/;

const formatViolation = (violation: ValidationViolation) =>
    `${violation.path} "${violation.statement}": [${violation.rule}] ${violation.message}`;

const own = <T>(map: {[key: string]: T} | undefined, key: string): T | undefined =>
    map && typeof map === 'object' && Object.prototype.hasOwnProperty.call(map, key) ? map[key] : undefined;

const typeName = (type: LanguageParameterType | undefined): string | undefined => {
    if (typeof type === 'function') {
        return type.name.toLowerCase();
    }

    return typeof type === 'string' ? type.toLowerCase() : undefined;
};

/**
 * Whether `value` is of the basic type `type`. Command parameters are saved as
 * strings, so a number may be a numeric string and a boolean "true"/"false".
 * A type name other than number, string or boolean is not checked.
 */
const matchesType = (value: unknown, type: string | undefined): boolean => {
    switch (type) {
        case 'number':
            return typeof value === 'number'
                ? Number.isFinite(value)
                : typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value));
        case 'string':
            return typeof value === 'string';
        case 'boolean':
            return typeof value === 'boolean' || value === 'true' || value === 'false';
        default:
            return true;
    }
};

const quote = (value: unknown) => value === undefined ? 'nothing' : JSON.stringify(value);

const ordinalPosition = (position: number, length: number) => `position ${position} of ${length} (0-based)`;

// The editors' testPosition (iotix-react checkPosition.ts).
const isAtPosition = (position: number, length: number, item: LanguagePosition) =>
    (typeof item === 'number' && position === item) ||
    (item === 'first' && position === 0) ||
    (item === 'last' && position === length - 1) ||
    (item === 'middle' && position > 0 && position < length - 1);

/** Reference targets in a structured condition (`{operator, operands}`). */
const structuredReferenceTargets = (condition: any): string[] => {
    if (!condition || typeof condition !== 'object' || !Array.isArray(condition.operands)) {
        return [];
    }

    if (condition.operator === 'parameter') {
        return typeof condition.operands[0] === 'string' ? [condition.operands[0]] : [];
    }

    return condition.operands.flatMap(structuredReferenceTargets);
};

const hasCondition = (condition: unknown) =>
    (typeof condition === 'string' && condition.trim() !== '') || (!!condition && typeof condition === 'object');

const isEmptyBlock = (block: unknown) => !Array.isArray(block) || block.length === 0;

/** The language's statements, variables and devices, indexed for lookups. */
class LanguageIndex {
    readonly statements: {[name: string]: LanguageStatement};
    /** Every variable label, for finding references in a condition. */
    readonly labels: string[] = [];
    private readonly byId = new Map<string, LanguageVariable>();
    private readonly byLabel = new Map<string, LanguageVariable>();
    /** Devices that have a parameter or a command, by id or by name. */
    private readonly devices = new Set<string>();
    /** Devices named by label or by an editor's statement key (`Device.command`). */
    private readonly readableDevices = new Set<string>();

    constructor(language: Language) {
        this.statements = language && typeof language.statements === 'object' && language.statements !== null
            ? language.statements
            : {};

        (Array.isArray(language?.variables) ? language.variables : []).forEach(variable => {
            if (variable && typeof variable.id === 'string') {
                this.byId.set(variable.id, variable);
                this.devices.add(variable.id.split('.')[0]);
            }

            if (variable && typeof variable.label === 'string' && variable.label !== '') {
                if (!this.byLabel.has(variable.label)) {
                    this.byLabel.set(variable.label, variable);
                    this.labels.push(variable.label);
                }

                if (variable.label.indexOf('.') > 0) {
                    this.devices.add(variable.label.split('.')[0]);
                    this.readableDevices.add(variable.label.split('.')[0]);
                }
            }
        });

        Object.keys(this.statements).forEach(name => {
            if (this.statements[name]?.component !== 'cmd') {
                return;
            }

            const byId = COMMAND_NAME.exec(name);
            const readable = READABLE_COMMAND_NAME.exec(name);

            if (byId) {
                this.devices.add(byId[1]);
            } else if (readable) {
                this.devices.add(readable[1]);
                this.readableDevices.add(readable[1]);
            }
        });
    }

    statement(name: string): LanguageStatement | undefined {
        return own(this.statements, name);
    }

    /** Why `name`, which is not in the language, is not a statement. */
    unknownStatement(name: string, hasParams: boolean): ConditionProblem {
        const byId = COMMAND_NAME.exec(name);
        const readable = READABLE_COMMAND_NAME.exec(name);

        if (hasParams && byId) {
            return this.devices.has(byId[1])
                ? {rule: 'unknown-command', message: `device ${byId[1]} has no such command`}
                : {rule: 'unknown-device', message: `device ${byId[1]} is not known`};
        }

        if (hasParams && readable && this.readableDevices.has(readable[1])) {
            return {rule: 'unknown-command', message: `device ${readable[1]} has no such command`};
        }

        return {rule: 'unknown-statement', message: 'is not a statement of the language'};
    }

    /** The variable `target` names, by id, else by label, or why there is none. */
    resolve(target: unknown): {variable: LanguageVariable} | ConditionProblem {
        const variable = typeof target === 'string' ? this.byId.get(target) ?? this.byLabel.get(target) : undefined;

        if (variable) {
            return {variable};
        }

        const device = typeof target === 'string' && target.indexOf('.') > 0 ? target.split('.')[0] : undefined;

        if (device === undefined) {
            return {rule: 'unknown-parameter', message: `${quote(target)} is not a device parameter ("deviceId.parameter")`};
        }

        if (this.devices.has(device)) {
            return {rule: 'unknown-parameter', message: `device ${device} has no parameter "${(target as string).slice(device.length + 1)}"`};
        }

        return {rule: 'unknown-device', message: `device ${device} (in ${target}) is not known`};
    }
}

const isZeroLiteral = (node: ConditionNode): boolean =>
    (node.kind === 'literal' && Number(node.value) === 0) || (node.kind === 'negate' && isZeroLiteral(node.operand));

/**
 * The problems of the condition string `raw`: whether the interpreter can
 * parse it, whether every reference names a variable, and the two failures
 * evaluating it always ends in (a literal 0 divisor, arithmetic on a string
 * or boolean parameter).
 */
function conditionProblems(raw: string, index: LanguageIndex): ConditionProblem[] {
    const problems: ConditionProblem[] = [];
    const add = (problem: ConditionProblem) => {
        if (!problems.some(item => item.rule === problem.rule && item.message === problem.message)) {
            problems.push(problem);
        }
    };
    let references: ConditionReference[];
    let tree: ConditionNode | undefined;

    try {
        ({tree, references} = parseCondition(raw, index.labels));
    } catch (e) {
        if (!(e instanceof ConditionSyntaxError)) {
            throw e;
        }

        add({rule: 'expression', message: e.message});
        references = findReferences(raw, index.labels);
    }

    const variables = references.map(({target}) => {
        const resolved = index.resolve(target);

        if ('variable' in resolved) {
            return resolved.variable;
        }

        add(resolved);
        return undefined;
    });

    const visit = (node: ConditionNode): void => {
        switch (node.kind) {
            case 'negate':
                visit(node.operand);
                return;
            case 'logical':
                visit(node.left);
                visit(node.right);
                return;
            case 'binary':
                if ((ARITHMETIC_OPERATORS as readonly string[]).includes(node.operator)) {
                    [node.left, node.right].forEach(operand => {
                        if (operand.kind !== 'reference') {
                            return;
                        }

                        const type = typeName(variables[operand.reference]?.type);

                        if (type === 'string' || type === 'boolean') {
                            add({
                                rule: 'expression',
                                message: `Cannot use non-numeric value of ${references[operand.reference].target} (a ${type}) in an arithmetic operation`
                            });
                        }
                    });
                }

                if ((ZERO_DIVISOR_OPERATORS as readonly string[]).includes(node.operator) && isZeroLiteral(node.right)) {
                    add({rule: 'expression', message: 'Division by zero'});
                }

                visit(node.left);
                visit(node.right);
                return;
            default:
                return;
        }
    };

    if (tree) {
        visit(tree);
    }

    return problems;
}

class Validator {
    private readonly violations: ValidationViolation[] = [];
    private readonly index: LanguageIndex;

    constructor(language: Language) {
        this.index = new LanguageIndex(language);
    }

    validate(program: any): ValidationViolation[] {
        // The interpreter's Program rejects an empty program block like any other (Block.ts).
        if (program && typeof program === 'object' && isEmptyBlock(program.block)) {
            this.report('empty-block', 'block', ROOT, 'Empty block', true);
        }

        this.block(Array.isArray(program?.block) ? program.block : [], ROOT, 0, 'block');

        return this.violations;
    }

    private report(rule: ValidationRule, path: string, statement: string, message: string, incomplete = false): void {
        this.violations.push(incomplete ? {rule, path, statement, message, incomplete: true} : {rule, path, statement, message});
    }

    private block(block: any[], parent: string, level: number, path: string): void {
        block.forEach((raw, index) => this.statement(raw, parent, level, index, block.length, `${path}[${index}]`));
    }

    private statement(raw: any, parent: string, level: number, position: number, length: number, path: string): void {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw) || typeof raw.name !== 'string') {
            this.report('unknown-statement', path, String(raw?.name ?? ''),
                'is not a statement of the language (expected an object with a "name")');
            return;
        }

        const name: string = raw.name;
        const definition = this.index.statement(name);

        if (!definition) {
            const {rule, message} = this.index.unknownStatement(name, raw.params !== undefined);

            this.report(rule, path, name, message);

            if (Array.isArray(raw.block)) {
                this.block(raw.block, name, level + 1, `${path}.block`);
                this.elseCount(raw.block, name, path);
            }

            return;
        }

        this.placement(definition, name, parent, level, position, length, path);

        if (definition.component === 'cmd') {
            if (Array.isArray(raw.block) && raw.block.length > 0) {
                this.report('children', path, name, `is a command and cannot contain statements, but contains ${raw.block.length}`);
            }

            this.params(definition, raw, name, path);

            if (name === WRITE && Array.isArray(raw.params)) {
                this.write(raw.params, name, path);
            }

            return;
        }

        this.condition(definition, raw, name, path);

        // Every compound statement the interpreter runs needs a non-empty
        // block: If and While branches (Block.ts), and Fork and Switch, whose
        // If needs a branch (If.ts). It rejects any other compound statement
        // whatever its block.
        if (isEmptyBlock(raw.block)) {
            this.report('empty-block', `${path}.block`, name,
                BRANCH_CONTAINERS.includes(name) ? 'Empty block: needs at least one branch' : 'Empty block', true);
        }

        if (Array.isArray(raw.block)) {
            this.block(raw.block, name, level + 1, `${path}.block`);
            this.elseCount(raw.block, name, path);
        }
    }

    /**
     * The interpreter's If (If.ts), which holds the branches of a fork or a
     * switch, rejects more than one branch without a condition (a falsy one).
     * A branch that is already reported as needing a condition is not counted,
     * so adding an Else if before an Else blames the new branch only.
     */
    private elseCount(block: any[], name: string, path: string): void {
        if (!BRANCH_CONTAINERS.includes(name)) {
            return;
        }

        const elses = block
            .map((branch, index) => ({branch, index}))
            .filter(({branch}) => branch && typeof branch === 'object' && !Array.isArray(branch) && !branch.condition &&
                !(typeof branch.name === 'string' && this.index.statement(branch.name)?.extensions?.enableCondition === true));

        elses.slice(1).forEach(({branch, index}) => this.report('else-count', `${path}.block[${index}]`, String(branch.name ?? ''),
            `Too many else branches: a ${name} can have only one branch without a condition`));
    }

    private placement(definition: LanguageStatement, name: string, parent: string, level: number,
                      position: number, length: number, path: string): void {
        const where = parent === ROOT ? 'at the top level (parent "_")' : `inside "${parent}"`;

        if (definition.parents && !definition.parents.includes(parent)) {
            this.report('parent', path, name, `must be inside one of ${JSON.stringify(definition.parents)}, but is ${where}`);
        }

        if (definition.avoidParents && definition.avoidParents.includes(parent)) {
            this.report('parent', path, name, `must not be inside "${parent}"`);
        }

        if (definition.levels && !definition.levels.includes(level)) {
            this.report('level', path, name, `must be at nesting level ${JSON.stringify(definition.levels)}, but is at level ${level}`);
        }

        if (definition.avoidLevels && definition.avoidLevels.includes(level)) {
            this.report('level', path, name, `must not be at nesting level ${level}`);
        }

        if (definition.positions && !definition.positions.some(item => isAtPosition(position, length, item))) {
            this.report('position', path, name,
                `must be at position ${JSON.stringify(definition.positions)} of its block, but is at ${ordinalPosition(position, length)}`);
        }

        if (definition.avoidPositions && definition.avoidPositions.some(item => isAtPosition(position, length, item))) {
            this.report('position', path, name,
                `must not be at position ${JSON.stringify(definition.avoidPositions)} of its block, but is at ${ordinalPosition(position, length)}`);
        }
    }

    private params(definition: LanguageStatement, raw: any, name: string, path: string): void {
        const params = raw.params;
        const spec = definition.extensions?.params;

        if (!Array.isArray(params)) {
            this.report('arity', path, name, `params must be an array, got ${quote(params)}`);
            return;
        }

        if (!spec) {
            if (params.length > 0) {
                this.report('arity', path, name, `takes no parameters, got ${params.length}`);
            }

            return;
        }

        if (spec.type === 'structure') {
            const defs = Array.isArray(spec.defs) ? spec.defs : [];

            if (params.length !== defs.length) {
                this.report('arity', path, name,
                    `takes ${defs.length} parameter(s) (${defs.map(def => def.name).join(', ')}), got ${params.length}`,
                    params.length < defs.length);
            }

            defs.forEach((def, index) => {
                const type = typeName(def.type);

                if (index < params.length && !matchesType(params[index], type)) {
                    this.report('argument-type', `${path}.params[${index}]`, name,
                        `parameter "${def.name}" must be a ${type}, got ${quote(params[index])}`);
                }
            });

            return;
        }

        const type = typeName(spec.defs as LanguageParameterType);

        params.forEach((param, index) => {
            if (!matchesType(param, type)) {
                this.report('argument-type', `${path}.params[${index}]`, name, `parameter ${index} must be a ${type}, got ${quote(param)}`);
            }
        });
    }

    private write(params: any[], name: string, path: string): void {
        const [target, value] = params;
        const variable = this.reference(target, name, `${path}.params[0]`);
        const type = typeName(variable?.type);

        if (variable && params.length > 1 && !matchesType(value, type)) {
            this.report('argument-type', `${path}.params[1]`, name, `parameter ${target} is a ${type}, got ${quote(value)}`);
        }
    }

    private condition(definition: LanguageStatement, raw: any, name: string, path: string): void {
        const condition = raw.condition;
        const conditionPath = `${path}.condition`;

        if (definition.extensions?.enableCondition === true && !hasCondition(condition)) {
            this.report('condition', conditionPath, name, 'needs a condition', true);
        }

        if (definition.extensions?.enableCondition !== true && hasCondition(condition)) {
            this.report('condition', conditionPath, name, `takes no condition, got ${quote(condition)}`);
        }

        if (!hasCondition(condition)) {
            return;
        }

        if (typeof condition === 'string') {
            conditionProblems(condition, this.index).forEach(({rule, message}) => this.report(rule, conditionPath, name, message));
            return;
        }

        structuredReferenceTargets(condition)
            .filter((target, index, targets) => targets.indexOf(target) === index)
            .forEach(target => this.reference(target, name, conditionPath));
    }

    private reference(target: unknown, name: string, path: string): LanguageVariable | undefined {
        const resolved = this.index.resolve(target);

        if ('variable' in resolved) {
            return resolved.variable;
        }

        this.report(resolved.rule, path, name, resolved.message);
        return undefined;
    }
}

/**
 * Checks a program against `language` and returns every violation found (an
 * empty array for a valid program). The program may be named by id, the way
 * the interpreter runs it, or the way an editor holds it (commands by the
 * editor's statement keys, references by variable labels). ProgramRunner
 * parses the program first, so it rejects some malformed programs before this
 * runs; this check covers what the parser rejects too, with a path, so an
 * editor can show each problem on its block. Hosts can call it on their own,
 * e.g. when a program is saved.
 */
function validateProgram(program: unknown, language: Language): ValidationViolation[] {
    return new Validator(language).validate(program);
}

/**
 * Checks one condition string against `language`, as validateProgram() checks
 * a statement's condition: the interpreter's grammar (its parse error as the
 * message), unknown devices and parameters (by id or label), a literal 0
 * divisor and arithmetic on string or boolean parameters. Returns [] for a
 * valid or an empty condition (whether a statement needs one is a matter of
 * the statement, see validateProgram()). For an editor's expression dialog.
 */
function checkCondition(condition: string, language: Language): ConditionProblem[] {
    return typeof condition === 'string' && condition.trim() !== ''
        ? conditionProblems(condition, new LanguageIndex(language))
        : [];
}

export {validateProgram, checkCondition, ProgramValidationError};
export type {ValidationViolation, ValidationRule, ConditionProblem};
