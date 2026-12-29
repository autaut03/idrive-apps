// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu
'use strict';
/* A carplay that reads its cluster display from carplay.conf (PATCH.md
 * "carplay.conf"), on the synthetic build of synthetic_carplay_conf.js: the
 * locator (the variant, the build's sink and geometry, no self-start, map
 * URL or ShowUI URL site; each mutation refused); carplay_patch.js plan,
 * overlay, status and verify (no redirect, the refusals,
 * the geometry CarPlay's Patch button gives it); patchd's reading of those
 * lines; inmem.js's record of the plan; and Android Auto refused on
 * iDrive 8. */
var assert = require('assert');
var fs = require('fs');
var path = require('path');
var cp = require('child_process');
var env = require('./head_unit_env.js');
var tmp = require('./tmp.js');
var S = require('./synthetic_carplay_conf.js');

var dir = tmp.dir();
Object.assign(process.env, {
    WOC_CARPLAY: path.join(dir, 'carplay'), WOC_STATE_DIR: path.join(dir, 'state'), WOC_PRELOAD_DIR: path.join(dir, 'run', 'woc-preload'),
    WOC_PRELOAD_LIB: path.join(dir, 'libwocpatch.so'), WOC_PASSWD: path.join(dir, 'passwd'),
});
fs.mkdirSync(path.join(dir, 'run'));
fs.writeFileSync(process.env.WOC_PRELOAD_LIB, '');
fs.writeFileSync(process.env.WOC_PASSWD, 'cia_13002:x:13002:13002::/:/bin/false\n');
var L = require('../carplay_locate.js');
var cpp = require('../carplay_patch.js');
var inmem = require('../inmem.js');
var patchd = require('../patchd.js');
var PATCHER = path.join(__dirname, '..', 'carplay_patch.js');

var passed = 0, failed = 0;
function check(name, fn) {
    try { fn(); passed++; console.log('ok   ' + name); } catch (e) { failed++; console.log('FAIL ' + name + '\n     ' + (e.stack || e)); }
}

require('./decisions.js')(patchd, check);

/* ---- the locator ---- */
var s = S.build(), loc = L.locate(s.buf);
check('a build reading carplay.conf: the variant found; sink and geometry the build\'s own; no self-start, map URL or ShowUI URL site', function () {
    assert(loc.ok && loc.config, loc.reason);
    assert.strictEqual(loc.variant.slot, s.at.slot);
    assert(loc.sink.ok && loc.sink.config && loc.sink.len === 0 && loc.sink.offset === s.at.avb);
    assert(loc.res.ok && loc.res.config && loc.res.ctor === s.at.ctor && loc.res.store === s.at.store);
    assert(loc.selfstart.ok && loc.selfstart.config);
    assert.deepStrictEqual(loc.selfstart.sites, []);
    assert(loc.mapurl.na && !loc.showui.ok);
    var c = cpp.classify(s.buf);
    assert.deepStrictEqual([c.variant.state, c.sink.state, c.selfstart.state, c.res.state], ['original', 'original', 'config', 'config']);
});
check('each mutation refused with its reason; the one-argument constructor is not a build reading carplay.conf', function () {
    [[{ noStoreCall: true }, 'resolution: ICSafeAreaProvider does not call storeICParameters'],
     [{ noConfPath: true }, 'resolution: /etc/carplay.conf not referenced']].forEach(function (m) {
        var l = L.locate(S.build(m[0]).buf);
        assert(!l.ok, JSON.stringify(m[0]));
        assert(l.reason.split('; ').indexOf(m[1]) >= 0, JSON.stringify(m[0]) + ': ' + l.reason);
    });
    var one = L.locate(S.build({ oneArgCtor: 1 }).buf);
    assert(!one.config && !one.ok);
});

