'use strict';

// Runs the interpreter benchmark: each workload in its own child process
// (node --expose-gc bench/workloads.js <workload>), then writes
//   results/environment.json  machine, OS, Node, npm, commit, date, load
//   results/runs.csv.gz       one row per timed run (per batch for "programs"), gzipped
//   results/summary.csv       one row per case, variant and metric, with percentiles
//   results/limits.csv        the deepest nesting parse + run accepted
//   results/tables.md         the summary as Markdown tables
//
//   npm run bench                       all workloads, into bench/results
//   npm run bench -- --quick            few repetitions, into bench/results-quick
//   npm run bench -- statements loops   only these workloads
//   npm run bench -- --processes=5      run each workload in 5 processes (default 3, 1 with --quick)
//
// Percentiles pool the timed runs of all processes, so a process that ran
// slower as a whole (other load, a different JIT outcome) shows in them
// instead of deciding the result alone; the per-process medians are reported too.

const {spawnSync, execSync} = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const {stats} = require('./lib');

const WORKLOADS = ['realistic', 'statements', 'depth', 'depth-limit', 'programs', 'loops'];
const args = process.argv.slice(2);
const quick = args.includes('--quick');
const selected = args.filter(arg => !arg.startsWith('--'));
const outDir = path.join(__dirname, quick ? 'results-quick' : 'results');
const processesArg = args.find(arg => arg.startsWith('--processes='));
const PROCESSES = processesArg ? Math.max(1, parseInt(processesArg.split('=')[1], 10)) : (quick ? 1 : 3);

const sh = command => {
    try {
        return execSync(command, {cwd: path.join(__dirname, '..'), stdio: ['ignore', 'pipe', 'ignore']}).toString().trim();
    } catch (e) {
        return null;
    }
};

const readFile = file => {
    try {
        return fs.readFileSync(file, 'utf8').trim();
    } catch (e) {
        return null;
    }
};

function environment() {
    const lscpu = sh('lscpu') || '';
    const field = name => (lscpu.match(new RegExp(`^${name}:\\s*(.+)$`, 'm')) || [])[1] || null;
    const osRelease = readFile('/etc/os-release') || '';
    const status = readFile('/proc/self/status') || '';

    return {
        date: new Date().toISOString(),
        cpuModel: os.cpus()[0].model,
        logicalCpus: os.cpus().length,
        coresPerSocket: field('Core\\(s\\) per socket'),
        threadsPerCore: field('Thread\\(s\\) per core'),
        cpuMaxMHz: field('CPU max MHz'),
        cpuAffinity: (status.match(/^Cpus_allowed_list:\s*(.+)$/m) || [])[1] || null,
        scalingGovernor: readFile('/sys/devices/system/cpu/cpu0/cpufreq/scaling_governor'),
        energyPerformancePreference: readFile('/sys/devices/system/cpu/cpu0/cpufreq/energy_performance_preference'),
        ramGiB: +(os.totalmem() / 2 ** 30).toFixed(1),
        os: (osRelease.match(/^PRETTY_NAME="?([^"\n]+)"?$/m) || [])[1] || os.type(),
        kernel: os.release(),
        node: process.version,
        v8: process.versions.v8,
        npm: sh('npm --version'),
        commit: sh('git rev-parse HEAD'),
        branch: sh('git rev-parse --abbrev-ref HEAD'),
        // Uncommitted changes in src/ would make the commit SHA misleading.
        srcDirty: (sh('git status --porcelain -- src') || '') !== '',
        sharedTestsCommit: sh('git -C iotix-shared-tests rev-parse HEAD'),
        quick,
        loadAverageAtStart: os.loadavg().map(x => +x.toFixed(2))
    };
}

function runWorkload(name, index) {
    process.stderr.write(`${name} (process ${index + 1}) ... `);
    const started = Date.now();
    const child = spawnSync(process.execPath, ['--expose-gc', path.join(__dirname, 'workloads.js'), name, ...(quick ? ['--quick'] : [])], {
        maxBuffer: 1 << 30,
        stdio: ['ignore', 'pipe', 'inherit']
    });

    if (child.status !== 0) {
        throw new Error(`Workload ${name} failed (exit ${child.status})`);
    }

    process.stderr.write(`${((Date.now() - started) / 1000).toFixed(1)} s\n`);

    return JSON.parse(child.stdout.toString());
}

