'use strict';

// Runs the interpreter benchmark: each workload in its own child process
// (node --expose-gc bench/workloads.js <workload>), then writes
//   results/environment.json  machine, OS, Node, npm, commit, date, load
//   results/runs.csv.gz       one row per timed run (per batch for "programs"), gzipped
//   results/summary.csv       one row per case, variant and metric, with percentiles
//   results/limits.csv        the deepest nesting parse + run accepted
//   results/tables.md         the summary as Markdown tables
//   results/table.tex         the paper's table (tab:benchmark), also printed at the end
//
//   npm run bench                       all workloads, into bench/results
//   npm run bench -- --quick            few repetitions, into bench/results-quick
//   npm run bench -- statements loops   only these workloads
//   npm run bench -- --processes=5      run each workload in 5 processes (default 3, 1 with --quick)
//   npm run bench -- --cpu=3            pin to CPU 3 (default on Linux: the last performance core; --cpu=none: no pinning)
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

// --- Preflight and CPU pinning ------------------------------------------------

const ROOT = path.join(__dirname, '..');

function preflight() {
    const [major, minor] = process.versions.node.split('.').map(Number);

    if (major < 20 || (major === 20 && minor < 19)) {
        throw new Error(`Node.js ${process.version}: the package needs 20.19 or newer`);
    }

    if (!fs.existsSync(path.join(ROOT, 'iotix-shared-tests', 'fixtures', 'evaluation', 'irrigation.json'))) {
        throw new Error('The iotix-shared-tests fixtures are missing: run `git submodule update --init` (or unpack a bench:pack tarball)');
    }

    if (!fs.existsSync(path.join(ROOT, 'dist', 'index.js'))) {
        throw new Error('dist/ is missing: run `npm ci` (or `npm run build`)');
    }
}

// "0-3,8,10-11" -> [0, 1, 2, 3, 8, 10, 11]
const cpuList = text => (text || '').split(',').filter(Boolean).flatMap(part => {
    const [from, to] = part.split('-').map(Number);
    return Array.from({length: (to ?? from) - from + 1}, (_, i) => from + i);
});

const hasTaskset = () => spawnSync('taskset', ['-V'], {stdio: 'ignore'}).status === 0;

/**
 * The CPU each workload process is pinned to, or null. Pinning keeps the
 * scheduler from moving the process between cores, and on CPUs with
 * performance and efficiency cores (Intel hybrid) onto a slower core. By
 * default the last performance core the process may use (on non-hybrid CPUs,
 * the last CPU). Linux with taskset only.
 */
function chooseCpu() {
    const arg = args.find(a => a.startsWith('--cpu='));
    const value = arg ? arg.slice('--cpu='.length) : 'auto';

    if (value === 'none') {
        return null;
    }

    if (process.platform !== 'linux' || !hasTaskset()) {
        if (arg) {
            throw new Error('--cpu needs Linux with taskset (util-linux)');
        }

        process.stderr.write('Not pinning to a CPU: needs Linux with taskset.\n');
        return null;
    }

    if (value !== 'auto') {
        return value;
    }

    const status = readFile('/proc/self/status') || '';
    const allowed = cpuList((status.match(/^Cpus_allowed_list:\s*(.+)$/m) || [])[1]);
    const performance = cpuList(readFile('/sys/devices/cpu_core/cpus'));
    const candidates = performance.length > 0 ? allowed.filter(cpu => performance.includes(cpu)) : allowed;

    return candidates.length > 0 ? String(candidates[candidates.length - 1]) : null;
}

const CPU = chooseCpu();

// "12th Gen Intel(R) Core(TM) i5-12450H" -> "Intel Core i5-12450H"
const cpuName = model => model
    .replace(/\((R|TM)\)/gi, '')
    .replace(/^\d+(st|nd|rd|th) Gen /, '')
    .replace(/ CPU\b/, '')
    .replace(/ @ .*$/, '')
    .replace(/ \d+-Core Processor$/, '')
    .replace(/\s+/g, ' ')
    .trim();

