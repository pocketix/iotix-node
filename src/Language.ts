/*
 * Copied verbatim, with ProgramValidator.ts and ConditionGrammar.ts, into
 * iotix-react and iotixng. Keep the copies in sync with iotix-node's. Has no
 * imports.
 */

/**
 * The language a host validates programs against: the editors' meta-language
 * (Listings 1 and 2 of the paper) in the form the host passes it to an editor,
 * with every device's commands and parameters merged in, but named by id, the
 * way programs reach the interpreter:
 *
 * - `statements` holds the control statements (`fork`, `if`, `else`, `while`,
 *   `write`, ...) with their nesting rules, and one `cmd` statement per device
 *   command, keyed by its full command name `deviceId.commandId.commandValue`.
 *   `extensions.params` gives the command's arguments.
 * - `variables` holds one entry per device parameter, with `id`
 *   `deviceId.parameterName`.
 *
 * These types copy iotix-react's `meta-language.model.ts` and iotixng's
 * `iotix-vp-language.model.ts` and are looser than both. A host can therefore
 * pass the object it gives an editor, after replacing names with ids, as is.
 * Two optional additions are not in the editors' types, and the editors
 * ignore them: `Variable.type` (the parameter's type, which lets a Write's
 * value be type-checked) and an optional `err`.
 * Type names are matched without regard to case. A function is read by its
 * name, so iotixng's `Number`, `String` and `Boolean` constructors work too.
 */

type LanguageParameterType = 'number' | 'string' | 'boolean' | string | Function;

type LanguagePosition = number | 'first' | 'middle' | 'last';

type LanguageParams =
    | {type: 'structure'; defs: {name: string; type: LanguageParameterType}[]}
    | {type: 'array'; defs: LanguageParameterType};

type LanguageStatement = {
    component: 'cmd' | 'compound';
    name?: string;
    label?: string;
    icon?: string;
    color?: string;
    backgroundColor?: string;
    parents?: string[];
    avoidParents?: string[];
    positions?: LanguagePosition[];
    avoidPositions?: LanguagePosition[];
    levels?: number[];
    avoidLevels?: number[];
    extensions?: {
        params?: LanguageParams;
        enableCondition?: boolean;
    };
};

type LanguageVariable = {
    id?: string;
    label: string;
    type?: LanguageParameterType;
};

type Language = {
    variables: LanguageVariable[];
    statements: {[name: string]: LanguageStatement};
    err?: {icon: string; color: string; backgroundColor: string};
};

export type {Language, LanguageStatement, LanguageVariable, LanguageParams, LanguageParameterType, LanguagePosition};
