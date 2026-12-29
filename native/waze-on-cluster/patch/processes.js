// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu
'use strict';
/* processes — which app or service each process is, its CPU and its memory:
 * for the journal keeper's load line (journal_keep.js) and Save logs'
 * processes.txt (logs_extra.js).
 *
 * Every app of the head unit runs as "node" in one service, each under a
 * uid of its own: the deploy tool's state.json, which anyone may read, names
 * the uid of each app it installed. Any other process is named by its
 * systemd unit.
 *
 * Node 8 on the unit. No dependencies.
 */
var fs = require('fs');

var PIDS_MAX = 4096;
var CLK_TCK = 100;
var PAGE = 4096;
var MIB = 1024 * 1024;
var CMD_MAX = 160;

function text(file) { try { return fs.readFileSync(file, 'latin1'); } catch (e) { return ''; } }

function readSmall(file, buf) {
    var fd = fs.openSync(file, 'r');
    try { return buf.toString('latin1', 0, fs.readSync(fd, buf, 0, buf.length, 0)); } finally { fs.closeSync(fd); }
}

function printable(s) { return s.replace(/[^\x21-\x7e]/g, '_'); }

/* Every process under proc by pid and start time, which tells a pid used
 * again apart, and how many are in D state. Throws when proc cannot be
 * read. */
function sample(proc) {
    var names = fs.readdirSync(proc), buf = Buffer.alloc(1024), procs = {}, d = 0, n = 0;
    for (var i = 0; i < names.length && n < PIDS_MAX; i++) {
        if (!/^\d+$/.test(names[i])) continue;
        var s;
        try { s = readSmall(proc + '/' + names[i] + '/stat', buf); } catch (e) { continue; }
        var open = s.indexOf('('), close = s.lastIndexOf(')');
        if (open < 0 || close < open) continue;
        /* the fields after the name: [0] state, [11] utime, [12] stime,
         * [17] threads, [19] starttime, [21] resident pages */
        var f = s.slice(close + 2).split(' ', 22);
        n++;
        if (f[0] === 'D') d++;
        procs[names[i] + '/' + f[19]] = { name: printable(s.slice(open + 1, close)), pid: names[i], state: f[0],
            ticks: Number(f[11]) + Number(f[12]), threads: f[17], rss: (Number(f[21]) || 0) * PAGE };
    }
    return { procs: procs, d: d };
}

/* cur's processes with their CPU since prev, secs before, in percent of
 * one CPU, the busiest first, then the largest. */
function usage(prev, cur, secs) {
    return Object.keys(cur.procs).map(function (k) {
        var p = cur.procs[k], was = prev.procs[k];
        return Object.assign({ cpu: (p.ticks - (was ? was.ticks : 0)) / CLK_TCK / secs * 100 }, p);
    }).sort(function (a, b) { return b.cpu - a.cpu || b.rss - a.rss; });
}

/* { uid: app id } of the apps the deploy tool installed; {} without its
 * state.json. */
function appNames(file) {
    var out = {}, apps;
    try { apps = JSON.parse(fs.readFileSync(file, 'utf8')).apps; } catch (e) { return out; }
    Object.keys(apps || {}).forEach(function (id) { if (apps[id] && apps[id].uid > 0) out[apps[id].uid] = printable(id); });
    return out;
}

/* A process's uid, and the app or the systemd unit (without ".service") it
 * belongs to; '' for one in no unit, as the kernel's threads. */
function owner(proc, pid, apps) {
    var uid = (/^Uid:\s+(\d+)/m.exec(text(proc + '/' + pid + '/status')) || [])[1] || '';
    var unit = /^(?:\d+:name=systemd|0:):.*\/([^\/\n]+)\.(?:service|scope)(?:\/|$)/m.exec(text(proc + '/' + pid + '/cgroup'));
    return { uid: uid, name: apps[uid] || (unit ? printable(unit[1]) : '') };
}

/* "node(robertn_store)[2344] 12.0% 96M": the owner only where it says more
 * than the process's name. */
function brief(p, own) {
    return p.name + (own && own !== p.name ? '(' + own + ')' : '') + '[' + p.pid + '] ' + p.cpu.toFixed(1) + '% ' + Math.round(p.rss / MIB) + 'M';
}

function pad(s, n) { s = String(s); return ' '.repeat(Math.max(0, n - s.length)) + s; }

/* processes.txt to cb(text): the unit's load and memory, and every process
 * with its CPU over ms; a kernel thread only when it used CPU. */
function table(o, cb) {
    var proc = o.proc, before, t0 = process.hrtime();
    try { before = sample(proc); } catch (e) { return cb('(' + (e.code || e.message) + ')\n'); }
    setTimeout(function () {
        var cur, t = process.hrtime(t0), secs = t[0] + t[1] / 1e9;
        try { cur = sample(proc); } catch (e) { return cb('(' + (e.code || e.message) + ')\n'); }
        var apps = appNames(o.state), out = ['load ' + text(proc + '/loadavg').trim()];
        text(proc + '/meminfo').split('\n').forEach(function (l) { if (/^(Mem(Total|Free|Available)|Swap(Total|Free)):/.test(l)) out.push(l); });
        out.push('', 'CPU over ' + secs.toFixed(1) + ' s, 100% is one CPU', [pad('CPU%', 6), pad('RSS MiB', 8), pad('SWAP MiB', 8), pad('THR', 4), 'S', pad('UID', 6),
            pad('PID', 6), 'APP OR SERVICE: COMMAND'].join(' '));
        usage(before, cur, secs).forEach(function (p) {
            var cmd = text(proc + '/' + p.pid + '/cmdline').replace(/\0/g, ' ').trim();
            if (!cmd && p.cpu <= 0) return;
            var own = owner(proc, p.pid, apps), swap = /^VmSwap:\s+(\d+)/m.exec(text(proc + '/' + p.pid + '/status'));
            out.push([pad(p.cpu.toFixed(1), 6), pad((p.rss / MIB).toFixed(1), 8), pad(swap ? (swap[1] / 1024).toFixed(1) : '-', 8), pad(p.threads, 4), p.state,
                pad(own.uid, 6), pad(p.pid, 6), (own.name || '-') + ': ' + (cmd ? cmd.slice(0, CMD_MAX) : '[' + p.name + ']')].join(' '));
        });
        cb(out.join('\n') + '\n');
    }, o.ms);
}

module.exports = { sample: sample, usage: usage, appNames: appNames, owner: owner, brief: brief, table: table };
