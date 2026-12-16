'use strict';

// Program generators for the benchmark. Every program is in the form the
// editors save it after the host has replaced names with ids (the form of the
// shared evaluation fixtures), and uses the devices of the fixtures' language
// (iotix-shared-tests fixtures/evaluation/language.json):
//   21.lvl_measurement_percentage_full (number), 22.relay1 (string),
//   23.rain_mm (number), 23.cycles (number),
//   commands 22.1.setRelay1 [state], 23.1.setValve [state], 23.2.setDuration [seconds].
// The loop workload adds one device (90, a counter) to a copy of that language.

const fs = require('fs');
const path = require('path');

const FIXTURES = path.join(__dirname, '..', 'iotix-shared-tests', 'fixtures', 'evaluation');

const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));

const loadFixture = name => readJson(path.join(FIXTURES, name));
const loadLanguage = () => readJson(path.join(FIXTURES, 'language.json'));

// Input values for the synthetic programs; with these, every condition in
// CONDITIONS_TRUE holds.
const SYNTHETIC_VALUES = {
    '21.lvl_measurement_percentage_full': 50,
    '22.relay1': 'open',
    '23.rain_mm': 0,
    '23.cycles': 0
};

const CONDITIONS_TRUE = [
    '21.lvl_measurement_percentage_full > 10',
    "22.relay1 === 'open'",
    '23.rain_mm < 5',
    '23.cycles <= 2'
];

const COMMANDS = [
    {name: '22.1.setRelay1', params: ['close']},
    {name: '23.1.setValve', params: ['open']},
    {name: '23.2.setDuration', params: ['30']}
];

const command = i => {
    const c = COMMANDS[i % COMMANDS.length];

    return {name: c.name, params: c.params.slice()};
};

/**
 * Workload 2: a flat program with `statements` top-level statements (depth 1).
 * Even positions hold an If with a simple comparison on the water level and
 * one command in its block; odd positions hold a bare command. About half the
 * Ifs are true for SYNTHETIC_VALUES (threshold i*7 mod 100 against 50).
 * Returns the program, the number of statement nodes (top-level statements
 * plus the commands inside the Ifs), and the number of commands a run emits.
 */
function flatProgram(statements) {
    const block = [];
    let expectedCommands = 0;
    let nodes = 0;

    for (let i = 0; i < statements; i++) {
        if (i % 2 === 0) {
            const threshold = (i * 7) % 100;

            block.push({
                name: 'if',
                condition: `21.lvl_measurement_percentage_full > ${threshold}`,
                block: [command(i)]
            });
            nodes += 2;
            expectedCommands += SYNTHETIC_VALUES['21.lvl_measurement_percentage_full'] > threshold ? 1 : 0;
        } else {
            block.push(command(i));
            nodes += 1;
            expectedCommands += 1;
        }
    }

    return {program: {block}, nodes, expectedCommands};
}

/**
 * Workload 3: `chains` copies, side by side at the top level, of an If nested
 * `depth` levels deep (If inside If) whose innermost block is one command.
 * Every condition is true, so a run evaluates every level and emits one
 * command per chain. Built from the inside out, without recursion.
 */
function nestedProgram(depth, chains) {
    const block = [];

    for (let c = 0; c < chains; c++) {
        let inner = [command(c)];

        for (let level = depth - 1; level >= 0; level--) {
            inner = [{name: 'if', condition: CONDITIONS_TRUE[(c + level) % CONDITIONS_TRUE.length], block: inner}];
        }

        block.push(inner[0]);
    }

    return {program: {block}, nodes: chains * (depth + 1), expectedCommands: chains};
}

/** Chains for depth `depth` so the program has about `targetNodes` statements. */
const chainsFor = (depth, targetNodes) => Math.max(1, Math.round(targetNodes / (depth + 1)));

// Workload 5. The language has no arithmetic assignment (Write stores a
// literal), so a loop that runs exactly N times needs its counter spelled out:
// a binary counter over string parameters 90.b0 .. 90.b{k-1} ('0' / '1'),
// incremented by nested Fork / If / Else / Write statements (ripple carry).
const COUNTER_DEVICE = 90;
const COUNTER_BITS = 14; // 2^14 = 16384 > 10,001

const bit = i => `${COUNTER_DEVICE}.b${i}`;

function incrementFrom(i) {
    const setOne = {name: 'write', params: [bit(i), '1']};
    const setZero = {name: 'write', params: [bit(i), '0']};

    if (i === COUNTER_BITS - 1) {
        return {
            name: 'fork', condition: '', block: [
                {name: 'if', condition: `${bit(i)} === '0'`, block: [setOne]},
                {name: 'else', condition: '', block: [setZero]}
            ]
        };
    }

    return {
        name: 'fork', condition: '', block: [
            {name: 'if', condition: `${bit(i)} === '0'`, block: [setOne]},
            {name: 'else', condition: '', block: [setZero, incrementFrom(i + 1)]}
        ]
    };
}

const countStatements = block => block.reduce(
    (sum, statement) => sum + 1 + (Array.isArray(statement.block) ? countStatements(statement.block) : 0), 0);

/**
 * A While that runs `iterations` times: while the counter is not equal to
 * `iterations`, send one valve pulse and increment the counter. The condition
 * compares bit by bit with `!==` joined by `||`, so it stops at the first bit
 * that differs. Each iteration evaluates the condition, one command and, on
 * average, about two levels of the increment.
 */
function loopProgram(iterations) {
    const condition = Array.from({length: COUNTER_BITS}, (_, i) =>
        `${bit(i)} !== '${(iterations >> i) & 1}'`).join(' || ');
    const program = {
        block: [{
            name: 'while',
            condition,
            block: [{name: '23.1.setValve', params: ['pulse']}, incrementFrom(0)]
        }]
    };

    return {program, nodes: countStatements(program.block), expectedCommands: iterations};
}

const loopValues = () => {
    const values = {};

    for (let i = 0; i < COUNTER_BITS; i++) {
        values[bit(i)] = '0';
    }

    return values;
};

/** The fixtures' language plus the counter device's parameters. */
function loopLanguage() {
    const language = loadLanguage();

    for (let i = 0; i < COUNTER_BITS; i++) {
        language.variables.push({id: bit(i), label: `Counter.b${i}`, type: 'string'});
    }

    return language;
}

module.exports = {
    FIXTURES,
    SYNTHETIC_VALUES,
    loadFixture,
    loadLanguage,
    flatProgram,
    nestedProgram,
    chainsFor,
    loopProgram,
    loopValues,
    loopLanguage,
    COUNTER_BITS
};