/**
 * Runs `name` in PROCESSES processes, one after another, and merges the cases
 * (same order in every process): runs and batches concatenated and tagged
 * with their process, heap figures the worst seen. depth-limit is
 * deterministic and already starts its own processes, so it runs once.
 */
function runWorkloadInProcesses(name) {
    const count = name === 'depth-limit' ? 1 : PROCESSES;
    const outputs = Array.from({length: count}, (_, index) => runWorkload(name, index));
    const cases = outputs[0].cases.map((first, i) => {
        const all = outputs.map(output => output.cases[i]);
        const merged = {...first, processes: count};

        merged.runs = all.flatMap((c, p) => c.runs.map(run => ({...run, process: p})));

        if (first.batches) {
            merged.batches = all.flatMap((c, p) => c.batches.map(total => ({total, process: p})));
        }

        if (first.heap) {
            merged.heap = {
                baselineMB: Math.min(...all.map(c => c.heap.baselineMB)),
                peakMB: Math.max(...all.map(c => c.heap.peakMB)),
                peakDeltaMB: Math.max(...all.map(c => c.heap.peakDeltaMB)),
                retainedMB: Math.max(...all.map(c => c.heap.retainedMB))
            };
        }

        return merged;
    });

    return {workload: name, cases};
}

// The median of each process's values, for the spread between processes.
const p50ByProcess = (items, value) => {
    const byProcess = new Map();

    items.forEach(item => {
        if (!byProcess.has(item.process)) {
            byProcess.set(item.process, []);
        }

        byProcess.get(item.process).push(value(item));
    });

    return [...byProcess.keys()].sort().map(p => stats(byProcess.get(p)).p50);
};

const PHASES = ['parse', 'validate', 'evaluate', 'other', 'run', 'total'];

const csvCell = value => {
    if (value === undefined || value === null) {
        return '';
    }

    const text = typeof value === 'number' ? String(+value.toPrecision(6)) : String(value);

    return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};

const csvRow = cells => cells.map(csvCell).join(',');

const paramsText = params => Object.entries(params || {}).map(([k, v]) => `${k}=${v}`).join(';');

function summarize(results) {
    const summary = [];
    const runRows = [];
    const limits = [];

    for (const {workload, cases} of results) {
        for (const c of cases) {
            if (workload === 'depth-limit') {
                limits.push(c);
                continue;
            }

            const base = {workload, case: c.case, variant: c.variant, params: c.params, heap: c.heap};

            if (c.batches) {
                c.batches.forEach((batch, index) => runRows.push([workload, c.case, c.variant, batch.process, 'batch', index, '', '', '', '', '', batch.total]));
                summary.push({...base, metric: 'batch', ...stats(c.batches.map(batch => batch.total)),
                    p50ByProcess: p50ByProcess(c.batches, batch => batch.total)});
            } else {
                c.runs.forEach((run, index) => runRows.push([workload, c.case, c.variant, run.process, 'run', index,
                    run.parse, run.validate, run.evaluate, run.other, run.run, run.total]));
            }

            for (const phase of PHASES) {
                const runs = c.runs.filter(run => run[phase] !== undefined);

                if (runs.length > 0) {
                    summary.push({...base, metric: c.batches ? `per-program ${phase}` : phase, ...stats(runs.map(run => run[phase])),
                        p50ByProcess: p50ByProcess(runs, run => run[phase])});
                }
            }
        }
    }

    return {summary, runRows, limits};
}

// --- Markdown tables ---------------------------------------------------------

const fmt = value => {
    if (value === undefined || value === null || Number.isNaN(value)) {
        return '–';
    }

    if (value >= 1000) {
        return value.toFixed(0);
    }

    return String(+value.toPrecision(3));
};

const find = (summary, workload, caseName, variant, metric) =>
    summary.find(row => row.workload === workload && row.case === caseName && row.variant === variant && row.metric === metric);

const table = (header, rows) => [
    `| ${header.join(' | ')} |`,
    `| ${header.map((_, i) => i === 0 ? '---' : '---:').join(' | ')} |`,
    ...rows.map(row => `| ${row.join(' | ')} |`)
].join('\n');

