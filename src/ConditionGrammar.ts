/*
 * The grammar of a "basic condition" (a condition saved as a string).
 *
 * Copied verbatim, with ProgramValidator.ts and Language.ts, into iotix-react
 * and iotixng, so the editors check conditions with the interpreter's own
 * whitelist. Keep the copies in sync with iotix-node's. Depends on jsep only.
 *
 * iotix-node's BasicConditionParser builds the evaluable condition from the
 * tree parseCondition() returns, so this file is the one whitelist of what a
 * condition may contain.
 */
import jsep from 'jsep';

/** Date functions; each takes `now` as its only argument. */
const DATE_FUNCTIONS = ['hours', 'minutes', 'day', 'month', 'year'] as const;

/**
 * Binary operators that convert both operands with Number() and throw
 * `Cannot use non-numeric value ...` on NaN (Operator.toNumber in Operators.ts).
 */
const ARITHMETIC_OPERATORS = ['+', '-', '*', '/'] as const;

// === / !== are accepted as aliases of == / !=, since Equal/NotEqual already
// compare strictly.
const COMPARISON_OPERATORS = ['<', '<=', '>', '>=', '==', '===', '!=', '!=='] as const;

/**
 * Word aliases of the logical operators, parsed with the same precedence and
 * turned into && and || in the tree, so the rest of the interpreter only
 * sees && and ||. Lower case only.
 */
const LOGICAL_ALIASES = {and: '&&', or: '||'} as const;

Object.entries(LOGICAL_ALIASES).forEach(([alias, operator]) => jsep.addBinaryOp(alias, jsep.binary_ops[operator]));

/** Every binary operator a condition may use, besides the logical ones (&&, ||, and, or). */
const BINARY_OPERATORS = [...ARITHMETIC_OPERATORS, ...COMPARISON_OPERATORS] as const;

/** Operators that throw `Division by zero` when the right operand is 0 (Divide in Operators.ts). */
const ZERO_DIVISOR_OPERATORS = ['/'] as const;

type DateFunction = typeof DATE_FUNCTIONS[number];
type BinaryOperator = typeof BINARY_OPERATORS[number];

/** A reference-shaped token of a condition, at `index` in the condition as written. */
type ConditionReference = {target: string; index: number};

type ConditionNode =
    | {kind: 'literal'; value: string | number | boolean | null}
    | {kind: 'reference'; reference: number}
    | {kind: 'dateCall'; name: DateFunction}
    | {kind: 'negate'; operand: ConditionNode}
    | {kind: 'logical'; operator: '&&' | '||'; left: ConditionNode; right: ConditionNode}
    | {kind: 'binary'; operator: BinaryOperator; left: ConditionNode; right: ConditionNode};

/** A condition outside the grammar. The message is the interpreter's parse error. */
class ConditionSyntaxError extends Error {
    constructor(message: string) {
        super(message);
        // Keeps instanceof working when compiled to ES5.
        Object.setPrototypeOf(this, new.target.prototype);
    }
}

// Reference targets are shaped `deviceId.parameterName` (e.g. "5451.Relay1"),
// where deviceId is typically numeric - so the first segment is any \w+, but
// the second segment must start with a letter/underscore. That second
// constraint is what tells a reference ("1.stringOpen") apart from a decimal
// number literal ("3.14"), whose second segment is purely digits.
const REFERENCE_SOURCE = '(\\w+)\\.([A-Za-z_]\\w*)';
const REFERENCE_PLACEHOLDER_PREFIX = '__pxRef';

const isNameCharacter = (character: string | undefined) => character !== undefined && /[\w.]/.test(character);

/**
 * Where each of `labels` stands in `raw` as a whole token (not next to a word
 * character or a dot), longest label first, the way the hosts replace labels
 * with ids. Labels may contain spaces ("LT22222.Relay 1").
 */
const labelSpans = (raw: string, labels: readonly string[]): ConditionReference[] => {
    const spans: ConditionReference[] = [];
    const overlaps = (start: number, end: number) =>
        spans.some(span => start < span.index + span.target.length && span.index < end);

    labels
        .filter((label, index) => typeof label === 'string' && label.length > 0 && labels.indexOf(label) === index)
        .sort((a, b) => b.length - a.length)
        .forEach(label => {
            for (let index = raw.indexOf(label); index !== -1; index = raw.indexOf(label, index + 1)) {
                const end = index + label.length;

                if (!isNameCharacter(raw[index - 1]) && !isNameCharacter(raw[end]) && !overlaps(index, end)) {
                    spans.push({target: label, index});
                }
            }
        });

    return spans.sort((a, b) => a.index - b.index);
};

/**
 * Every reference in `raw`, in order of appearance: each of `labels` that
 * stands in it as a whole token, then every `deviceId.parameterName`-shaped
 * token in the rest. The interpreter passes no labels, since programs reach
 * it named by id; the editors pass their variables' labels.
 */
function findReferences(raw: string, labels: readonly string[] = []): ConditionReference[] {
    const references: ConditionReference[] = [];
    const scan = (from: number, to: number) => {
        const regex = new RegExp(REFERENCE_SOURCE, 'g');
        const text = raw.slice(from, to);
        let match: RegExpExecArray | null;

        while ((match = regex.exec(text)) !== null) {
            references.push({target: match[0], index: from + match.index});
        }
    };
    let cursor = 0;

    labelSpans(raw, labels).forEach(span => {
        scan(cursor, span.index);
        references.push(span);
        cursor = span.index + span.target.length;
    });
    scan(cursor, raw.length);

    return references;
}

