// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu
'use strict';

const path = require('path');
const fs = require('fs');
const patch = path.dirname(__dirname);
const commands = new Map();
const exercised = new Set();

// In a fresh suite keep a real process boundary for each command in
// each test group. Fault fixtures supply their own NODE_OPTIONS.
function first(file, command) {
    if (!process.env.WOC_SCANS || process.env.WOC_TRACE) return false;
    const key = file + ':' + command;
    if (exercised.has(key)) return false;
    exercised.add(key);
    // A group can boot many isolated socket daemons. Keep one real
    // subprocess for each read in that group, including simultaneous boots.
    const rollback = process.env.WOC_HISTORY && process.argv[1] === path.join(__dirname, 'rollback_test.js');
    const dir = rollback ? path.dirname(process.env.WOC_HISTORY) : process.env.WOC_TEST_READS;
    if (dir) {
        // Rollback parts divide one suite. Keep each release's commands distinct.
        const marker = require('crypto').createHash('sha256').update(key).digest('hex');
        try { fs.mkdirSync(path.join(dir, marker)); }
        catch (e) { if (e.code === 'EEXIST') return false; throw e; }
    }
    return true;
}

let reads;
function daemonEnv(env) {
    if (!process.env.WOC_SCANS || process.env.WOC_TRACE) return env;
    if (!reads) reads = require('./tmp.js').dir();
    return { ...env, WOC_TEST_READS: reads };
}

// On Node 24 a hook exiting with process.exit can join a background
// baseline compiler that is itself waiting for GC on the main thread.
function hookArgs(script, command) {
    const argv = [script, command];
    if (process.versions.node.startsWith('24.')) argv.unshift('--no-concurrent-sparkplug');
    return argv;
}

function hook(command, env, timeout, fixture) {
    const script = path.join(patch, 'patchd.js');
    const base = process.env.NODE_OPTIONS;
    const preload = fixture ? ' --require=' + JSON.stringify(__filename) : '';
    if (process.env.WOC_SCANS && env.NODE_OPTIONS === base + preload) {
        if (!first('hook', command) && !env.WOC_HOOK_DEADLINE_MS) {
            return require('./hook_worker.js')(command, env, timeout, fixture);
        }
        env = { ...env, NODE_OPTIONS: base };
    }
    return require('child_process').spawnSync(process.execPath, hookArgs(script, command), { env, encoding: 'utf8', timeout });
}