const cases = (summary, workload) => [...new Set(summary.filter(row => row.workload === workload).map(row => row.case))];

// Heap columns: peak heapUsed over the post-GC baseline during one run / still in
// use after a GC while the parsed program is kept (see peakHeap in lib.js).
// The lowest and highest per-process median.
const RANGE_HEADER = 'p50 per process';
const range = row => row.p50ByProcess && row.p50ByProcess.length > 1
    ? `${fmt(Math.min(...row.p50ByProcess))}–${fmt(Math.max(...row.p50ByProcess))}`
    : '–';

const HEAP_HEADER = 'heap MB: peak Δ / retained';
const heapCell = row => row && row.heap ? `${fmt(row.heap.peakDeltaMB)} / ${fmt(row.heap.retainedMB)}` : '–';

// log(t2/t1) / log(n2/n1) between consecutive sizes: 1 = linear.
const slope = (t1, t2, n1, n2) => (Math.log(t2 / t1) / Math.log(n2 / n1)).toFixed(2);

function latencyTable(summary, workload, variant, sizeKey, sizeLabel) {
    const rows = [];
    let previous = null;

    for (const caseName of cases(summary, workload)) {
        const total = find(summary, workload, caseName, variant, 'total');

        if (!total) {
            continue;
        }

        const parse = find(summary, workload, caseName, variant, 'parse');
        const run = find(summary, workload, caseName, variant, 'run');
        const size = sizeKey ? total.params[sizeKey] : null;
        const growth = previous && sizeKey ? slope(previous.p50, total.p50, previous.size, size) : '–';

        rows.push([caseName, total.params.nodes, total.n, fmt(total.p50), range(total), fmt(total.p95), fmt(total.p99), fmt(total.max),
            fmt(parse.p50), fmt(run.p50), ...(sizeKey ? [growth] : []), heapCell(total)]);
        previous = {p50: total.p50, size};
    }

    return table(['Case', 'Statements', 'Runs', 'p50', RANGE_HEADER, 'p95', 'p99', 'max', 'parse p50', 'run p50',
        ...(sizeKey ? [`slope vs ${sizeLabel}`] : []), HEAP_HEADER], rows);
}

function phaseTable(summary, workload) {
    const rows = [];

    for (const caseName of cases(summary, workload)) {
        for (const variant of ['no-language', 'language']) {
            const cells = ['parse', 'validate', 'evaluate', 'other', 'total'].map(phase => {
                const row = find(summary, workload, caseName, variant, phase);
                return row ? fmt(row.p50) : '–';
            });

            rows.push([caseName, variant, ...cells]);
        }
    }

    return table(['Case', 'Language', 'parse', 'validate + collect refs', 'resolve refs + evaluate', 'other', 'total'], rows);
}

function overheadTable(summary, workloads) {
    const rows = [];

    for (const workload of workloads) {
        for (const caseName of cases(summary, workload)) {
            const without = find(summary, workload, caseName, 'no-language', 'total');
            const withLanguage = find(summary, workload, caseName, 'language', 'total');

            if (!without || !withLanguage) {
                continue;
            }

            const pct = (a, b) => `${((b / a - 1) * 100).toFixed(1)} %`;

            rows.push([caseName, fmt(without.p50), fmt(withLanguage.p50), pct(without.p50, withLanguage.p50),
                fmt(without.p95), fmt(withLanguage.p95), pct(without.p95, withLanguage.p95)]);
        }
    }

    return table(['Case', 'p50 without', 'p50 with', 'overhead p50', 'p95 without', 'p95 with', 'overhead p95'], rows);
}

function programsTable(summary) {
    const rows = [];
    let previous = null;

    for (const caseName of cases(summary, 'programs')) {
        const batch = find(summary, 'programs', caseName, 'no-language', 'batch');
        const per = find(summary, 'programs', caseName, 'no-language', 'per-program total');
        const count = batch.params.programs;
        const growth = previous ? slope(previous.p50, batch.p50, previous.count, count) : '–';

        rows.push([caseName, batch.n, fmt(batch.p50), range(batch), fmt(batch.p95), fmt(batch.p99), fmt(batch.max),
            per.n, fmt(per.p50), fmt(per.p95), fmt(per.p99), fmt(per.max), growth, heapCell(batch)]);
        previous = {p50: batch.p50, count};
    }

    return table(['Programs per batch', 'Batches', 'batch p50', RANGE_HEADER, 'batch p95', 'batch p99', 'batch max',
        'Programs timed', 'per-program p50', 'p95', 'p99', 'max', 'slope vs programs', HEAP_HEADER], rows);
}

