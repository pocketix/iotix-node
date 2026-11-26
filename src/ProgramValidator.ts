import {Language, LanguageParameterType, LanguagePosition, LanguageStatement, LanguageVariable} from './Language';
import {findReferenceTargets} from './BasicConditionParser';
import {Write} from './Write';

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
    | 'condition';

type ValidationViolation = {
    rule: ValidationRule;
    /** Where in the program, e.g. `block[0].block[1]` or `block[2].params[0]`. */
    path: string;
    /** The name of the statement the violation is in. */
    statement: string;
    message: string;
};

/**
 * Every way a program breaks the language it was validated against. Surfaces
 * as a ProgramRunnerError with phase "validate".
 */
class ProgramValidationError extends Error {
    public readonly violations: ValidationViolation[];

    constructor(violations: ValidationViolation[]) {
        super(`Program does not conform to the language: ${violations.map(formatViolation).join('; ')}`);
        this.name = 'ProgramValidationError';
        this.violations = violations;
    }
}

const ROOT = '_';
const COMMAND_NAME = /^([^.]+)\.[^.]+\.[^.]+$/;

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

class Validator {
    private readonly violations: ValidationViolation[] = [];
    private readonly statements: {[name: string]: LanguageStatement};
    private readonly variables = new Map<string, LanguageVariable>();
    private readonly devices = new Set<string>();

    constructor(language: Language) {
        this.statements = language && typeof language.statements === 'object' && language.statements !== null
            ? language.statements
            : {};

        (Array.isArray(language?.variables) ? language.variables : []).forEach(variable => {
            if (variable && typeof variable.id === 'string') {
                this.variables.set(variable.id, variable);
                this.devices.add(variable.id.split('.')[0]);
            }
        });

        Object.keys(this.statements).forEach(name => {
            const match = COMMAND_NAME.exec(name);

            if (match && this.statements[name]?.component === 'cmd') {
                this.devices.add(match[1]);
            }
        });
    }

    validate(program: any): ValidationViolation[] {
        this.block(Array.isArray(program?.block) ? program.block : [], ROOT, 0, 'block');

        return this.violations;
    }

    private report(rule: ValidationRule, path: string, statement: string, message: string): void {
        this.violations.push({rule, path, statement, message});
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
        const definition = own(this.statements, name);

        if (!definition) {
            this.unknown(raw, name, path);

            if (Array.isArray(raw.block)) {
                this.block(raw.block, name, level + 1, `${path}.block`);
            }

            return;
        }

        this.placement(definition, name, parent, level, position, length, path);

        if (definition.component === 'cmd') {
            if (Array.isArray(raw.block) && raw.block.length > 0) {
                this.report('children', path, name, `is a command and cannot contain statements, but contains ${raw.block.length}`);
            }

            this.params(definition, raw, name, path);

            if (name === Write.NAME && Array.isArray(raw.params)) {
                this.write(raw.params, name, path);
            }

            return;
        }

        this.condition(definition, raw, name, path);

        if (Array.isArray(raw.block)) {
            this.block(raw.block, name, level + 1, `${path}.block`);
        }
    }

    private unknown(raw: any, name: string, path: string): void {
        const command = COMMAND_NAME.exec(name);

        if (!command || raw.params === undefined) {
            this.report('unknown-statement', path, name, 'is not a statement of the language');
        } else if (this.devices.has(command[1])) {
            this.report('unknown-command', path, name, `device ${command[1]} has no such command`);
        } else {
            this.report('unknown-device', path, name, `device ${command[1]} is not known`);
        }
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
                    `takes ${defs.length} parameter(s) (${defs.map(def => def.name).join(', ')}), got ${params.length}`);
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
        const hasCondition = (typeof condition === 'string' && condition.trim() !== '') ||
            (!!condition && typeof condition === 'object');
        const conditionPath = `${path}.condition`;

        if (definition.extensions?.enableCondition === true && !hasCondition) {
            this.report('condition', conditionPath, name, 'needs a condition');
        }

        if (definition.extensions?.enableCondition !== true && hasCondition) {
            this.report('condition', conditionPath, name, `takes no condition, got ${quote(condition)}`);
        }

        if (!hasCondition) {
            return;
        }

        const targets = typeof condition === 'string'
            ? findReferenceTargets(condition)
            : structuredReferenceTargets(condition);

        [...new Set(targets)].forEach(target => this.reference(target, name, conditionPath));
    }

    private reference(target: unknown, name: string, path: string): LanguageVariable | undefined {
        const variable = typeof target === 'string' ? this.variables.get(target) : undefined;

        if (variable) {
            return variable;
        }

        const device = typeof target === 'string' && target.indexOf('.') > 0 ? target.split('.')[0] : undefined;

        if (device === undefined) {
            this.report('unknown-parameter', path, name, `${quote(target)} is not a device parameter ("deviceId.parameter")`);
        } else if (this.devices.has(device)) {
            this.report('unknown-parameter', path, name, `device ${device} has no parameter "${(target as string).slice(device.length + 1)}"`);
        } else {
            this.report('unknown-device', path, name, `device ${device} (in ${target}) is not known`);
        }

        return undefined;
    }
}

/**
 * Checks a program, in the form the editors save it with names replaced by
 * ids, against `language`, and returns every violation found (an empty array
 * for a valid program). It does not parse expressions; ProgramRunner parses
 * the program first, so a malformed program is rejected before this runs.
 * Hosts can call it on their own, e.g. when a program is saved.
 */
function validateProgram(program: unknown, language: Language): ValidationViolation[] {
    return new Validator(language).validate(program);
}

export {validateProgram, ProgramValidationError, ValidationViolation, ValidationRule};
