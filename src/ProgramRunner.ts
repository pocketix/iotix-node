import {Program} from './Program';
import {IRepresentable} from './IRepresentable';
import {Command} from './Command';
import {ICommander} from './ICommander';
import {IReferenceManager} from './IReferenceManager';
import {ReferencedValue} from './ReferencedValue';
import {ProgramRunnerError} from './ProgramRunnerError';
import {Language} from './Language';
import {ProgramValidationError, validateProgram} from './ProgramValidator';

class ProgramRunner implements IRepresentable {
    get referenceManager(): IReferenceManager {
        if (!this._referenceManager) {
            throw new Error("No reference manager")
        }

        return this._referenceManager;
    }

    set referenceManager(value: IReferenceManager) {
        this._referenceManager = value;
    }
    get commander(): ICommander {
        if (!this._commander) {
            throw new Error("No commander")
        }

        return this._commander;
    }

    set commander(value: ICommander) {
        this._commander = value;
    }
    get language(): Language | undefined {
        return this._language;
    }

    set language(value: Language | undefined) {
        this._language = value;
    }
    private program: Program = {} as Program;
    private rawProgram: unknown;
    private _commander: ICommander | undefined;
    private _referenceManager: IReferenceManager | undefined;
    private _language: Language | undefined;

    constructor() {
    }

    async run(dry: boolean = false): Promise<{ toUpdate: ReferencedValue[]; commands: Command[] }> {
        if (!this._referenceManager || !this._commander) {
            throw new Error("No reference manager or commander")
        }

        this.validate();

        let references: ReferencedValue[];

        try {
            references = await this._referenceManager
                .load(this.program.getReferencesToLoad().map(item => ReferencedValue.fromReference(item)));

            this.program.setReferencesTargets(references);
        } catch (e) {
            throw new ProgramRunnerError('load', e);
        }

        let commands: Command[];

        try {
            commands = this.program.evaluate();
        } catch (e) {
            throw new ProgramRunnerError('evaluate', e);
        }

        try {
            await this._commander.sendCommands(dry, commands);
        } catch (e) {
            throw new ProgramRunnerError('sendCommands', e);
        }

        let toUpdate: ReferencedValue[];

        try {
            toUpdate = this.program.getReferencesToUpdate();
            await this._referenceManager.store(toUpdate, dry);
        } catch (e) {
            throw new ProgramRunnerError('store', e);
        }

        return {commands, toUpdate};
    }

    represent(): any {
        return this.program.represent();
    }

    public setReferenceManager(referenceManager: IReferenceManager): this {
        this.referenceManager = referenceManager;
        return this;
    }

    /**
     * The language run() validates the program against: the meta-language with
     * the devices' current commands and parameters (see Language.ts). Pass the
     * current one before each run, so a program saved before a device changed
     * is checked against the device as it is now. Without a language, run()
     * skips validation, as before this option existed.
     */
    public setLanguage(language: Language | undefined): this {
        this.language = language;
        return this;
    }

    public setCommander(commander: ICommander): this {
        this.commander = commander;
        return this;
    }

    public parseProgram(rawProgram: object): this {
        try {
            this.program = new Program(rawProgram);
            // Validated as given, not as Program represents it, which
            // normalizes some names. Copied so later changes the caller makes
            // to its object cannot make the two differ.
            this.rawProgram = JSON.parse(JSON.stringify(rawProgram));
        } catch (e) {
            throw new ProgramRunnerError('parse', e);
        }

        return this;
    }

    // Runs between parse and load, so an invalid program loads, sends and
    // stores nothing. Skipped without a language or a parsed program.
    private validate(): void {
        if (!this._language || this.rawProgram === undefined) {
            return;
        }

        let violations;

        try {
            violations = validateProgram(this.rawProgram, this._language);
        } catch (e) {
            throw new ProgramRunnerError('validate', e);
        }

        if (violations.length > 0) {
            throw new ProgramRunnerError('validate', new ProgramValidationError(violations));
        }
    }
}

export {ProgramRunner};
