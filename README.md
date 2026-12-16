# **IoTiX Node**
A backend module for interpreting and executing IoTiX V1 automation scripts — designed for smart devices and IoT integrations.

## **Overview**
**IoTiX Node** is an interpret for the IoTiX v1 ecosystem. It allows programs written in the IoTiX V1 visual programming language to be evaluated, interpreted, and transformed into actionable commands for downstream smart devices.

The interpreter works only with a digital twin of the devices: it reads parameter values, evaluates the program, and hands the resulting commands and parameter changes to the system above it, which is what actually talks to the devices. IoTiX therefore needs no knowledge of devices, protocols or gateways, which also makes it suitable for simulation, testing and safe validation.

## **Features**
✅ Evaluates IoTiX V1 programs into commands and device state updates  
✅ Knows only the digital twin; the embedding system sends commands to devices — supports dry-run simulations  
✅ Plug-in architecture via interfaces: define your own commander and reference system  
✅ Easily extendable for custom gateways, validation logic, or IoT orchestration

## **Usage**

To get started, implement your own classes for the following:
- `ICommander`: Receives the commands produced by a run and passes them to the system that sends them to the devices
- `IReferenceManager`: Loads parameter values from the digital twin and stores the ones the program changed
- `ReferencedValue`: Extend this abstract class to define reference behavior

Then run the program using:
```ts
const runner = new ProgramRunner()  
.setCommander(commander)  
.setReferenceManager(referenceManager)  
.parseProgram(program);

const {commands, toUpdate} = await runner.run();
```
- `commands` contains the actions to be sent to the devices
- `toUpdate` contains the device states or parameters that changed as a result of the evaluation

The runner **does not** communicate with devices. `run(dry)` passes the commands to your `ICommander.sendCommands` and the changed parameters to your `IReferenceManager.store`, each together with the `dry` flag; delivering commands to the devices and persisting state is the job of the system above IoTiX. Your implementations therefore keep full control over validation, batching and whether a command is executed at all — ignoring commands and not persisting the changed parameters when `dry` is `true` gives a safe simulation.

### Validating programs against the devices

Give the runner the language before each run, and `run()` checks the program against it after parsing and before loading anything:

```ts
runner.setLanguage(language);   // the editors' meta-language, named by id, with the devices' current commands and parameters
await runner.run();             // ProgramRunnerError with phase "validate" if the program does not conform
```

`language` has the editors' meta-language format (`Language` in `src/Language.ts`). Its `statements` hold the control statements with their nesting rules (`parents`, `avoidParents`, `levels`, `avoidLevels`, `positions`, `avoidPositions`, `enableCondition`). They also hold one `cmd` statement per device command, keyed `deviceId.commandId.commandValue`, whose `extensions.params` gives the parameter count and types. `variables` lists the device parameters (`deviceId.parameter`, optionally with a `type`). Validation rejects unknown statements, devices, commands and parameters, a wrong number of command parameters, parameters of the wrong basic type (number, string, boolean), nesting the meta-language forbids, a command with children, and a condition that is missing or not allowed. It reports every violation in one `ProgramValidationError`, each with its rule and its path in the program (e.g. `block[0].block[1]`). `validateProgram(program, language)` runs the same check on its own, e.g. when a program is saved. Without a language, `run()` does not validate, as before. Pass the language built from the devices as they are now on every run, so a program saved before a device changed is checked against the changed device. Authorization stays with your `ICommander`.

The validator also covers what the parser rejects, each with a path the editors can show on its block: a condition outside the grammar (`expression`, with the parser's message), a literal 0 divisor and arithmetic on a string or boolean parameter (`expression`), more than one Else in a Fork or Switch (`else-count`) and empty blocks (`empty-block`). Violations every new block has until it is filled in (a missing condition, an empty block, too few command parameters) carry `incomplete: true`; the runner rejects them like any other. References are resolved by a variable's `id`, else by its `label`, so the editors can validate the readable programs they hold. `checkCondition(condition, language)` checks one condition string, e.g. in an expression dialog, and returns its problems (`[]` if none).

`src/ProgramValidator.ts`, `src/ConditionGrammar.ts` and `src/Language.ts` are copied verbatim into iotix-react and iotixng; they depend only on each other and `jsep`. Change them here and copy them over, so the editors and the interpreter keep one grammar and one set of rules.

✅ Use it for:
- Safe program simulations (dry-runs)
- Validation of automations
- Command previewing or auditing

## **Tests**
Requires Node.js 20.19 or newer (CI runs Node.js 20, 22 and 24).

Unit tests are located in the `/tests` directory. `tests/SharedEvaluationFixtures.test.ts` also runs the evaluation fixtures of [iotix-shared-tests](https://github.com/pocketix/iotix-shared-tests), a git submodule: programs saved by the editors, with input values and the commands, parameter writes or errors expected from the interpreter, including invalid programs.

```bash
git clone --recurse-submodules https://github.com/pocketix/iotix-node.git   # or: git submodule update --init
npm ci
npm test            # the whole suite
npm run coverage    # the same with a c8 coverage report
```

`npm run bench` runs the interpreter benchmark (not part of the tests or CI); see [bench/README.md](bench/README.md) and the results in [bench/results/](bench/results/) (the paper's table: `table.tex`).

### Hysteresis example

`retention-hysteresis.json` in iotix-shared-tests is the retention program with a 40/60 band instead of one 50 % threshold: the Else becomes `Else if level < 40`, so between 40 and 60 nothing is sent and the relay keeps its state. Hysteresis is written in the program, with the relay's state parameter as its memory. A minimum switching interval, deduplication of repeated commands and rejection of stale or implausible readings belong to the host, because IoTiX sends every command a run produces.

`tests/RetentionHysteresis.test.ts` runs both programs 200 times against a simulated tank and relay, with seeded noise of ±5 % and the relay state reported k runs late. At 50 % ± 5 the single threshold switches the relay 106 times and the band never does. With the state reported 3 runs late, both programs repeat a command until the new state shows up. A host that drops commands for the state it last commanded removes these duplicates, and a 10-run minimum switching interval cuts the 106 switches to 19. `IOTIX_HYSTERESIS_TRACE=1 npx mocha tests/RetentionHysteresis.test.ts` prints the runs.

## **Related Projects**
- 🔗 [vpl-for-things](https://github.com/pocketix/vpl-for-things) — WIP version of new editor built in Lit compatible with IoTiX v2 language
- 🔗 [iotix-react](https://github.com/pocketix/iotix-react) — React-based scripting editor for the same ecosystem
- 🔗 [iotixng](https://github.com/pocketix/iotixng) — Angular-based scripting editor for the same ecosystem
- 🔗 [Pocketix Node Core](https://github.com/pocketix/pocketix-node-core) — A simple environment for basic IoT management (unrelated project, not part of this rename)

## **Contributing**
We welcome contributions! To get involved:

1) Fork the repo and create a new branch for your feature/fix
2) Follow our code style (checked via TSLint in `tslint.json`)
3) Test your changes to ensure everything works smoothly
4) Submit a pull request with a clear summary of your work

## **License**
This project is licensed under the MIT License.  
See the [LICENSE](LICENSE) file for more information.