function loopsTable(summary) {
    const rows = [];
    let previous = null;

    for (const caseName of cases(summary, 'loops')) {
        const total = find(summary, 'loops', caseName, 'no-language', 'total');
        const iterations = total.params.iterations;
        const rejected = caseName.includes('rejected');
        const growth = previous && !rejected ? slope(previous.p50, total.p50, previous.iterations, iterations) : '–';

        rows.push([caseName, total.params.nodes, total.n, fmt(total.p50), range(total), fmt(total.p95), fmt(total.p99), fmt(total.max),
            fmt(total.p50 / iterations * 1000), growth, heapCell(total)]);
        previous = {p50: total.p50, iterations};
    }

    return table(['Case', 'Statements', 'Runs', 'p50', RANGE_HEADER, 'p95', 'p99', 'max', 'p50 per iteration (µs)',
        'slope vs iterations', HEAP_HEADER], rows);
}

function limitsTable(limits) {
    return table(['Language', 'process', 'deepest accepted', 'shallowest rejected', 'phase', 'error'],
        limits.map(limit => [limit.variant, limit.params.mode, limit.params.deepestAccepted, limit.params.shallowestRejected ?? '–',
            limit.failure ? limit.failure.phase : '–', limit.failure ? `${limit.failure.name}: ${limit.failure.message.replace(/\|/g, '\\|')}` : '–']));
}

function tablesMarkdown(env, summary, limits) {
    const has = workload => summary.some(row => row.workload === workload);
    const parts = [
        '# Interpreter benchmark: tables',
        '',
        `Generated by bench/run.js on ${env.date}${env.quick ? ' (QUICK run: too few repetitions for the percentiles to mean much)' : ''}.`,
        `${env.cpuModel}, ${env.logicalCpus} logical CPUs (affinity ${env.cpuAffinity}), ${env.ramGiB} GiB RAM, ${env.os} (${env.kernel}),`,
        `Node ${env.node} (V8 ${env.v8}), npm ${env.npm}, iotix-node ${env.commit}${env.srcDirty ? ' + uncommitted src/ changes' : ''}.`,
        `Load average at start ${env.loadAverageAtStart.join(' / ')}, at end ${(env.loadAverageAtEnd || []).join(' / ')}.`,
        '',
        'All times in ms (parse + run of one program unless stated). The host is in memory and returns at once: no I/O is timed.',
        `Each workload ran in ${env.processesPerWorkload} separate processes; percentiles pool their timed runs, "p50 per process" gives the lowest and highest process median.`,
        '"slope" = log(p50 ratio) / log(size ratio) against the row above; 1 is linear growth.',
        'Heap: peak heapUsed above the post-GC baseline during one run (one batch for workload 4), and what a GC leaves in use while the',
        `parsed program is still referenced; baseline (the process with the benchmark loaded) about ${fmt(env.heapBaselineMB)} MB.`,
        ''
    ];

    if (has('realistic')) {
        parts.push('## 1. Realistic programs (evaluation fixtures, each case with its own inputs)', '',
            '### Without a language', '', latencyTable(summary, 'realistic', 'no-language'), '',
            '### With the fixtures\' language (validated before load)', '', latencyTable(summary, 'realistic', 'language'), '');
    }

    if (has('statements')) {
        parts.push('## 2. Statement count (flat, depth 1)', '',
            '### Without a language', '', latencyTable(summary, 'statements', 'no-language', 'statements', 'statements'), '',
            '### With a language', '', latencyTable(summary, 'statements', 'language', 'statements', 'statements'), '');
    }

    if (has('depth')) {
        parts.push('## 3. Nesting depth (about 1,000 statements, no language)', '',
            latencyTable(summary, 'depth', 'no-language', 'depth', 'depth'), '');
    }

    if (limits.length > 0) {
        parts.push('### Deepest single If chain that parse + run accepts', '', limitsTable(limits), '');
    }

    if (has('programs')) {
        parts.push('## 4. Number of programs (irrigation copies, sequential in one loop, no language)', '',
            programsTable(summary), '');
    }

    if (has('loops')) {
        parts.push('## 5. Loops (While with a binary counter, no language)', '', loopsTable(summary), '');
    }

    if (has('realistic') || has('statements')) {
        parts.push('## 6. Validation overhead (total time, with vs without a language)', '',
            overheadTable(summary, ['realistic', 'statements']), '',
            '### Phases, p50', '',
            'validate + collect refs: from run() to the host\'s load(); resolve refs + evaluate: from load() returning to sendCommands();',
            'other: the host calls, collecting writes and promise ticks. Medians of phases do not add up to the median total.', '',
            ...(has('realistic') ? [phaseTable(summary, 'realistic'), ''] : []),
            ...(has('statements') ? [phaseTable(summary, 'statements'), ''] : []));
    }

    return parts.join('\n');
}

