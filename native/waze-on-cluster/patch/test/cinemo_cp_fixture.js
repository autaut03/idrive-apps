// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu
'use strict';

var fs = require('fs');
var crypto = require('crypto');
var REF_SHA = 'a4ead81b5c57b29e66079f12784d2ede363f220f99a836022112b05741e8508f';
function sha(b) { return crypto.createHash('sha256').update(b).digest('hex'); }

module.exports = function cinemoReference(ok, locate, hexFacts, KNOWN) {
    var SRC = process.env.CINEMO_CP_LIB || '';
    var others = (process.env.CINEMO_CP_LIBS || '').split(':').filter(Boolean);
    if (!fs.existsSync(SRC)) {
        process.stdout.write('SKIP: set CINEMO_CP_LIB to a copy of the unit\'s /usr/lib/cinemo/libNmeCarPlay.so (carplay 22.28.3)\n');
        process.exit(ok.fails ? 1 : 0);
    }
    var REF = fs.readFileSync(SRC);
    if (sha(REF) !== REF_SHA) { process.stdout.write('SKIP: CINEMO_CP_LIB is not carplay 22.28.3\'s libNmeCarPlay.so\n'); process.exit(ok.fails ? 1 : 0); }
    var ref = locate(REF);
    ok('the reference locates to the recorded facts', ref.ok && ref.buildId === '7eaabb0fd9fdb8450394dea0a9367f46a2de9c59' &&
       hexFacts(ref.facts) === hexFacts(KNOWN[ref.buildId]), (ref.reason || '') + ' ' + hexFacts(ref.facts));

    others.forEach(function (p) {
        var b = fs.readFileSync(p), r = locate(b);
        if (!KNOWN[r.buildId]) { process.stdout.write('note ' + p + ': build ' + r.buildId + ' (' + sha(b) + '): ' + (r.ok ? 'located ' + hexFacts(r.facts) : r.reason) + '\n'); return; }
        ok(p + ' (' + r.buildId + ') locates to its recorded facts', r.ok && hexFacts(r.facts) === hexFacts(KNOWN[r.buildId]), r.reason || hexFacts(r.facts));
    });

    function refused(name, mutate) {
        var b = Buffer.from(REF);
        mutate(b);
        var r = locate(b);
        ok(name + ': refused', !r.ok, 'located ' + hexFacts(r.facts));
    }
    return { REF, facts: ref.facts, refused };
};
