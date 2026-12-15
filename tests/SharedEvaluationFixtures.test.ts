import {describe, it} from 'mocha';
import {deepStrictEqual, fail, ok, strictEqual} from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import {ProgramRunner} from '../src/ProgramRunner';
import {ProgramRunnerError} from '../src/ProgramRunnerError';
import {IReferenceManager} from '../src/IReferenceManager';
import {ICommander} from '../src/ICommander';
import {ReferencedValue, ReferencedValueItemsAsObject} from '../src/ReferencedValue';
import {Command} from '../src/Command';
import {ValueType} from '../src/ValueType';
import {Language} from '../src/Language';

// Runs the evaluation fixtures shared with both editors (the iotix-shared-tests
// submodule, fixtures/evaluation): each fixture is a program in the form the
// editors save it, after the host has replaced names with ids, plus cases of
// input parameter values and the expected commands and parameter writes, or the
// expected error. The editors' suites check that they load and save the same
// programs unchanged, so editor output -> interpreter output is pinned by one file.
// A fixture or case that names a language file is validated against it before
// it runs, the way a host passes ProgramRunner its current language.

type FixtureCase = {
    name: string;
    language?: string;
    values: {[referenceTarget: string]: number | string};
    commands?: {name: string; params: any[]}[];
    writes?: {[referenceTarget: string]: any};
    error?: {phase: string; message: string};
};

type Fixture = {
    description: string;
    language?: string;
    program: {block: any[]};
    cases: FixtureCase[];
};

const fixturesDirectory = path.join(__dirname, '..', 'iotix-shared-tests', 'fixtures', 'evaluation');

function fixtureFiles(directory: string): string[] {
    const files: string[] = [];

    for (const name of fs.readdirSync(directory)) {
        const file = path.join(directory, name);

        if (fs.statSync(file).isDirectory()) {
            files.push(...fixtureFiles(file));
        } else if (name.endsWith('.json') && !name.startsWith('language')) {
            files.push(file);
        }
    }

    return files.sort();
}

class FixtureValue extends ReferencedValue {
}

// A minimal host: parameter values come from the fixture case, commands and
// writes are recorded instead of being sent anywhere.
class FixtureHost implements IReferenceManager, ICommander {
    loaded: ReferencedValueItemsAsObject[] = [];
    sent: Command[] = [];
    stored: ReferencedValue[] = [];
    calls: string[] = [];
    private readonly values: FixtureCase['values'];

    constructor(values: FixtureCase['values']) {
        this.values = values;
    }

    async load(references: ReferencedValueItemsAsObject[]): Promise<ReferencedValue[]> {
        this.calls.push('load');
        this.loaded = references;

        // Unknown references are left out, so the interpreter reports them all.
        return references
            .filter(({deviceId, parameterName}) => `${deviceId}.${parameterName}` in this.values)
            .map(({deviceId, parameterName}) => {
                const raw = this.values[`${deviceId}.${parameterName}`];

                return Object.assign(new FixtureValue(), {
                    deviceId,
                    parameterName,
                    type: typeof raw === 'number' ? ValueType.Number : ValueType.String,
                    value: raw
                });
            });
    }

    async sendCommands(_dry: boolean, commands: Command[]): Promise<void> {
        this.calls.push('sendCommands');
        this.sent = commands;
    }

    async store(references: ReferencedValue[]): Promise<void> {
        this.calls.push('store');
        this.stored = references;
    }
}

const asWrites = (references: ReferencedValue[]) => {
    const writes: {[referenceTarget: string]: any} = {};

    references.forEach(reference => writes[reference.referenceTarget] = reference.value);

    return writes;
};

const languages: {[file: string]: Language} = {};

const languageNamed = (file: string | undefined): Language | undefined => {
    if (file === undefined) {
        return undefined;
    }

    return languages[file] ??= JSON.parse(fs.readFileSync(path.join(fixturesDirectory, file), 'utf8'));
};

if (!fs.existsSync(fixturesDirectory)) {
    throw new Error(`Shared fixtures not found at ${fixturesDirectory}. Run \`git submodule update --init\`.`);
}

describe('Shared evaluation fixtures (iotix-shared-tests)', () => {
    const files = fixtureFiles(fixturesDirectory);

    it('finds the fixtures', () => ok(files.length > 0, 'no fixtures found'));

    // The editors' specs cannot list a directory and take the fixtures from
    // index.js, so a fixture missing there would go unchecked by them.
    it('lists every fixture in index.js for the editors', () => {
        const index = fs.readFileSync(path.join(fixturesDirectory, 'index.js'), 'utf8');
        const missing = files
            .map(file => path.relative(fixturesDirectory, file).split(path.sep).join('/'))
            .filter(file => index.indexOf(`"./${file}"`) === -1 || index.indexOf(`"${file}":`) === -1);

        deepStrictEqual(missing, []);
    });

    for (const file of files) {
        const fixture: Fixture = JSON.parse(fs.readFileSync(file, 'utf8'));

        describe(path.relative(fixturesDirectory, file), () => {
            for (const fixtureCase of fixture.cases) {
                it(fixtureCase.name, async () => {
                    const host = new FixtureHost(fixtureCase.values);
                    const runner = new ProgramRunner()
                        .setReferenceManager(host)
                        .setCommander(host)
                        .setLanguage(languageNamed(fixtureCase.language ?? fixture.language));
                    const run = async () => {
                        runner.parseProgram(fixture.program);

                        return runner.run(false);
                    };

                    if (fixtureCase.error) {
                        const expected = fixtureCase.error;

                        try {
                            await run();
                        } catch (error: any) {
                            ok(error instanceof ProgramRunnerError, `expected ProgramRunnerError, got ${error}`);
                            strictEqual(error.phase, expected.phase);
                            ok(error.message.indexOf(expected.message) !== -1,
                                `"${error.message}" does not contain "${expected.message}"`);

                            if (expected.phase === 'parse' || expected.phase === 'validate') {
                                // Rejected before load: nothing read, sent or stored.
                                deepStrictEqual(host.calls, []);
                            }

                            return;
                        }

                        fail(`expected a ProgramRunnerError during "${expected.phase}"`);
                    }

                    const {commands, toUpdate} = await run();

                    deepStrictEqual(commands.map(command => command.represent()), fixtureCase.commands);
                    deepStrictEqual(host.sent, commands);
                    deepStrictEqual(asWrites(toUpdate), fixtureCase.writes);
                    deepStrictEqual(asWrites(host.stored), fixtureCase.writes);
                });
            }
        });
    }
});
