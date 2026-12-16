import {
    Add,
    Day,
    Divide,
    Equal,
    GreaterOrEqualThan,
    GreaterThan,
    Hours,
    LessOrEqualThan,
    LessThan,
    Minutes,
    Month,
    Multiply,
    NotEqual,
    Operator,
    Reference,
    Subtract,
    Year
} from './Operators';
import {BinaryOperator, ConditionNode, ConditionSyntaxError, DateFunction, findReferenceTargets, parseCondition} from './ConditionGrammar';
import type {ReferenceRegistry} from './ReferenceRegistry';

type ParsedNode =
    | { kind: 'literal'; value: string | number | boolean | null }
    | { kind: 'reference'; ref: Reference }
    | { kind: 'dateCall'; op: Operator }
    | { kind: 'negate'; operand: ParsedNode }
    | { kind: 'logical'; operator: '&&' | '||'; left: ParsedNode; right: ParsedNode }
    | { kind: 'binary'; op: Operator; left: ParsedNode; right: ParsedNode };

class BasicConditionParseError extends ConditionSyntaxError {}

// The operators and functions of the grammar (ConditionGrammar.ts, which
// holds the whitelist) as evaluable Operators. Typed by the grammar's lists,
// so an operator added there must be added here too.
const DATE_FUNCTIONS: { [name in DateFunction]: () => Operator } = {
    hours: () => new Hours(),
    minutes: () => new Minutes(),
    day: () => new Day(),
    month: () => new Month(),
    year: () => new Year()
};

const BINARY_OPERATORS: { [op in BinaryOperator]: () => Operator } = {
    '+': () => new Add(),
    '-': () => new Subtract(),
    '*': () => new Multiply(),
    '/': () => new Divide(),
    '<': () => new LessThan(),
    '<=': () => new LessOrEqualThan(),
    '>': () => new GreaterThan(),
    '>=': () => new GreaterOrEqualThan(),
    '==': () => new Equal(),
    '===': () => new Equal(),
    '!=': () => new NotEqual(),
    '!==': () => new NotEqual()
};

/**
 * Parses a "basic condition" string into a ParsedNode tree without ever
 * evaluating arbitrary code. ConditionGrammar.parseCondition() parses it
 * with jsep and rejects anything outside its whitelist (which mirrors the
 * whitelist the structured condition form enforces via OperatorFactory);
 * this class then turns the tree into Operators, with one Reference per
 * reference token, in order of appearance.
 */
class BasicConditionParser {
    public parse(raw: string, registry: ReferenceRegistry): { ast: ParsedNode; references: Reference[] } {
        let parsed: ReturnType<typeof parseCondition>;

        try {
            parsed = parseCondition(raw);
        } catch (e) {
            if (e instanceof ConditionSyntaxError) {
                throw new BasicConditionParseError(e.message);
            }

            throw e;
        }

        const references = parsed.references.map(({target}) => {
            const ref = new Reference(registry);
            ref.initializeOperands([target]);

            return ref;
        });

        return {ast: this.build(parsed.tree, references), references};
    }

    private build(node: ConditionNode, references: Reference[]): ParsedNode {
        switch (node.kind) {
            case 'literal':
                return {kind: 'literal', value: node.value};
            case 'reference':
                return {kind: 'reference', ref: references[node.reference]};
            case 'dateCall':
                return {kind: 'dateCall', op: DATE_FUNCTIONS[node.name]()};
            case 'negate':
                return {kind: 'negate', operand: this.build(node.operand, references)};
            case 'logical':
                return {
                    kind: 'logical',
                    operator: node.operator,
                    left: this.build(node.left, references),
                    right: this.build(node.right, references)
                };
            case 'binary':
                return {
                    kind: 'binary',
                    op: BINARY_OPERATORS[node.operator](),
                    left: this.build(node.left, references),
                    right: this.build(node.right, references)
                };
        }
    }
}

function evaluateBasicCondition(node: ParsedNode): any {
    switch (node.kind) {
        case 'literal':
            return node.value;
        case 'reference':
            return node.ref.value;
        case 'dateCall':
            return node.op.evaluate(['now']);
        case 'negate':
            return -evaluateBasicCondition(node.operand);
        case 'logical': {
            const left = evaluateBasicCondition(node.left);

            if (node.operator === '&&') {
                return left ? evaluateBasicCondition(node.right) : left;
            }

            return left ? left : evaluateBasicCondition(node.right);
        }
        case 'binary':
            return node.op.evaluate([evaluateBasicCondition(node.left), evaluateBasicCondition(node.right)]);
    }
}

export {BasicConditionParser, BasicConditionParseError, ParsedNode, evaluateBasicCondition, findReferenceTargets};
