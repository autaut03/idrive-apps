// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu
'use strict';

const cp = require('child_process');
const fs = require('fs');
const path = require('path');
const { Worker, MessageChannel, receiveMessageOnPort, parentPort, workerData } = require('worker_threads');
const patch = path.dirname(__dirname);
const daemon = path.join(patch, 'patchd.js');
const recovery = path.join(patch, 'recovery.js');
let worker, serviceFixture, release;

// The fixture helpers inspect files immediately after a hook returns.
// Only this test thread waits. The worker runs the asynchronous hook.
function hook(command, env, timeout, fixture) {
    // Node keys require.cache by real path, even under a symlinked temp directory.
    const root = command.release ? fs.realpathSync(command.release) : patch;
    if (worker && (serviceFixture !== fixture || release !== root)) {
        worker.terminate();
        worker = null;
    }
    if (!worker) {
        serviceFixture = fixture;
        release = root;
        worker = new Worker(__filename, { workerData: { fixture, root } });
        worker.unref();
    }
    const { port1, port2 } = new MessageChannel();
    const done = new Int32Array(new SharedArrayBuffer(4));
    try {
        worker.postMessage({ command, env, done, port: port2 }, [port2]);
        if (Atomics.wait(done, 0, 0, timeout) === 'timed-out') {
            worker.terminate();
            worker = null;
            const label = command.boot ? 'boot ' + command.boot : command.plan ? command.plan + ' plan' : command;
            throw Error('Timed out running ' + label);
        }
        const { message } = receiveMessageOnPort(port1);
        if (message.status) worker = null;
        if (message.error) throw Error(message.error);
        return message;
    } finally { port1.close(); }
}

// The two systemctl fixtures have fixed show responses apart from the
// simulated PIDs. Learn each response from the shell script itself. Only
// show is read-only, and the fixture's call log is part of the assertions.
function service(fixture) {
    const { execFile, execFileSync } = cp;
    const answers = new Map();
    function show(args, timeout) {
        const proc = process.env.WOC_PROC;
        const dir = path.dirname(proc);
        const car = fixture === 'carplay';
        const state = car ? fs.existsSync(path.join(proc, '4242')) :
            fs.readFileSync(path.join(dir, 'aapd.pid'), 'utf8');
        const bin = process.env.PATH.split(path.delimiter)[0];
        const key = JSON.stringify([args, state, fs.readFileSync(path.join(bin, 'systemctl'), 'utf8')]);
        if (!answers.has(key)) {
            answers.set(key, execFileSync('systemctl', args, { timeout, encoding: 'utf8' }));
        } else {
            fs.appendFileSync(path.join(dir, car ? 'systemctl.calls' : 'calls'), 'systemctl ' + args.join(' ') + '\n');
        }
        return answers.get(key);
    }
    function reads(file, args) {
        return file === 'systemctl' && Array.isArray(args) && args[0] === 'show' &&
            ['carplay.service', 'aapd.service'].includes(args[1]);
    }
    cp.execFileSync = function (file, args, opts) {
        if (reads(file, args)) return show(args, opts.timeout);
        return execFileSync.apply(this, arguments);
    };
    cp.execFile = function (file, args, opts, cb) {
        if (!reads(file, args)) return execFile.apply(this, arguments);
        const out = show(args, opts.timeout);
        setImmediate(() => cb(null, out, ''));
    };
}

// These modules depend only on their arguments. The rest bind paths,
// deadlines or mutable service state at load time.
const shared = new Set(['aapd_conf', 'elf', 'x86_flow', 'aapd_locate', 'carplay_locate',
    'cinemo_view_locate', 'cinemo_layouts_locate', 'cinemo_aa_layouts_locate']
    .map(name => path.join(patch, name + '.js')));

function serve() {
    const cli = require('./fast_cli.js');
    const { fixture, root } = workerData;
    cli.install(true, false, root);
    if (fixture) service(fixture);
    const scripts = new Map();

    parentPort.on('message', ({ command, env, done, port }) => {
        const timers = [];
        function schedule(...args) {
            const timer = setTimeout(...args);
            timers.push(timer);
            return timer;
        }
        // The parent blocks on Atomics.wait, so a worker error event alone
        // cannot wake it. Report the exception before discarding the worker.
        function fail(error) {
            reply({ status: 1, error: error && error.stack || String(error) });
            process.exit(1);
        }
        function reply(message) {
            process.removeListener('uncaughtException', fail);
            timers.forEach(clearTimeout);
            port.postMessage(message);
            port.close();
            Atomics.store(done, 0, 1);
            Atomics.notify(done, 0);
        }
        try {
            for (const file of Object.keys(require.cache)) {
                if (path.dirname(file) === root && !shared.has(file)) delete require.cache[file];
            }
            for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key];
            Object.assign(process.env, env);
            process.once('uncaughtException', fail);
            if (command.restore) {
                const rec = require(path.join(root, 'recovery.js'));
                rec.restoreTarget(rec.TARGETS[command.restore], false, 3, (err, result) => {
                    reply({ restore: err ? 'error ' + err.message : 'ok ' + (result || '') });
                });
                return;
            }
            if (command.plan) {
                require(path.join(root, 'inmem.js')).makePlan(command.plan, command.args, 60000, err => {
                    reply({ plan: err ? 'ERR ' + err.message : 'OK' });
                });
                return;
            }
            const script = command.boot ? recovery : daemon;
            if (!scripts.has(script)) scripts.set(script, require('vm').compileFunction(
                fs.readFileSync(script, 'utf8').replace(/^#!.*/, ''),
                ['process', 'require', 'module', '__dirname', '__filename', 'setTimeout'], { filename: script }));
            const result = { stdout: '', stderr: '' };
            const signals = new (require('events').EventEmitter)();
            const proc = Object.create(process, {
                argv: { value: [process.execPath, script, ...(command.boot ? ['boot', command.boot] : [command])] },
                on: { value: signals.on.bind(signals) },
                stdout: { value: { write(s) { result.stdout += s; return true; } } },
                stderr: { value: { write(s) { result.stderr += s; return true; } } },
                exit: { value(status) {
                    reply({ ...result, status });
                    // A refusal relies on exit to stop before the remount lock.
                    // End this worker so no failed hook can continue or be reused.
                    if (status) process.exit(status);
                } }
            });
            const load = require('module').createRequire(script);
            load.main = { exports: {} };
            scripts.get(script)(proc, load, load.main, patch, script, schedule);
        } catch (e) { fail(e); }
    });
}

if (require.main === module && parentPort) serve();
module.exports = hook;