// A tarball from `npm run bench:pack` has no .git; it records the commits in bench/.
const packed = name => readFile(path.join(__dirname, name));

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
        cpuName: cpuName(os.cpus()[0].model),
        cpuAffinity: CPU ?? ((status.match(/^Cpus_allowed_list:\s*(.+)$/m) || [])[1] || null),
        pinned: CPU !== null,
        scalingGovernor: readFile('/sys/devices/system/cpu/cpu0/cpufreq/scaling_governor'),
        energyPerformancePreference: readFile('/sys/devices/system/cpu/cpu0/cpufreq/energy_performance_preference'),
        ramGiB: +(os.totalmem() / 2 ** 30).toFixed(1),
        os: (osRelease.match(/^PRETTY_NAME="?([^"\n]+)"?$/m) || [])[1] || os.type(),
        kernel: os.release(),
        node: process.version,
        v8: process.versions.v8,
        npm: sh('npm --version'),
        // A tarball's recorded commit first: it may be unpacked inside some other git repository.
        commit: packed('COMMIT') || sh('git rev-parse HEAD'),
        branch: packed('COMMIT') ? null : sh('git rev-parse --abbrev-ref HEAD'),
        source: packed('COMMIT') ? 'bench:pack tarball' : (sh('git rev-parse HEAD') ? 'git checkout' : 'unknown'),
        // Uncommitted changes (other than results) would make the commit SHA
        // misleading. null for a tarball, which holds the commit as is.
        uncommittedChanges: packed('COMMIT') ? null
            : (sh("git status --porcelain -- . ':!bench/results' ':!bench/results-quick' ':!iotix-node-bench-*.tar.gz'") || '') !== '',
        sharedTestsCommit: packed('SHARED_TESTS_COMMIT') || sh('git -C iotix-shared-tests rev-parse HEAD'),
        quick,
        loadAverageAtStart: os.loadavg().map(x => +x.toFixed(2))
    };
}

