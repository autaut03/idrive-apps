// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu
'use strict';

const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const tags = require('./release_tags.js');
const tmp = require('./tmp.js');

const prefix = 'waze-on-cluster@';
const base = 'native/waze-on-cluster/';
const files = ['systemd/waze-on-cluster-capture.service', 'systemd/waze-on-cluster-patchd.service',
    'patch/patchd.js', 'patch/dlt_capture.js'];

// The latest release no longer writes either on-disk format. These
// two patchers produce the files that recovery still has to restore.
const earlier = require('./earlier_patcher.js');
const writers = [earlier.TAG, earlier.AA_TAG].map(tag => tag.slice(prefix.length));

function batch(specs) {
    const data = cp.execFileSync('git', ['cat-file', '--batch'], {
        cwd: tags.REPO, input: specs.join('\n') + '\n', maxBuffer: 64 << 20
    });
    let pos = 0;
    return specs.map(spec => {
        const end = data.indexOf(10, pos);
        const header = data.toString('utf8', pos, end);
        pos = end + 1;
        if (header === spec + ' missing') return null;
        const match = /^\w+ blob (\d+)$/.exec(header);
        if (!match || data[pos + Number(match[1])] !== 10) throw Error('Bad git response for ' + spec);
        const text = data.toString('utf8', pos, pos + Number(match[1]));
        pos += Number(match[1]) + 1;
        return text;
    });
}

function versionsAtHand() {
    let list = tags.list();
    if (!list) return null;
    if (!list.includes(prefix + '0.5.0')) {
        const error = tags.fetch(prefix + '*');
        if (error) throw Error(error);
        list = tags.list();
    }
    const versions = list.map(t => t.slice(prefix.length)).filter(v => /^\d+\.\d+\.\d+$/.test(v))
        .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
    for (const v of writers.concat('0.14.6')) {
        if (!versions.includes(v)) throw Error('Missing ' + prefix + v + '. Fetch the release tags.');
    }
    return versions;
}

// Git's patch tree ID changes on every path, mode or content change.
// Publish complete directories atomically so concurrent worktrees never
// run a partially extracted release. Tests write only to their own worlds.
function releaseDirs(selected) {
    const git = (...args) => cp.execFileSync('git', args, { cwd: tags.REPO, encoding: 'utf8' }).trim();
    const cache = process.env.CI ? tmp.dir() :
        path.resolve(tags.REPO, git('rev-parse', '--git-common-dir'), 'woc-release-trees');
    fs.mkdirSync(cache, { recursive: true, mode: 0o700 });
    const input = selected.map(v => prefix + v + ':' + base + 'patch').join('\n') + '\n';
    const trees = cp.execFileSync('git', ['cat-file', '--batch-check'], {
        cwd: tags.REPO, encoding: 'utf8', input
    }).split('\n');
    const dirs = {};
    selected.forEach((v, i) => {
        const match = /^([a-f0-9]+) tree /.exec(trees[i]);
        if (!match) throw Error('Missing patch tree for ' + prefix + v);
        const dir = path.join(cache, match[1]);
        dirs[v] = dir;
        if (fs.existsSync(dir)) return;
        const staging = fs.mkdtempSync(path.join(cache, '.prepare-'));
        try {
            const archive = cp.execFileSync('git', ['archive', match[1], '.', ':(exclude)test'],
                { cwd: tags.REPO, maxBuffer: 64 << 20 });
            cp.execFileSync('tar', ['-x', '-C', staging], { input: archive });
            try { fs.renameSync(staging, dir); }
            catch (e) { if (!['EEXIST', 'ENOTEMPTY'].includes(e.code)) throw e; }
        } finally {
            fs.rmSync(staging, { recursive: true, force: true });
        }
    });
    return dirs;
}

function prepare(all, versions = versionsAtHand()) {
    if (!versions) return null;
    const selected = all ? versions : [versions.at(-1)];
    const dirs = releaseDirs(all ? versions : selected.concat(writers));
    if (!all) return { selected, dirs, old: [], all };
    const old = versions.slice(0, versions.indexOf('0.14.6'));
    const specs = old.flatMap(v => files.map(f => prefix + v + ':' + base + f));
    // Keep repeated file bodies out of the manifest read by every worker.
    const blobs = {};
    const refs = {};
    batch(specs).forEach((text, i) => {
        if (text === null) throw Error('Missing ' + specs[i]);
        const key = require('crypto').createHash('sha256').update(text).digest('hex');
        blobs[key] = text;
        refs[specs[i]] = key;
    });
    return { selected, dirs, old, refs, blobs, all };
}

let manifest;
function read() {
    if (manifest) return manifest;
    if (process.env.WOC_HISTORY) return manifest = JSON.parse(fs.readFileSync(process.env.WOC_HISTORY, 'utf8'));
    // Make exports command-line variables to individually selected targets.
    const mode = process.env.HISTORY || 'latest';
    if (!['latest', 'all'].includes(mode)) throw Error('Unknown history mode: ' + mode);
    manifest = prepare(mode === 'all');
    return manifest;
}

if (require.main === module) {
    const [mode, bin, make, ...args] = process.argv.slice(2);
    const versions = versionsAtHand();
    if (!['all', 'latest', 'fast'].includes(mode)) throw Error('Unknown history mode: ' + mode);
    const plan = versions && mode === 'fast' ? require('./incremental.js').plan(args, bin) : { args };
    const env = { ...process.env, NODE_COMPILE_CACHE: tmp.dir(), ...plan.env };
    // Each fresh suite starts empty. No test passes or scans cross runs.
    if (mode === 'latest' && !env.NODE_OPTIONS && !env.WOC_SCANS && !env.TEST_ONLY &&
        plan.args.includes('run-daemon-tests') && !env.WOC_REAL_CLI) {
        env.WOC_SCANS = tmp.dir();
        env.NODE_OPTIONS = '--require=' + JSON.stringify(path.join(__dirname, 'reuse_scan.js'));
    }
    if (versions && plan.args.some(a => a.startsWith('node-rollback.'))) {
        // Node 24 can block joining the baseline compiler on worker shutdown.
        if (process.versions.node.startsWith('24.')) env.ROLLBACK_NODE_FLAGS = '--no-concurrent-sparkplug';
        const history = prepare(mode === 'all', versions);
        env.WOC_HISTORY = path.join(tmp.dir(), 'history.json');
        fs.writeFileSync(env.WOC_HISTORY, JSON.stringify(history));
        console.log('Rollback releases (' + mode + '): ' + history.selected.join(' '));
    }
    // With no goals Make would fall back to its default (the full suite).
    if (!plan.args.some(a => a.startsWith('node-') || a.startsWith('run-') || a === 'test-daemon')) process.exit(0);
    const result = cp.spawnSync(make, plan.args, { stdio: 'inherit', env });
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
    if (plan.save) plan.save();
    if (!process.exitCode && plan.native) plan.native.save();
}

module.exports = { read, batch };