function main() {
    const names = selected.length > 0 ? selected : WORKLOADS;
    const unknown = names.filter(name => !WORKLOADS.includes(name));

    if (unknown.length > 0) {
        throw new Error(`Unknown workload(s) ${unknown.join(', ')}; one of ${WORKLOADS.join(', ')}`);
    }

    const env = environment();
    const results = names.map(runWorkloadInProcesses);
    env.loadAverageAtEnd = os.loadavg().map(x => +x.toFixed(2));
    env.workloads = names;
    env.processesPerWorkload = PROCESSES;
    env.heapBaselineMB = Math.min(...results.flatMap(r => r.cases).filter(c => c.heap).map(c => c.heap.baselineMB));

    const {summary, runRows, limits} = summarize(results);

    fs.mkdirSync(outDir, {recursive: true});
    fs.writeFileSync(path.join(outDir, 'environment.json'), JSON.stringify(env, null, 2) + '\n');
    fs.rmSync(path.join(outDir, 'runs.csv'), {force: true});
    fs.writeFileSync(path.join(outDir, 'runs.csv.gz'), zlib.gzipSync([
        csvRow(['workload', 'case', 'variant', 'process', 'unit', 'index', 'parse_ms', 'validate_ms', 'evaluate_ms', 'other_ms', 'run_ms', 'total_ms']),
        ...runRows.map(row => csvRow(row.map(cell => typeof cell === 'number' && !Number.isInteger(cell) ? +cell.toFixed(4) : cell)))
    ].join('\n') + '\n', {level: 9}));
    fs.writeFileSync(path.join(outDir, 'summary.csv'), [
        csvRow(['workload', 'case', 'variant', 'metric', 'n', 'p50_ms', 'p95_ms', 'p99_ms', 'max_ms', 'mean_ms', 'p50_per_process_ms', 'params',
            'heap_baseline_mb', 'heap_peak_mb', 'heap_peak_delta_mb', 'heap_retained_mb']),
        ...summary.map(row => csvRow([row.workload, row.case, row.variant, row.metric, row.n, row.p50, row.p95, row.p99, row.max, row.mean,
            (row.p50ByProcess || []).map(value => +value.toPrecision(4)).join(';'), paramsText(row.params), ...['baselineMB', 'peakMB', 'peakDeltaMB', 'retainedMB'].map(key => row.heap && row.heap[key])]))
    ].join('\n') + '\n');
    fs.writeFileSync(path.join(outDir, 'limits.csv'), [
        csvRow(['variant', 'process', 'deepest_accepted', 'shallowest_rejected', 'phase', 'error_name', 'error_message']),
        ...limits.map(limit => csvRow([limit.variant, limit.params.mode, limit.params.deepestAccepted, limit.params.shallowestRejected,
            limit.failure && limit.failure.phase, limit.failure && limit.failure.name, limit.failure && limit.failure.message]))
    ].join('\n') + '\n');
    fs.writeFileSync(path.join(outDir, 'tables.md'), tablesMarkdown(env, summary, limits));

    process.stderr.write(`Results in ${path.relative(process.cwd(), outDir) || '.'}\n`);
}

main();