function runWorkload(name, index) {
    process.stderr.write(`${name} (process ${index + 1}) ... `);
    const started = Date.now();
    const command = [process.execPath, '--expose-gc', path.join(__dirname, 'workloads.js'), name, ...(quick ? ['--quick'] : [])];
    const [file, ...childArgs] = CPU !== null ? ['taskset', '-c', CPU, ...command] : command;
    const child = spawnSync(file, childArgs, {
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
        `Node ${env.node} (V8 ${env.v8}), npm ${env.npm}, iotix-node ${env.commit}${env.uncommittedChanges ? ' + uncommitted changes' : ''}.`,
        `Load average at start ${env.loadAverageAtStart.join(' / ')}, at end ${(env.loadAverageAtEnd || []).join(' / ')} (counts the benchmark itself)`
            + `${env.otherCpusBusy == null ? '' : `; other processes kept ${env.otherCpusBusy} CPUs busy on average during the run`}.`,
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

// --- The paper's table ---------------------------------------------------------

// The rows of tab:benchmark: [label, workload, case, variant, metric].
const PAPER_ROWS = [
    ['Irrigation program (16 statements)', 'realistic', 'irrigation', 'no-language', 'total'],
    ['Irrigation program, validated', 'realistic', 'irrigation', 'language', 'total'],
    ['100 statements', 'statements', '100 statements', 'no-language', 'total'],
    ['1,000 statements', 'statements', '1000 statements', 'no-language', 'total'],
    ['10,000 statements', 'statements', '10000 statements', 'no-language', 'total'],
    ['1,000 statements, nested 50 deep', 'depth', 'depth 50', 'no-language', 'total'],
    ['1,000 irrigation programs in sequence', 'programs', '1000 programs', 'no-language', 'batch'],
    ['While loop, 10,000 iterations', 'loops', '10000 iterations', 'no-language', 'total']
];

// Two significant digits, keeping trailing zeros (0.030); whole numbers from 10.
const sig2 = value => value >= 10 ? String(Math.round(value)) : value.toPrecision(2);

const latexEscape = text => String(text).replace(/([&%$#_{}])/g, '\\$1').replace(/~/g, '\\textasciitilde{}');

function latexTable(env, summary) {
    const rows = PAPER_ROWS
        .map(([label, ...key]) => [label, find(summary, ...key)])
        .filter(([, row]) => row);
    const nodeVersion = process.versions.node.split('.').slice(0, 2).join('.');

    return [
        `% Generated by iotix-node bench/run.js on ${env.date}${env.quick ? ' (QUICK RUN: do not use)' : ''}.`,
        `% iotix-node ${env.commit}${env.uncommittedChanges ? ' + uncommitted changes' : ''}; ${env.cpuModel}, ${env.logicalCpus} logical CPUs,`,
        `% pinned to CPU ${env.cpuAffinity}${env.pinned ? '' : ' (not pinned)'}; ${env.os}, ${env.kernel}; Node ${env.node}, npm ${env.npm};`,
        `% load average ${env.loadAverageAtStart.join('/')} at start${env.otherCpusBusy === null ? '' : `; other processes kept ${env.otherCpusBusy} CPUs busy on average during the run`};`,
        `% ${env.processesPerWorkload} processes per workload.`,
        ...(rows.length < PAPER_ROWS.length ? [`% Only ${rows.length} of ${PAPER_ROWS.length} rows: not every workload ran.`] : []),
        '\\begin{table}[htbp]',
        '\\centering',
        `\\caption{Interpreter latency per run (parse and run, ms) with an in-memory host, so no I/O is included; ${latexEscape(env.cpuName)}, Node.js ${nodeVersion}.}`,
        '\\label{tab:benchmark}',
        '\\begin{tabular}{lccc}',
        '\\hline',
        'Workload & p50 & p95 & p99 \\\\',
        '\\hline',
        ...rows.map(([label, row]) => `${latexEscape(label)} & ${sig2(row.p50)} & ${sig2(row.p95)} & ${sig2(row.p99)} \\\\`),
        '\\hline',
        '\\end{tabular}',
        '\\end{table}',
        ''
    ].join('\n');
}

// Load average (1 min) at the start above which the machine is not idle enough.
const BUSY_LOAD = 1;
// Average busy CPUs, outside the one the workloads are pinned to, above which
// something else ran during the measurements.
const BUSY_OTHER_CPUS = 0.5;

/** Per-CPU [busy, total] jiffies from /proc/stat (Linux), or null. */
function cpuTimes() {
    const stat = readFile('/proc/stat');

    if (!stat) {
        return null;
    }

    const times = {};

    for (const [, cpu, fields] of stat.matchAll(/^cpu(\d+) (.+)$/gm)) {
        const [user, nice, system, idle, iowait, irq, softirq, steal] = fields.trim().split(/\s+/).map(Number);
        const busy = user + nice + system + irq + softirq + steal;
        times[cpu] = [busy, busy + idle + iowait];
    }

    return times;
}

/**
 * How many CPUs were busy on average between two cpuTimes() snapshots,
 * leaving out the CPU the workloads are pinned to: the load the benchmark did
 * not cause (apart from the orchestrating process, which only waits). The
 * load average cannot tell this apart, since it counts the benchmark itself.
 * Without pinning, all CPUs minus one for the benchmark.
 */
function otherCpuBusy(start, end) {
    if (!start || !end) {
        return null;
    }

    const cpus = Object.keys(end).filter(cpu => start[cpu]);
    const elapsed = Math.max(...cpus.map(cpu => end[cpu][1] - start[cpu][1]));
    const busy = cpus
        .filter(cpu => CPU === null || cpu !== String(CPU))
        .reduce((sum, cpu) => sum + end[cpu][0] - start[cpu][0], 0) / elapsed;

    return +Math.max(0, CPU === null ? busy - 1 : busy).toFixed(3);
}

function main() {
    const names = selected.length > 0 ? selected : WORKLOADS;
    const unknown = names.filter(name => !WORKLOADS.includes(name));

    if (unknown.length > 0) {
        throw new Error(`Unknown workload(s) ${unknown.join(', ')}; one of ${WORKLOADS.join(', ')}`);
    }

    preflight();
    const env = environment();

    if (env.loadAverageAtStart[0] > BUSY_LOAD) {
        process.stderr.write(`WARNING: load average ${env.loadAverageAtStart[0]} (1 min): the machine is not idle; p95-max will show it.\n`);
    }

    process.stderr.write(`Pinned to CPU ${CPU ?? 'none'}. ${PROCESSES} process(es) per workload.\n`);

    const cpuStart = cpuTimes();
    const results = names.map(runWorkloadInProcesses);
    env.otherCpusBusy = otherCpuBusy(cpuStart, cpuTimes());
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
    const latex = latexTable(env, summary);
    fs.writeFileSync(path.join(outDir, 'table.tex'), latex);

    if (env.loadAverageAtStart[0] > BUSY_LOAD) {
        process.stderr.write(`WARNING: load average ${env.loadAverageAtStart[0]} at start: the machine was not idle.\n`);
    }

    if (env.otherCpusBusy > BUSY_OTHER_CPUS) {
        process.stderr.write(`WARNING: other processes kept ${env.otherCpusBusy} CPUs busy on average during the run: the machine was not idle.\n`);
    }

    process.stdout.write('\n' + latex);

    process.stderr.write(`Results in ${path.relative(process.cwd(), outDir) || '.'}\n`);
}

main();