/** The targets of findReferences(raw, labels). */
function findReferenceTargets(raw: string, labels: readonly string[] = []): string[] {
    return findReferences(raw, labels).map(reference => reference.target);
}

/**
 * Parses `raw` into a tree of whitelisted nodes, or throws a
 * ConditionSyntaxError. Nothing is evaluated: jsep only parses, and anything
 * outside the whitelist above is rejected. References are replaced by
 * placeholders before jsep sees the condition (jsep cannot parse a member
 * expression whose object starts with a digit, nor a label with a space); a
 * character position in a jsep error is given in `raw`.
 */
function parseCondition(raw: string, labels: readonly string[] = []): {tree: ConditionNode; references: ConditionReference[]} {
    const references = findReferences(raw, labels);
    const placeholders = new Map<string, number>();
    // [index in the rewritten string, index in raw] at the start of each placeholder and after it.
    const offsets: [number, number][] = [];
    let rewritten = '';
    let cursor = 0;

    references.forEach((reference, index) => {
        const placeholder = `${REFERENCE_PLACEHOLDER_PREFIX}${index}`;

        rewritten += raw.slice(cursor, reference.index);
        offsets.push([rewritten.length, reference.index]);
        rewritten += placeholder;
        cursor = reference.index + reference.target.length;
        offsets.push([rewritten.length, cursor]);
        placeholders.set(placeholder, index);
    });

    rewritten += raw.slice(cursor);

    const positionInRaw = (position: number): number => {
        let mapped = position;

        for (let index = 0; index < offsets.length; index += 2) {
            const [start, rawStart] = offsets[index];
            const [end, rawEnd] = offsets[index + 1];

            if (position < start) {
                break;
            }

            mapped = position < end ? rawStart : rawEnd + (position - end);
        }

        return mapped;
    };

    let tree: jsep.Expression;

    try {
        tree = jsep(rewritten);
    } catch (e: any) {
        if (e instanceof RangeError) {
            // A stack overflow (a very deeply nested program), not a syntax error.
            throw e;
        }

        const detail = typeof e?.description === 'string' && typeof e?.index === 'number'
            ? `${e.description} at character ${positionInRaw(e.index)}`
            : e?.message;

        throw new ConditionSyntaxError(`Could not parse condition "${raw}": ${detail}`);
    }

    const nameOf = (name: string) => placeholders.has(name) ? references[placeholders.get(name)!].target : name;

    const build = (node: jsep.Expression): ConditionNode => {
        switch (node.type) {
            case 'Literal': {
                const value = (node as jsep.Literal).value;

                if (typeof value === 'object' && value !== null) {
                    throw new ConditionSyntaxError('Unsupported literal in condition');
                }

                return {kind: 'literal', value: value as string | number | boolean};
            }
            case 'Identifier': {
                const name = (node as jsep.Identifier).name;

                if (!placeholders.has(name)) {
                    throw new ConditionSyntaxError(
                        `Unrecognized identifier "${name}" - references must be shaped "device.parameter"`
                    );
                }

                return {kind: 'reference', reference: placeholders.get(name)!};
            }
            case 'CallExpression': {
                const call = node as jsep.CallExpression;

                if (call.callee.type !== 'Identifier') {
                    throw new ConditionSyntaxError('Unsupported function call in condition');
                }

                const name = nameOf((call.callee as jsep.Identifier).name);

                if (!(DATE_FUNCTIONS as readonly string[]).includes(name)) {
                    throw new ConditionSyntaxError(`Unsupported function "${name}" in condition`);
                }

                const [arg] = call.arguments;
                const isNowArgument = call.arguments.length === 1 && arg !== undefined && (
                    (arg.type === 'Identifier' && (arg as jsep.Identifier).name === 'now') ||
                    (arg.type === 'Literal' && (arg as jsep.Literal).value === 'now')
                );

                if (!isNowArgument) {
                    throw new ConditionSyntaxError(`"${name}(...)" only supports "now" as its argument`);
                }

                return {kind: 'dateCall', name: name as DateFunction};
            }
            case 'UnaryExpression': {
                const unary = node as jsep.UnaryExpression;

                if (unary.operator !== '-') {
                    throw new ConditionSyntaxError(`Unsupported unary operator "${unary.operator}"`);
                }

                return {kind: 'negate', operand: build(unary.argument)};
            }
            case 'BinaryExpression': {
                const binary = node as jsep.BinaryExpression;

                const logical = binary.operator in LOGICAL_ALIASES
                    ? LOGICAL_ALIASES[binary.operator as keyof typeof LOGICAL_ALIASES]
                    : binary.operator;

                if (logical === '&&' || logical === '||') {
                    return {kind: 'logical', operator: logical, left: build(binary.left), right: build(binary.right)};
                }

                if (!(BINARY_OPERATORS as readonly string[]).includes(binary.operator)) {
                    throw new ConditionSyntaxError(`Unsupported operator "${binary.operator}" in condition`);
                }

                return {
                    kind: 'binary',
                    operator: binary.operator as BinaryOperator,
                    left: build(binary.left),
                    right: build(binary.right)
                };
            }
            default:
                throw new ConditionSyntaxError(`Unsupported syntax in condition: "${node.type}"`);
        }
    };

    return {tree: build(tree), references};
}

export {
    ARITHMETIC_OPERATORS,
    BINARY_OPERATORS,
    COMPARISON_OPERATORS,
    ConditionSyntaxError,
    DATE_FUNCTIONS,
    ZERO_DIVISOR_OPERATORS,
    findReferences,
    findReferenceTargets,
    parseCondition
};
export type {BinaryOperator, ConditionNode, ConditionReference, DateFunction};