// The CLI entry points are synchronous. Give each call fresh argument,
// output and exit state. Reuse only compiled code and its dependencies.
function run(argv, env = process.env) {
    const file = argv[0];
    if (!commands.has(file)) {
        const scans = require('./reuse_scan.js');
        const locator = scans.cached(file);
        const crypto = Object.create(require('crypto'), { createHash: { value: scans.createHash } });
        const libraries = new Map();
        const name = './' + path.basename(file, '_patch.js') + '_locate.js';
        const source = fs.readFileSync(file, 'utf8').replace(/^#!.*/, '');
        const invoke = require('vm').compileFunction(source,
            ['process', 'require', 'module', '__dirname', '__filename'], { filename: file });
        commands.set(file, cli => {
            const local = require('module').createRequire(file);
            const load = id => {
                if (id === name) return locator;
                if (/^\.\/cinemo_(view|layouts|aa_layouts)_locate\.js$/.test(id)) {
                    if (!libraries.has(id)) libraries.set(id, scans.lookup(local.resolve(id), 'lib'));
                    return libraries.get(id);
                }
                if (id === 'crypto') return crypto;
                return local(id);
            };
            load.main = { exports: {} };
            invoke(cli, load, load.main, path.dirname(file), file);
        });
    }
    const result = { stdout: '', stderr: '', code: 0 };
    const cli = {
        env, argv: [process.execPath, ...argv],
        stdout: { write(s) { result.stdout += s; return true; } },
        stderr: { write(s) { result.stderr += s; return true; } },
        exit(code) { result.code = code; throw result; }
    };
    try { commands.get(file)(cli); }
    catch (e) { if (e !== result) throw e; }
    return result;
}

// Repeated reverts run here only during synchronous hooks. Keep all
// socket-daemon writes in separate processes, including crash tests.
// Answer status, plan and overlay reads in this process:
// on a worker, which keeps a daemon's socket responsive, or with oneShot
// in this thread, for a process with no socket to service. Custom
// NODE_OPTIONS fixtures replace this preload so delayed and truncated reads
// still use real processes, as do all reads while the file
// WOC_FAST_CLI_PAUSE names exists. Low-priority reads and every other
// command are left alone.
function install(oneShot, absentOnly = false, root = patch) {
    const cp = require('child_process');
    const execFile = cp.execFile;
    const files = ['carplay_patch.js', 'aapd_patch.js'].map(name => path.join(root, name));
    const pause = process.env.WOC_FAST_CLI_PAUSE;
    let worker;
    cp.execFile = function (file, args, opts, cb) {
        if (file !== process.execPath || !Array.isArray(args) || !files.includes(args[0]) ||
            !['status', 'plan', 'overlay', 'revert'].includes(args[1]) || typeof cb !== 'function' ||
            (absentOnly && (args[1] !== 'status' || args[2] !== '--target' || !args[3] || fs.existsSync(args[3]))) ||
            (pause && fs.existsSync(pause)) || (args[1] === 'revert' && !oneShot) ||
            ((!oneShot || args[1] === 'revert') && first(args[0], args[1]))) {
            return execFile.apply(this, arguments);
        }
        const timeout = () => { throw Error('Timed out running ' + args[0] + ' ' + args[1]); };
        const finish = ({ code, stdout, stderr }) => {
            const error = code ? Object.assign(new Error(stderr), { code }) : null;
            cb(error, stdout, stderr);
        };
        // A synchronous command that hangs holds this thread. Whatever
        // started this process enforces its timeout.
        if (oneShot) {
            const deadline = performance.now() + opts.timeout;
            setImmediate(() => {
                const result = run(args);
                if (performance.now() > deadline) timeout();
                finish(result);
            });
            return;
        }
        const { Worker, MessageChannel } = require('worker_threads');
        if (!worker) {
            worker = new Worker(__filename, { workerData: __filename });
            worker.unref();
        }
        const { port1, port2 } = new MessageChannel();
        const timer = setTimeout(timeout, opts.timeout);
        port1.once('message', result => {
            clearTimeout(timer);
            port1.close();
            finish(result);
        });
        worker.postMessage({ args, port: port2 }, [port2]);
    };
}

// A worker has no script in argv while NODE_OPTIONS preloads run, and its
// own script later. Other processes skip worker_threads.
if (process.argv[1] === path.join(patch, 'patchd.js')) {
    if (process.env.NODE_OPTIONS && process.env.NODE_OPTIONS.includes(JSON.stringify(__filename))) {
        install(['activate', 'deactivate'].includes(process.argv[2]));
    }
} else if (!process.argv[1] || process.argv[1] === __filename) {
    const { workerData, parentPort } = require('worker_threads');
    if (workerData === __filename) parentPort.on('message', ({ args, port }) => port.postMessage(run(args)));
}

function execute(argv, env = process.env, reuse = true) {
    if (reuse && process.env.WOC_SCANS && !first(argv[0], argv[1])) {
        return run(argv, env);
    }
    const r = require('child_process').spawnSync(process.execPath, argv, { encoding: 'utf8', env });
    if (r.error) throw r.error;
    return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

function invoke(argv, env, reuse) {
    const r = execute(argv, env, reuse);
    return { code: r.code, out: r.stdout + r.stderr };
}
module.exports = { run, execute, invoke, install, hook, daemonEnv, first };
