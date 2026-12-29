// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu
'use strict';

// Local developer shortcut. Only test-fast reads previous passes. The host build
// always runs. No cached code or test output.
//
// A Node target's pass is keyed by the toolchain, the environment, the
// test drivers, the component's file list and the content of every
// checkout path its processes resolved, opened or passed to a child. A
// target with a process the preload cannot follow depends on every
// component file outside daemon/ and the other tests.
const cp = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { statSync } = fs;

const TOP = path.resolve(__dirname, '../../../..');
const COMPONENT = path.resolve(__dirname, '../..');
const DRIVERS = ['Makefile', 'patch/test/incremental.js', 'patch/test/history.js', 'patch/test/reuse_scan.js',
    'patch/test/fast_cli.js'].map(rel => path.join(COMPONENT, rel));
const FIXTURES = ['CARPLAY_BIN', 'CARPLAY_BINS', 'CARPLAY8_BIN', 'AAPD_BIN', 'AAPD_BINS', 'AAPD_CONF',
    'CINEMO_CP_LIB', 'CINEMO_CP_LIBS', 'CINEMO_AA_LIB', 'CINEMO_AA_LIBS'];
// A stored scan depends on the locators, what they require, the release
// tags and the scan format.
const LOCATORS = /^patch\/[^/]+_locate\.js$|^patch\/test\/reuse_scan\.js$/;

function sha(...values) {
    const hash = crypto.createHash('sha256');
    for (const value of values) hash.update(Buffer.byteLength(value) + ':').update(value);
    return hash.digest('hex');
}

// Release trees and git objects are fixed by the release tags in the key.
function inside(abs) {
    return abs.startsWith(TOP + path.sep) && !abs.split(path.sep).includes('.git');
}

function stamp(file) {
    try {
        const s = statSync(file, { bigint: true });
        return [s.mode, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':');
    } catch (e) {
        if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return 'missing';
        throw e;
    }
}