/* ---- carplay_patch.js ---- */
var main21 = process.env.WOC_MAINAPP21 = path.join(dir, 'oap-mainapp21');
fs.mkdirSync(main21);
fs.writeFileSync(process.env.WOC_CARPLAY, s.buf);
function patcher(args) {
    var r = require('./fast_cli.js').execute([PATCHER].concat(args));
    return { code: r.code, out: r.stdout, err: r.stderr };
}
var seq = 0;
function plan(extra) {
    var out = path.join(dir, ++seq + '.plan');
    return Object.assign(patcher(['plan', '--panel', 'high', '--target', process.env.WOC_CARPLAY, '--out', out].concat(extra || [])), { plan: out });
}
check('incomplete or ambiguous builds and a generation mismatch leave no plan', function () {
    [{ noBuildId: true }, { noStoreCall: true }, { noConfPath: true }, { noSink: true },
     { duplicateConverter: true }, { oneArgCtor: 1 }, { oneArgCtor: 2 }].forEach(function (options) {
        fs.writeFileSync(process.env.WOC_CARPLAY, S.build(options).buf);
        var r = plan();
        assert.strictEqual(r.code, 1, JSON.stringify(options));
        assert(!fs.existsSync(r.plan));
        assert(/^known:\s+NO/m.test(patcher(['status', '--target', process.env.WOC_CARPLAY]).out));
    });
    fs.writeFileSync(process.env.WOC_CARPLAY, s.buf);
    process.env.WOC_MAINAPP21 = path.join(dir, 'absent');
    assert(/head unit generation/.test(plan().err));
    process.env.WOC_MAINAPP21 = main21;
});
check('different builds use their own build-id and variant table, with only slot 7 changed to slot 9', function () {
    var moved = S.build({ padding: 384 });
    assert.notStrictEqual(s.at.slot, moved.at.slot);
    assert.notStrictEqual(s.at.id, moved.at.id);
    assert.notStrictEqual(s.buf.readUInt32LE(s.at.slot + 8), moved.buf.readUInt32LE(moved.at.slot + 8));
    [s, moved].forEach(function (image) {
        fs.writeFileSync(process.env.WOC_CARPLAY, image.buf);
        var r = plan();
        assert.strictEqual(r.code, 0, r.err);
        var text = fs.readFileSync(r.plan, 'utf8'), p = inmem.parsePlan(text);
        assert(/plan is for build/.test(cpp.overlay(image === s ? moved.buf : s.buf, text).err));
        var changed = Buffer.from(image.buf);
        changed[image.at.slot] ^= 1;
        assert(/stock bytes/.test(cpp.overlay(changed, text).err));
        assert.deepStrictEqual(p.edits, [{ name: 'variant', va: image.at.slotVa,
            stock: image.buf.slice(image.at.slot, image.at.slot + 4), patched: image.buf.slice(image.at.slot + 8, image.at.slot + 12) }]);
        assert.strictEqual(p.id, image.at.id);
        assert(fs.readFileSync(process.env.WOC_CARPLAY).equals(image.buf));
    });
});
check('an existing high or mid mapping on disk is never claimed as our in-memory patch', function () {
    [9, 10].forEach(function (slot) {
        var b = Buffer.from(s.buf);
        b.writeUInt32LE(b.readUInt32LE(s.at.slot + (slot - 7) * 4), s.at.slot);
        fs.writeFileSync(process.env.WOC_CARPLAY, b);
        var status = patcher(['status', '--target', process.env.WOC_CARPLAY]).out;
        assert(/^known:\s+NO .*slot 7 already maps/m.test(status), status);
        assert.strictEqual(patchd.editState(status, false).ours, false);
        assert(/^patchable: no .*slot 7 already maps/m.test(patcher(['probe', process.env.WOC_CARPLAY]).out));
        var r = plan();
        assert.strictEqual(r.code, 1, r.err);
        assert(!fs.existsSync(r.plan));
    });
    fs.writeFileSync(process.env.WOC_CARPLAY, s.buf);
});
check('built-in, absent and incompatible clusters decline the plan before any edit', function () {
    [[9, /built in/], [10, /built in/], [0, /no cluster display/], [2, /not supported on this cluster/]].forEach(function (t) {
        env.coding(t[0]);
        var r = plan();
        assert.strictEqual(r.code, 1);
        assert(t[1].test(r.err), r.err);
    });
    env.coding(7);
});
check('Android Auto stays stock on iDrive 8', function () {
    var r = cp.spawnSync(process.execPath, [path.join(__dirname, '..', 'aapd_patch.js'), 'plan', '--target', process.env.WOC_CARPLAY,
        '--out', path.join(dir, 'a.plan'), '--conf-out', path.join(dir, 'a.conf')], { encoding: 'utf8' });
    assert.strictEqual(r.status, 1);
    assert(/Android Auto on iDrive 8/.test(r.stderr), r.stderr);
});
function finish() {
    console.log(failed ? failed + ' FAILED' : passed + '/' + passed + ' passed');
    process.exit(failed ? 1 : 0);
}
var stock = process.env.CARPLAY8_BIN ? fs.readFileSync(process.env.CARPLAY8_BIN) : s.buf;
fs.writeFileSync(process.env.WOC_CARPLAY, stock);
loc = L.locate(stock);
check('coding 9 rejects a changed Wi-Fi check or unrelated predicate and reports the failed check', function () {
    env.coding(9);
    var image = S.build({ alternate: true });
    [[image.at.load + 39, 'unrecognised 5 GHz branch'], [image.at.load + 55, 'unrecognised hardware 2 branch'],
     [image.at.builder + 1, 'display builder does not branch on the check'],
     [image.at.builder + 7, 'display builder does not branch on the check'],
     [image.at.builder + 8, 'display builder does not branch on the check'],
     [image.at.collect + 1, 'display builder does not branch on the check'],
     [image.at.handler + 1, 'refusal path does not call the check'],
     [image.at.load + 3, 'expected one provisioning check, found 0']].forEach(function (t) {
        var changed = Buffer.from(image.buf);
        changed[t[0]] ^= 1;
        fs.writeFileSync(process.env.WOC_CARPLAY, changed);
        var status = patcher(['status', '--target', process.env.WOC_CARPLAY]).out;
        var report = require('../patch_report.js').parse(status);
        assert.strictEqual(report.patchable, false);
        assert.strictEqual(report.reasons.alternate, 'alternate display: ' + t[1]);
        assert(!/^alternate:/m.test(status));
        var probe = patcher(['probe', process.env.WOC_CARPLAY]).out;
        assert(probe.includes('patchable: no — ' + report.reasons.alternate), probe);
        var r = plan();
        assert.strictEqual(r.code, 1);
        assert(!fs.existsSync(r.plan));
    });
    fs.writeFileSync(process.env.WOC_CARPLAY, stock);
    env.coding(7);
});
var sample = S.build({ alternate: true });
var images = [[sample.buf, sample.at.load]];
if (loc.buildId === 'b5e23a5ae24bc38ff295a5c7c56b20bf932c13d5') images.push([stock, 0x3e81bb]);
check('coding 9 enables the alternate display alone and retains BMW geometry and AVB', function () {
    env.coding(9);
    images.forEach(function (image) {
        var buf = Buffer.from(image[0]);
        buf[buf.length - 1] ^= 1; // unrelated data does not decide compatibility
        fs.writeFileSync(process.env.WOC_CARPLAY, buf);
        var status = patcher(['status', '--target', process.env.WOC_CARPLAY]).out;
        assert(/^alternate:\s+ORIGINAL$/m.test(status), status);
        var probe = patcher(['probe', process.env.WOC_CARPLAY]).out;
        assert(/^alternate:\s+load 0x/m.test(probe) && /^patchable: yes$/m.test(probe), probe);
        assert.strictEqual(require('../patch_report.js').parse(status).edits.alternate, 'applied');
        var r = plan();
        assert.strictEqual(r.code, 0, r.err);
        assert.strictEqual(JSON.parse(r.out).variant, 9);
        var text = fs.readFileSync(r.plan, 'utf8');
        var expected = Buffer.from(buf);
        expected.write('b8010000009090', image[1], 'hex');
        assert(cpp.overlay(buf, text).buf.equals(expected));
        assert(fs.readFileSync(process.env.WOC_CARPLAY).equals(buf));
        var args = ['overlay', '--target', process.env.WOC_CARPLAY, '--plan', r.plan];
        var es = patchd.editState(patcher(args).out, true);
        assert.deepStrictEqual([es.state, es.panel, es.mode, es.res], ['patched', 'high', 'avb', null]);
        fs.writeFileSync(r.plan, text.replace('b8010000009090', 'b8000000009090'));
        assert(/NO .*unexpected CarPlay image or edit/.test(patcher(args).out));
    });
    env.coding(10);
    assert(/built in/.test(plan().err));
    fs.writeFileSync(process.env.WOC_CARPLAY, stock);
    env.coding(7);
});
check('a recognised configuration build needs readable coding and has no self-start', function () {
    assert(loc.ok && loc.config, loc.reason);
    if (loc.buildId === 'b5e23a5ae24bc38ff295a5c7c56b20bf932c13d5') assert.strictEqual(loc.variant.slot, 0x54a130);
    assert.deepStrictEqual(loc.selfstart.sites, []);
    env.coding(null);
    assert(/unreadable iDrive 8 cluster coding/.test(plan().err));
    env.coding(7);
});
check('plan: the variant alone, no redirect; overlay reads it patched, the cluster asking for the stream and its geometry', function () {
    var r = plan();
    assert.strictEqual(r.code, 0, r.err);
    var sum = JSON.parse(r.out.trim().split('\n').pop()), text = fs.readFileSync(r.plan, 'utf8');
    assert.deepStrictEqual(sum.edits, ['variant']);
    assert.deepStrictEqual(sum.writes, { mapurl: false, showui: false, fps: false, res: null });
    assert(!sum.copies && !sum.record);
    assert(text.indexOf('redirect') < 0, text);
    var o = patcher(['overlay', '--target', process.env.WOC_CARPLAY, '--plan', r.plan]).out;
    assert(/^overlay:\s+ok$/m.test(o), o);
    assert(/^variant:\s+PATCHED -> IC_HIGH$/m.test(o) && /^selfstart:\s+CLUSTER /m.test(o) && /^res:\s+CLUSTER /m.test(o) && /^sink:\s+ORIGINAL/m.test(o), o);
    var es = patchd.editState(o, true);
    assert.deepStrictEqual([es.state, es.mode, es.res, es.safe, es.mapurl, es.panel, es.reason], ['patched', 'avb', null, null, null, 'high', null]);
});
check('plan refuses the mid panel, --res, --safe and a sink on this build; probe names it patchable', function () {
    [[['--panel', 'mid'], /high panel only/], [['--res', '720x616'], /--res and --safe do not apply/], [['--res', 'stock'], /--res and --safe do not apply/],
     [['--safe', 'full'], /--res and --safe do not apply/], [['--sink', 'udp://127.0.0.1:1?x'], /AVB stream 15 only/]].forEach(function (t) {
        var r = patcher(['plan', '--target', process.env.WOC_CARPLAY, '--out', path.join(dir, 'x.plan'), '--panel', 'high'].concat(t[0]));
        assert.strictEqual(r.code, 1, t[0].join(' '));
        assert(t[1].test(r.err), r.err);
    });
    var p = patcher(['probe', process.env.WOC_CARPLAY]).out;
    assert(/^patchable: yes$/m.test(p) && /^res:\s+from carplay\.conf/m.test(p) && /^selfstart:\s+CLUSTER /m.test(p), p);
});
check('status: the stock build reads original; no geometry to replace', function () {
    var o = patcher(['status', '--target', process.env.WOC_CARPLAY]).out;
    var es = patchd.editState(o, true);
    assert.strictEqual(es.state, 'original');
    assert.deepStrictEqual([es.res, es.safe], [null, null]);
    assert.strictEqual(es.ours, false);
});
check('verify: the variant alone is the whole patch on this build', function () {
    var out = Buffer.from(stock);
    out.writeUInt32LE(loc.variant.high, loc.variant.slot);
    var f = path.join(dir, 'patched');
    fs.writeFileSync(f, out);
    var r = patcher(['verify', '--target', f]);
    assert.strictEqual(r.code, 0, r.err);
    assert(/self-start the cluster's, res the cluster's/.test(r.out), r.out);
});
/* ---- inmem.js ---- */
inmem.makePlan('carplay', ['--panel', 'high'], 30000, function (e, rec) {
    check('inmem: the plan made (the variant alone, no copies) and armed', function () {
        assert(!e, e && e.message);
        assert.deepStrictEqual(rec.edits, ['variant']);
        assert.strictEqual(inmem.kind('carplay'), 'unproven');
        var a = inmem.arm('carplay', { preload: '', user: 'cia_13002' });
        assert(a.armed, a.why);
        assert(inmem.armed('carplay'));
    });

    finish();
});
