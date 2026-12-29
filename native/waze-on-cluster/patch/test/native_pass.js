// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu
'use strict';

const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const os = require('os');

// Make builds the actual executables (including their header dependencies)
// before planning. Only execution of passing local checks can be skipped.
function plan(args, store, tools) {
    const { sha, digest, walk, searchPath } = tools;
    const env = process.env;
    const targets = args.filter(t => t === 'test-daemon' || t.startsWith('run-'));
    const flags = (env.MAKEFLAGS || '').split(' ')[0];
    if (!targets.length || !env.HOST_TEST_BINARIES || (!flags.startsWith('-') && /[niqt]/.test(flags)) ||
        targets.some(t => fs.existsSync(t)) ||
        Object.keys(env).some(k => /^(?:LD_|DYLD_|RUSTFLAGS|RUSTDOC|RUSTC|CARGO_(?!HOME$)|CLIPPY_|RUST_TEST_)/.test(k)))
        return null;

    const binaries = env.HOST_TEST_BINARIES.trim().split(/\s+/);
    const kit = 'build/kit/host';
    const runtime = [os.platform(), os.release(), os.version(), os.arch(), process.version, searchPath(),
        env.LANG, env.LC_ALL, env.TZ, env.HOST_TEST_TOOLS, process.getuid(), process.umask()];
    // System libraries can change without a relink or a kernel update.
    function libraries() {
        if (process.platform !== 'linux') return [];
        const maps = fs.readFileSync('/proc/self/maps', 'utf8');
        return [...new Set(maps.match(/\/[^\s]+\.so(?:\.[\d.]+)?$/gm))].sort();
    }
    function version(file, args) {
        return cp.execFileSync(file, args, { cwd: 'daemon', encoding: 'utf8' });
    }
    const cargoHome = env.CARGO_HOME || path.join(os.homedir(), '.cargo');
    const config = [path.resolve(cargoHome)];
    for (let d = path.resolve('daemon'); ; d = path.dirname(d)) {
        config.push(path.join(d, '.cargo'));
        if (d === path.dirname(d)) break;
    }
    function daemonInputs() {
        // Cargo also discovers integration tests, examples and build scripts
        // outside src/. Its local build output is never a source input.
        return fs.readdirSync('daemon').sort().filter(f => f !== 'target')
            .flatMap(f => walk(path.join('daemon', f)));
    }
    function keys() {
        const memo = new Map();
        function inputs(files) {
            const parts = [];
            for (const file of files) {
                if (!memo.has(file)) {
                    const d = digest(file);
                    if (!d.hash || d.stamp === 'missing') throw Error('unstable input ' + file);
                    memo.set(file, d.hash);
                }
                parts.push(file, memo.get(file));
            }
            return sha(...parts);
        }
        const common = sha(JSON.stringify(runtime), inputs(['Makefile', 'patch/test/native_pass.js', 'patch/test/incremental.js', ...libraries()]));
        const cpp = sha(common, inputs(['waze-on-cluster.conf', ...walk('test/data'), ...walk('fonts')]));
        const result = new Map();
        for (const target of targets) {
            let key;
            if (target === 'test-daemon') {
                const configs = config.flatMap(dir => ['config.toml', 'config'].map(f => path.join(dir, f)));
                const clippy = config.slice(1).flatMap(dir => ['clippy.toml', '.clippy.toml'].map(f => path.join(dir, '..', f)));
                if (configs.concat(clippy).some(f => fs.existsSync(f))) continue;
                key = sha(common, version('cargo', ['-V']), version('rustc', ['-vV']), version('cargo', ['clippy', '-V']),
                    inputs(daemonInputs()),
                    inputs(['build/cargo/host/release/woc-recovery', 'build/cargo/host/release/woc-journal']));
            } else if (target === 'run-kit') {
                const files = fs.readdirSync(kit).filter(f => f.endsWith('_test')).sort().map(f => path.join(kit, f));
                if (!files.length) continue;
                key = sha(cpp, inputs(['../cluster-render/Makefile', 'test/kit.mk', ...files]));
            } else {
                const files = target === 'run-linux'
                    ? (env.HOST_LINUX_TESTS || '').split(/\s+/).filter(Boolean)
                    : binaries.filter(f => f === 'build/host/' + target.slice(4) + '_test');
                if (!files.length) continue;
                // keys_test reads the source tree at run time.
                if (target === 'run-keys') files.push(...walk('src'));
                key = sha(cpp, inputs(files));
            }
            result.set(target, path.join(store, 'native-' + sha(target, key)));
        }
        return result;
    }
    let before;
    try { before = keys(); } catch { return null; }
    const reused = new Set(targets.filter(t => before.has(t) && fs.existsSync(before.get(t))));
    console.log('Reusing ' + reused.size + ' of ' + targets.length + ' native targets');
    return {
        reused,
        save() {
            if (reused.size === before.size) return;
            let after;
            try { after = keys(); } catch { return; }
            for (const [t, file] of before) {
                if (!reused.has(t) && after.get(t) === file) fs.writeFileSync(file, '');
            }
        }
    };
}

module.exports = { plan };