function trace() {
    const env = process.env;
    const { appendFileSync, existsSync, mkdirSync } = fs;
    const root = !env.WOC_TRACE_TARGET;
    if (root) {
        const [, main = '', part, n = ''] = process.argv;
        env.WOC_TRACE_TARGET = 'node-' + path.basename(main, '_test.js') +
            (part === '--part' ? '.' + n.split('/')[0] : part ? '.' + part : '');
    }
    const dir = path.join(env.WOC_TRACE, env.WOC_TRACE_TARGET);
    const out = path.join(dir, process.pid + '-' + crypto.randomBytes(6).toString('hex'));
    const seen = new Set();
    // Written before the access it describes, so a killed process loses nothing.
    const note = line => {
        if (!seen.size) mkdirSync(dir, { recursive: true });
        appendFileSync(out, line + '\n');
    };
    const mark = (value, cwd = process.cwd()) => {
        if (value instanceof URL) value = value.protocol === 'file:' ? require('url').fileURLToPath(value) : '';
        else if (Buffer.isBuffer(value)) value = value.toString();
        if (typeof value !== 'string' || !value || value.length > 4096 || /[\0\n\t]/.test(value)) return;
        const abs = path.resolve(cwd, value);
        if (!inside(abs) || seen.has(abs)) return;
        note(stamp(abs) + '\t' + abs);
        seen.add(abs);
    };
    const words = (value, cwd) => {
        for (const word of String(value).split(/[\s'"`;|&()<>=:,]+/)) {
            if (word.includes('/') || (word && existsSync(path.join(cwd, word)))) mark(word, cwd);
        }
    };
    // Environment values name files, like WOC_WATCHER, or folders a process works in.
    const named = values => {
        for (const value of values) {
            for (const word of String(value).split(/[\s'"`;|&()<>=:,]+/)) {
                if (!path.isAbsolute(word) || !inside(path.resolve(word))) continue;
                const s = statSync(word, { throwIfNoEntry: false });
                if (!(s && s.isDirectory())) mark(word);
            }
        }
    };
    const child = (file, args, opts) => {
        const cwd = path.resolve(String((opts && opts.cwd) || '.'));
        const childEnv = (opts && opts.env) || env;
        for (const arg of [file].concat(args || [])) words(arg, cwd);
        named(Object.values(childEnv));
        if (childEnv.WOC_TRACE !== env.WOC_TRACE || childEnv.WOC_TRACE_TARGET !== env.WOC_TRACE_TARGET ||
            !String(childEnv.NODE_OPTIONS).includes(__filename)) note('!\t' + file);
    };

    const two = /^(copyFile|cp|rename|link|symlink)(Sync)?$/;
    for (const api of [fs, fs.promises]) {
        for (const name of Object.keys(api)) {
            const f = name !== 'promises' && /^[a-z]/.test(name) && api[name];
            if (typeof f !== 'function') continue;
            const wrapped = function (...args) {
                mark(args[0]);
                if (two.test(name)) mark(args[1]);
                return f.apply(this, args);
            };
            Object.defineProperties(wrapped, Object.getOwnPropertyDescriptors(f));
            api[name] = wrapped;
        }
    }
    const Module = require('module');
    const resolve = Module._resolveFilename;
    Module._resolveFilename = function () {
        const file = resolve.apply(this, arguments);
        if (path.isAbsolute(file)) mark(file);
        return file;
    };

    const spawn = cp.ChildProcess.prototype.spawn;
    cp.ChildProcess.prototype.spawn = function (options) {
        const childEnv = {};
        for (const pair of options.envPairs || []) {
            const at = pair.indexOf('=');
            childEnv[pair.slice(0, at)] = pair.slice(at + 1);
        }
        child(options.file, options.args, { cwd: options.cwd, env: childEnv });
        return spawn.call(this, options);
    };
    for (const name of ['spawnSync', 'execFileSync', 'execSync']) {
        const f = cp[name];
        cp[name] = function (file, args, opts) {
            if (name === 'execSync') child('/bin/sh', [file], args);
            else if (Array.isArray(args)) child(file, args, opts);
            else child(file, [], args);
            return f.apply(this, arguments);
        };
    }
    const threads = require('worker_threads');
    threads.Worker = class extends threads.Worker {
        constructor(file, opts) {
            const workerEnv = opts && opts.env;
            if (workerEnv && workerEnv !== threads.SHARE_ENV && workerEnv.WOC_TRACE_TARGET !== env.WOC_TRACE_TARGET) {
                note('!\tworker');
            }
            super(file, opts);
        }
    };
    if (root) {
        mark(process.argv[1] || '');
        named(Object.values(env));
    }
}

// Loaded with --require: no main module yet.
if (process.env.WOC_TRACE && !require.main) trace();

function git(...args) {
    return cp.execFileSync('git', args, { cwd: COMPONENT, encoding: 'utf8' }).trim();
}

function privateDir(dir) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const s = fs.lstatSync(dir);
    return s.isDirectory() && s.uid === process.getuid() && !(s.mode & 0o077) ? dir : null;
}

// Null when the path changed while it was read.
function digest(file) {
    const before = stamp(file);
    let body = '';
    if (before !== 'missing') body = fs.statSync(file).isDirectory() ? fs.readdirSync(file).sort().join('/') : fs.readFileSync(file);
    const after = stamp(file);
    return { stamp: after, hash: before === after ? before.split(':')[0] + ':' + sha(body) : null };
}

function walk(name) {
    if (!fs.statSync(name).isDirectory()) return [name];
    return fs.readdirSync(name).sort().flatMap(child => walk(path.join(name, child)));
}

function writeAtomic(file, data) {
    const temp = file + '.' + process.pid + '.' + crypto.randomBytes(6).toString('hex');
    fs.writeFileSync(temp, data);
    fs.renameSync(temp, file);
}

// Shell startup can prepend a directory that is already on PATH.
// Preserve precedence, relative entries and empty (current directory) entries.
function searchPath() {
    const entries = (process.env.PATH || '').split(path.delimiter);
    return entries.filter((d, i) => !path.isAbsolute(d) || entries.indexOf(d) === i).join(path.delimiter);
}

function state() {
    const memo = new Map();
    // Each content is read at most once while its stamp holds.
    const known = abs => {
        const last = memo.get(abs);
        if (last && last.stamp === stamp(abs)) return last;
        const fresh = digest(abs);
        memo.set(abs, fresh);
        return fresh;
    };
    const tracked = () => git('ls-files', '-co', '--exclude-standard', '-z').split('\0')
        .filter(rel => rel && !rel.startsWith('daemon/') && !/^patch\/test\/[^/]+_test\.js$/.test(rel)).sort();
    // Daemon sources reach tests only as the binaries WATCHER_ENV names.
    const shared = tracked();
    const planned = new Map(shared.map(rel => [path.join(COMPONENT, rel), stamp(path.join(COMPONENT, rel))]));
    const tags = git('for-each-ref', '--format=%(refname) %(objectname)', 'refs/tags/waze-on-cluster@*');
    const content = abs => known(abs).hash || crypto.randomUUID();
    const common = () => {
        const parts = [os.platform(), os.release(), os.arch(), JSON.stringify(process.versions), git('--version'), tags];
        parts.push(searchPath());
        for (const name of ['LANG', 'LC_ALL', 'TZ', 'NODE_OPTIONS', 'NODE_PATH']) parts.push(process.env[name] || '');
        for (const name of FIXTURES) {
            parts.push(name);
            for (const fixture of (process.env[name] || '').split(':').filter(Boolean)) {
                for (const file of walk(fixture)) parts.push(file, content(path.resolve(file)));
            }
        }
        for (const file of DRIVERS) parts.push(path.relative(COMPONENT, file), content(file));
        parts.push(tracked().join('\0'));
        for (const rel of shared) parts.push(planned.get(path.join(COMPONENT, rel)).split(':')[0]);
        return sha(...parts);
    };
    const locators = new Set();
    const visit = abs => {
        if (locators.has(abs) || !fs.existsSync(abs)) return;
        locators.add(abs);
        for (const [, id] of fs.readFileSync(abs, 'utf8').matchAll(/require\('(\.\.?\/[^']+)'\)/g)) {
            visit(path.resolve(path.dirname(abs), id.endsWith('.js') ? id : id + '.js'));
        }
    };
    shared.filter(rel => LOCATORS.test(rel)).forEach(rel => visit(path.join(COMPONENT, rel)));
    const scope = () => sha(JSON.stringify(process.versions), tags, ...[...locators].sort().flatMap(abs => [path.relative(COMPONENT, abs), content(abs)]));
    const scopeStamps = () => [...locators].map(stamp).join('\n');
    return { known, common, scope, scopeStamps, shared, planned };
}

// rels: TOP-relative paths, each with the stamps its processes saw, or
// null for content as it is now. Null when a path cannot be verified.
function keyOf(st, prefix, rels, seen) {
    const parts = [prefix];
    for (const rel of rels) {
        const abs = path.resolve(TOP, rel);
        const now = inside(abs) && st.known(abs);
        const stamps = seen && seen.get(rel);
        if (!now || !now.hash || (stamps && (stamps.size !== 1 || !stamps.has(now.stamp)))) return null;
        parts.push(rel, now.hash);
    }
    return sha(...parts);
}

function readTrace(dir) {
    let names;
    try { names = fs.readdirSync(dir); }
    catch (e) { if (e.code === 'ENOENT') return null; throw e; }
    const seen = new Map();
    let complete = true;
    for (const name of names) {
        for (const line of fs.readFileSync(path.join(dir, name), 'utf8').split('\n')) {
            const [first, abs] = line.split('\t');
            if (first === '!') complete = false;
            else if (abs) {
                const rel = path.relative(TOP, abs);
                if (!seen.has(rel)) seen.set(rel, new Set());
                seen.get(rel).add(first);
            }
        }
    }
    return { seen, complete };
}

// Scan files are immutable once renamed into place.
function share(from, to) {
    const have = new Set(fs.readdirSync(to));
    for (const name of fs.readdirSync(from)) {
        if (have.has(name) || !/^[\w-]+$/.test(name)) continue;
        try { fs.linkSync(path.join(from, name), path.join(to, name)); }
        catch (e) {
            if (e.code === 'EEXIST') continue;
            if (e.code !== 'EXDEV') throw e;
            writeAtomic(path.join(to, name), fs.readFileSync(path.join(from, name)));
        }
    }
}

function plan(args, bin) {
    const targets = args.filter(a => a.startsWith('node-'));
    const env = process.env;
    if (!targets.length || env.CI || env.NODE_OPTIONS || env.NODE_PATH || env.TEST_ONLY || env.PATCHD_DLT_TEST_FAULT ||
        Object.keys(env).some(k => k.startsWith('WOC_')) || !inside(path.resolve(bin))) return { args };
    const gitDir = path.resolve(COMPONENT, git('rev-parse', '--git-common-dir'));
    const store = privateDir(path.join(gitDir, 'woc-test-results'));
    const compiled = privateDir(path.join(gitDir, 'woc-node-compile-cache'));
    if (!store || !compiled) return { args };
    const st = state();
    const common = st.common();
    const prefix = target => sha(common, target);
    const reusable = target => {
        const sets = path.join(store, 'sets', prefix(target));
        let names = [];
        try { names = fs.readdirSync(sets).filter(n => /^[0-9a-f]{64}$/.test(n)); }
        catch (e) { if (e.code !== 'ENOENT') throw e; }
        return names.some(name => {
            const rels = fs.readFileSync(path.join(sets, name), 'utf8').split('\n').filter(Boolean);
            const key = keyOf(st, prefix(target), rels);
            return key && fs.existsSync(path.join(store, 'pass', key));
        });
    };
    const reused = new Set(targets.filter(reusable));
    const native = path.resolve(bin) === path.resolve('build/cargo/host/release') &&
        require('./native_pass.js').plan(args, store, { sha, digest, walk, searchPath });
    const pending = args.filter(a => !reused.has(a) && !(native && native.reused.has(a)));
    console.log('Reusing ' + reused.size + ' of ' + targets.length + ' Node targets');
    const ran = targets.filter(t => !reused.has(t));
    if (!ran.length) return { args: pending, native, env: { NODE_COMPILE_CACHE: compiled } };

    const tmp = require('./tmp.js');
    const scans = tmp.dir();
    const scopeStamps = st.scopeStamps();
    const sharedScans = privateDir(path.join(gitDir, 'woc-test-scans', st.scope()));
    if (sharedScans) share(sharedScans, scans);
    const passes = tmp.dir();
    const traces = tmp.dir();
    const preload = file => '--require=' + JSON.stringify(path.join(__dirname, file));
    return {
        args: pending, native,
        env: {
            NODE_COMPILE_CACHE: compiled, WOC_PASSES: passes, WOC_SCANS: scans, WOC_TRACE: traces,
            NODE_OPTIONS: preload('incremental.js') + ' ' + preload('reuse_scan.js')
        },
        save() {
            if (st.common() !== common) return;
            if (sharedScans && st.scopeStamps() === scopeStamps) share(scans, sharedScans);
            for (const target of ran) {
                const traced = fs.existsSync(path.join(passes, target)) && readTrace(path.join(traces, target));
                if (!traced) continue;
                const { seen } = traced;
                if (!traced.complete) {
                    for (const [abs, was] of st.planned) {
                        const rel = path.relative(TOP, abs);
                        if (!seen.has(rel)) seen.set(rel, new Set([was]));
                    }
                }
                const rels = [...seen.keys()].sort();
                const key = keyOf(st, prefix(target), rels, seen);
                if (!key) continue;
                const sets = path.join(store, 'sets', prefix(target));
                fs.mkdirSync(sets, { recursive: true, mode: 0o700 });
                fs.mkdirSync(path.join(store, 'pass'), { recursive: true, mode: 0o700 });
                writeAtomic(path.join(sets, sha(...rels)), rels.join('\n') + '\n');
                fs.writeFileSync(path.join(store, 'pass', key), '');
            }
        }
    };
}

module.exports = { plan };
