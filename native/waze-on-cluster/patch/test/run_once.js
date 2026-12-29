// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu
/* Files every process of one test run makes alike, made once. Under
 * history.js (WOC_HISTORY names the run's manifest) the first process to
 * ask makes them beside the manifest and the others wait for them; one whose
 * maker is gone without them makes its own, as does a process on its own.
 *
 *   var dir = require('./run_once.js')(name, function (dir) { write the files in dir });
 *
 * The returned folder holds the files, for reading only. name is unique to
 * what the files are made from.
 */
'use strict';

var fs = require('fs');
var path = require('path');
var tmp = require('./tmp.js');

function pause(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }
function gone(lock) {
    try { process.kill(Number(fs.readFileSync(lock, 'utf8')), 0); return false; }
    catch (e) { return e.code === 'ESRCH'; }
}

module.exports = function (name, make) {
    function own() { var d = tmp.dir(); make(d); return d; }
    if (!process.env.WOC_HISTORY) return own();
    var done = path.join(path.dirname(process.env.WOC_HISTORY), name), lock = done + '.lock', mine = lock + '.' + process.pid;
    fs.writeFileSync(mine, String(process.pid));
    try {
        for (;;) {
            if (fs.existsSync(done)) return done;
            try { fs.linkSync(mine, lock); break; }
            catch (e) { if (e.code !== 'EEXIST') throw e; }
            if (gone(lock)) return own();
            pause(20);
        }
    } finally { fs.unlinkSync(mine); }
    try {
        /* A previous maker can publish and unlock between existsSync and linkSync. */
        if (fs.existsSync(done)) return done;
        var staging = fs.mkdtempSync(done + '.tmp-');
        try { make(staging); fs.renameSync(staging, done); }
        catch (e) { fs.rmSync(staging, { recursive: true, force: true }); throw e; }
    } finally { fs.unlinkSync(lock); }
    return done;
};
