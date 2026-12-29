// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu
'use strict';
/* A test whose parts share no files, sockets or processes runs them side by
 * side, each in a process of its own:
 *
 *   var part = require('./part.js')(['first', 'second']);
 *   part.name     the part this process runs: 'first' here; in a child that
 *                 runs the test's file again for 'second', 'second'
 *   part.others   resolves to true once every other part's child has passed
 *                 (true at once in a child)
 *
 * The children write to this process's output and get their own folder
 * from tmp.js, which kills them if this process ends first; require tmp.js
 * before this.
 */
var cp = require('child_process');

module.exports = function part(names) {
    var mine = process.env.WOC_TEST_PART;
    if (mine) return { name: mine, others: Promise.resolve(true) };
    var runs = names.slice(1).map(function (name) {
        var c = cp.spawn(process.execPath, process.execArgv.concat([require.main.filename]).concat(process.argv.slice(2)),
            { env: Object.assign({}, process.env, { WOC_TEST_PART: name }), stdio: ['ignore', 'inherit', 'inherit'] });
        return new Promise(function (resolve) { c.on('exit', function (code) { resolve(code === 0); }); });
    });
    return { name: names[0], others: Promise.all(runs).then(function (r) { return r.every(Boolean); }) };
};
