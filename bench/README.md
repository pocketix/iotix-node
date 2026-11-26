# Interpreter benchmark

Measures how long the IoTiX interpreter takes to parse and run a program as
programs grow in statement count, nesting depth, number of programs and loop
iterations. It is not part of `npm test` or CI.

Only the interpreter is timed. The host (`FakeHost` in `lib.js`) is an
in-memory `IReferenceManager` and `ICommander` whose `load`, `sendCommands` and
`store` return at once, so no device, database or network I/O is included.
Programs are parsed and run through the public API, from the compiled package
(`dist/`, what `require('@pocketix/iotix-node')` loads): for every run, a new
`ProgramRunner`, `parseProgram()`, then `run()`, as a host does for each scheduled run.
Nothing in `src/` is changed.

## Running it

```sh
npm ci                           # also builds dist/
npm run bench                    # all workloads, about 2 min; writes bench/results/, prints the LaTeX table
npm run bench -- --quick         # 1/20 of the repetitions, one process, into bench/results-quick/ (smoke test)
npm run bench -- loops           # only the named workloads
npm run bench -- --processes=5   # each workload in 5 processes instead of 3
npm run bench -- --cpu=3         # pin to CPU 3; --cpu=none: no pinning
```

The output is the paper's table, `results/table.tex` (`tab:benchmark`), also
printed at the end of the run. Its caption names the CPU and Node.js version
of the machine it ran on. LaTeX comments above the table record the commit,
the pinned CPU and how idle the machine was. Everything else in `results/` is the data
behind the table.

## On a separate machine

For numbers to publish, run on a machine that does nothing else: no IDE,
browser, builds or other benchmarks. Other load shows in the p95–max columns
first. The run warns when the 1-minute load average is above 1 at the start,
or when other processes kept more than 0.5 CPUs busy on average while it ran
(from `/proc/stat`, leaving out the CPU the workloads are pinned to; the load
average cannot be used for this, as it counts the benchmark itself).

1. Here, pack the committed code, together with the iotix-shared-tests commit
   it uses. Nothing needs to be pushed:

   ```sh
   npm run bench:pack        # -> iotix-node-bench-<sha>.tar.gz (committed files only)
   ```

2. There, with Node.js 20.19 or newer and npm (the table states the version
   used), unpack and run it:

   ```sh
   tar xzf iotix-node-bench-<sha>.tar.gz && cd iotix-node-bench-<sha>
   npm ci
   npm run bench
   ```

3. Copy `bench/results/` back into this checkout and commit it. `table.tex` is
   the table for the paper.

A git checkout works as well (`git clone --recurse-submodules`, then check out
the commit). The tarball records its commits in `bench/COMMIT` and
`bench/SHARED_TESTS_COMMIT`, and `environment.json` takes them from there.

On Linux with `taskset`, every workload process is pinned to one CPU, so the
scheduler cannot move it between cores. By default this is the last
performance core the run may use, or the last CPU if the processor does not
have separate performance and efficiency cores. Other systems run unpinned,
and `environment.json` records which happened.

Each workload runs in 3 separate Node processes, one after another
(`node --expose-gc bench/workloads.js <workload>`), so one workload's JIT and
heap state does not carry over into the next. Percentiles pool the timed runs
of the 3 processes: a process that ran slower as a whole (other load on the
machine, a different JIT outcome) then shows in the percentiles instead of
deciding the result alone. The median of each process is reported too
(`p50_per_process_ms` in `summary.csv`, "p50 per process" in `tables.md`).

## Workloads

