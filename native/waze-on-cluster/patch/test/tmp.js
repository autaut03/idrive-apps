// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu
'use strict';
/* The temporary files and child processes of one test run.
 *
 * dir() makes a new folder, <n>, inside the run's own folder,
 * woc-test-XXXXXX in the system's temporary directory (TMPDIR), made on first
 * use. Every child process started with child_process.spawn is recorded.
 *
 * When the process exits or throws, the recorded children still running are
 * killed and the run's folder is removed. A detached watcher does the same
 * once the process is gone any other way (SIGINT, SIGTERM, SIGKILL), also
 * while it is blocked in a synchronous call, where a signal handler would
 * not run: signals keep their default action.
 */
var fs = require('fs');
var os = require('os');
var path = require('path');
var cp = require('child_process');

var spawn = cp.spawn;
var top = null;
var children = new Set();

// Only the parent holds the write end, so even SIGKILL delivers EOF.
var WATCHER = `
    read -r unused
    if [ -f "$1/.pids" ]; then
        while IFS= read -r pid; do
            case "$pid" in ''|0*|*[!0-9]*) continue ;; esac
            kill -KILL "$pid" 2>/dev/null || :
        done < "$1/.pids"
    fi
    if [ -d "$1" ]; then exec /bin/rm -rf -- "$1"; fi
`;

function savePids() {
    var list = [];
    children.forEach(function (c) { list.push(c.pid); });
    var file = path.join(root(), '.pids');
    fs.writeFileSync(file + '.new', list.join('\n') + '\n');
    fs.renameSync(file + '.new', file);
}

function cleanup() {
    children.forEach(function (c) { try { c.kill('SIGKILL'); } catch (e) {} });
    children.clear();
    if (top) { try { cp.execFileSync('rm', ['-rf', top]); } catch (e) {} top = null; }
}

function root() {
    if (!top) {
        top = fs.mkdtempSync(path.join(os.tmpdir(), 'woc-test-'));
        var watcher = spawn('/bin/sh', ['-c', WATCHER, 'woc-cleanup', top],
            { detached: true, stdio: ['pipe', 'ignore', 'ignore'] });
        watcher.stdin.unref();
        watcher.unref();
    }
    return top;
}

/* Numbered: sockets go in these folders, and a socket's path has to fit in
 * 104 bytes, macOS's limit. */
var made = 0;
function dir() {
    var d = path.join(root(), String(++made));
    fs.mkdirSync(d);
    return d;
}

cp.spawn = function () {
    var c = spawn.apply(this, arguments);
    // Failed spawns can have a handle but no process to signal.
    if (!c.pid) return c;
    children.add(c);
    c.once('exit', function () { children.delete(c); savePids(); });
    savePids();
    return c;
};

process.on('exit', cleanup);

module.exports = { dir: dir, root: root };