| Workload | Program | Sizes | Timed runs (warm-up), per process |
| --- | --- | --- | --- |
| `realistic` | `retention.json` and `irrigation.json` from iotix-shared-tests `fixtures/evaluation/`, each fixture case's inputs in turn; results checked against the fixture's expected commands and writes during warm-up | – | 5,000 (500) per fixture and variant |
| `statements` | flat: N top-level statements, alternately an If (`21.lvl_measurement_percentage_full > k`, about half true) holding one command, and a bare command (so 1.5 N statement nodes) | N = 10, 100, 1,000, 10,000 | 5,000 (500), 3,000 (300), 1,000 (100), 100 (10) |
| `depth` | side-by-side chains of If nested d deep (all conditions true) ending in one command; chains = round(1000 / (d + 1)), so about 1,000 statements | d = 1, 5, 10, 20, 50 | 1,000 (100) |
| `depth-limit` | one chain, doubled and then bisected until parse + run fails; in a fresh process (cold) and after 1,000 warm-up runs (warm) | – | – |
| `programs` | 1, 10, 100, 1,000 copies of `irrigation.json` (separate objects) parsed and run one after another in one loop, as the ACADA job ran the programs it loaded; program i gets fixture case i mod 6 | 1, 10, 100, 1,000 | 3,000 (300), 500 (50), 100 (10), 50 (5) batches |
| `loops` | a While that sends one valve pulse per iteration and increments a 14-bit binary counter (Fork / If / Else / Write), until the counter equals N | N = 10, 100, 1,000, 10,000; and 10,001, which must be rejected | 3,000 (300), 1,000 (100), 300 (30), 60 (6); 60 (6) |

The language has no arithmetic assignment (Write stores a literal), so a loop
that runs exactly N times needs the binary counter; each iteration evaluates
the loop condition (bit comparisons joined by `||`), one command and, on
average, two levels of the increment.

`realistic` and `statements` run each case twice, interleaved run by run with
the order alternating: without a language and with the fixtures' language
(iotix-shared-tests `fixtures/evaluation/language.json`), so `run()` validates
the program before loading. That gives the validation overhead. The other
workloads run without a language, as the ACADA deployment did.

All synthetic programs use the devices of that language (21 Water Level, 22
LT22222, 23 Garden Valve), plus device 90 (the counter's bits) for `loops`;
`loops` checks once, untimed, that its programs are valid against the language
extended with device 90. Generators: `generate.js`.

## What is measured

Times come from `process.hrtime.bigint()`; percentiles are nearest-rank over
the timed runs (warm-up discarded). Per run:

| Column | From | To |
| --- | --- | --- |
| `parse` | before `new ProgramRunner()` | `parseProgram()` returned (builds the program tree, parses conditions, copies the raw program for validation) |
| `validate` | `run()` called | the host's `load()` entered: validation against the language, if any, and collecting the references to load |
| `evaluate` | the host's `load()` returned | the host's `sendCommands()` entered: resolving the loaded values and evaluating the program |
| `other` | the rest of `run()` | the host calls, collecting writes, promise ticks |
| `run` | `run()` called | `run()` returned |
| `total` | `parse` + `run` | |

The public API has no hook between validation, loading and evaluation, so the
`run()` phases are split by the times at which the fake host's callbacks are
entered, not by timers inside the interpreter.

Heap (after the timed runs, untimed): before each of 10 runs (3 batches for
`programs`) a full GC sets the baseline; `heapUsed` is sampled in
`sendCommands()` and after the run. Reported, the worst over runs and
processes: the peak above the baseline (includes garbage not yet collected),
and what a full GC frees once the `ProgramRunner` and its results are released
(the parsed program, the raw copy kept for validation, commands and writes).

## Output

| File | Content |
| --- | --- |
| `results/environment.json` | CPU, cores, RAM, OS, kernel, Node, V8, npm, commit SHA, CPU affinity, load average, CPUs kept busy by other processes, date |
| `results/runs.csv.gz` | one row per timed run (per batch for `programs`), all phases in ms; gzipped (12.8 MB as plain text), e.g. `zcat runs.csv.gz` or `pandas.read_csv('runs.csv.gz')` |
| `results/summary.csv` | one row per workload, case, variant and metric: n, p50, p95, p99, max, mean (ms), heap (MB) |
| `results/limits.csv` | the nesting-depth limit |
| `results/tables.md` | `summary.csv` as Markdown tables, generated |
| `results/table.tex` | the paper's table, generated |
| `results/run.log` | the run's console output (committed runs only) |
