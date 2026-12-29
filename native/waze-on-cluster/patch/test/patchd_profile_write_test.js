#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu
/* patchd's map settings written for a driver profile: a cluster, hud,
 * hud-size, hud-pos or hud-keep-shown command that names the profile and set
 * the app's page showed ("profile", "own") is saved into those settings
 * only. A write for a profile other than the one in effect, before any
 * profile is told since the start, for the own settings while the shared
 * ones are in effect or the other way round, is refused: nothing saved in
 * any profile's settings, the shared ones or map.state.conf, and the reply
 * carries the settings in effect. The guest profile is a profile like any
 * other. A write taken before a switch is saved into the settings it was
 * made for, also when the switch comes before the delayed write, in either
 * order on one connection. A write without "profile" (an earlier app) is
 * saved only while no driver has own settings, which the status and the
 * replies say. profiles.json and map.state.conf written by an earlier
 * release are kept as they are. */
'use strict';
var fs = require('fs');
var fixture = require('./profile_fixture.js');
var { STATE, PROFILES, start, stop, ask, askAll, state, profiles, settings, same, saved, when } = fixture;

/* The status a new connection gets; statusNext: the next status after it. */
async function statusNow(next) {
    var seen = 0;
    var replies = await askAll([], m => m.ev === 'status' && seen++ === (next ? 1 : 0));
    return replies[0];
}
function statusNext() { return statusNow(true); }
/* map.state.conf's settings, in whatever order its lines are */
function sameKeys(a, b) { return Object.keys(a).length === Object.keys(b).length && Object.keys(b).every(function (k) { return a[k] === b[k]; }); }
function stateText(s) { return Object.keys(s).map(function (k) { return k + ' = ' + s[k]; }).join('\n') + '\n'; }
function files() { return fs.readFileSync(PROFILES, 'utf8') + '|' + fs.readFileSync(STATE, 'utf8'); }

var passed = 0, total = 0;
function ok(name, cond, detail) {
    total++;
    if (cond) passed++;
    process.stdout.write((cond ? 'ok   ' : 'FAIL ') + name + (cond || detail === undefined ? '' : ' (' + detail + ')') + '\n');
}

var A = 'a1b2c3d4-0000-4000-8000-000000000001', B = 'a1b2c3d4-0000-4000-8000-000000000002';
var GUEST = 'de.bmw.infotainment.personalization.UserAccountManager.guest';
/* A with its own settings (the HUD alone, 60 %), B with its own (both, 40 %),
 * the shared ones on the cluster alone; `active` in effect. */
var OWN_A = settings(0, 1, 60, 0, 0), OWN_B = settings(1, 1, 40, 10, 0), SHARED = settings(1, 0, 0, 0, 0);
function threeSets(active) {
    var own = {};
    own[A] = OWN_A;
    own[B] = OWN_B;
    fs.writeFileSync(PROFILES, JSON.stringify({ shared: SHARED, own: own, active: active }) + '\n');
    fs.writeFileSync(STATE, stateText(active ? own[active] : SHARED));
}

(async function () {
    /* Before any profile is told since the start: refused. */
    threeSets(A);
    await start();
    var before = files();
    var r = await ask({ cmd: 'hud', on: 0, profile: A, own: 1 });
    await saved();
    ok('before any profile is told since the start: a write for A refused, nothing saved, the settings in effect in the reply',
        r.ok === false && r.refused === 'profile' && /no driver profile told/.test(r.reason) && same(r.settings, OWN_A) && files() === before,
        JSON.stringify(r));

    /* B confirmed: a write for A refused; neither A's, B's nor the shared settings change. */
    await ask({ cmd: 'profile', id: B });
    await when(function () { return profiles().active === B && sameKeys(state(), OWN_B); });
    before = files();
    var writes = [
        { cmd: 'hud', on: 0, profile: A, own: 1 }, { cmd: 'cluster', on: 1, profile: A, own: 1 },
        { cmd: 'hud-size', hud_width_pct: 85, profile: A, own: 1 }, { cmd: 'hud-pos', hud_x: -50, hud_y: 5, profile: A, own: 1 },
        { cmd: 'hud-keep-shown', on: 1, profile: A, own: 1 }, { cmd: 'hud', on: 0, profile: A, own: 0 },
        { cmd: 'hud', on: 0, profile: null, own: 0 }];
    var refused = [];
    for (var i = 0; i < writes.length; i++) refused.push(await ask(writes[i]));
    await saved();
    var pf = profiles();
    ok('B in effect: every map setting written for A (own or shared) or for no profile refused, with B\'s settings in the reply',
        refused.every(function (x) { return x.ok === false && x.refused === 'profile' && same(x.settings, OWN_B); }),
        JSON.stringify(refused));
    ok('B in effect, writes for A refused: A\'s, B\'s and the shared settings and map.state.conf unchanged',
        files() === before && same(pf.own[A], OWN_A) && same(pf.own[B], OWN_B) && same(pf.shared, SHARED) && sameKeys(state(), OWN_B),
        JSON.stringify(pf));
    ok('a refused write is logged without the profile id', /not saved: hud for the own map settings of driver profile [0-9a-f]{8}: not the driver profile in effect/.test(fixture.log) &&
        fixture.log.indexOf(A) < 0);

    /* B's own settings while B is in effect: saved, A's and the shared untouched. */
    r = await ask({ cmd: 'hud-size', hud_width_pct: 50, profile: B, own: 1 });
    ok('a write for B\'s own settings while B is in effect: saved into B\'s and map.state.conf only', r.ok && await when(function () {
        pf = profiles();
        return pf.own[B].hud_width_pct === 50 && same(pf.own[A], OWN_A) && same(pf.shared, SHARED) && state().hud_width_pct === 50;
    }), JSON.stringify(profiles()));
    r = await ask({ cmd: 'hud-size', hud_width_pct: 70, profile: B, own: 0 });
    ok('a write for B\'s shared settings while B has its own: refused', r.ok === false && /has its own/.test(r.reason) &&
        profiles().own[B].hud_width_pct === 50 && same(profiles().shared, SHARED));
    r = await ask({ cmd: 'hud', on: 0, profile: 'a/b', own: 0 });
    var r2 = await ask({ cmd: 'hud', on: 0, profile: B, own: 2 });
    ok('a write naming no profile id, or own other than 0 or 1: refused', r.ok === false && /not a profile id/.test(r.reason) &&
        r2.ok === false && /own must be/.test(r2.reason));

    /* The profile sync and a page write on one connection, in both orders. */
    /* 85 % is in none of A's (60), B's (50) or the shared (0) settings */
    var bNow = profiles().own[B];
    var both = await askAll([{ cmd: 'profile', id: A }, { cmd: 'hud-size', hud_width_pct: 85, profile: B, own: 1 }]);
    await when(function () { return profiles().active === A && sameKeys(state(), OWN_A); });
    await saved();
    pf = profiles();
    ok('the switch to A first, then a write B\'s page made: refused; A\'s, B\'s and the shared settings unchanged',
        both[0].ok && both[1].ok === false && both[1].refused === 'profile' && same(both[1].settings, OWN_A) && same(pf.own[B], bNow) &&
        bNow.hud_width_pct === 50 && same(pf.own[A], OWN_A) && same(pf.shared, SHARED) && sameKeys(state(), OWN_A), JSON.stringify(both));
    both = await askAll([{ cmd: 'hud-keep-shown', on: 1, profile: A, own: 1 }, { cmd: 'profile', id: B }]);
    ok('a write for A, then the switch to B before the delayed write: saved into A\'s settings only, map.state.conf B\'s',
        both.every(function (x) { return x.ok; }) && await when(function () {
            pf = profiles();
            return pf.own[A].hud_keep_shown === 1 && pf.own[B].hud_keep_shown === 0 && same(pf.shared, SHARED) && pf.active === B &&
                sameKeys(state(), pf.own[B]);
        }), JSON.stringify(profiles()));

    /* The guest profile: a profile like any other, on the shared settings. */
    r = await ask({ cmd: 'profile', id: GUEST });
    ok('the guest profile: the shared settings in effect', r.ok && r.own === false && same(r.settings, SHARED));
    r = await ask({ cmd: 'hud', on: 1, profile: GUEST, own: 0 });
    ok('a write for the guest profile: saved into the shared settings, A\'s and B\'s untouched', r.ok && await when(function () {
        pf = profiles();
        return pf.shared.hud === 1 && pf.own[A].hud === 1 && pf.own[B].hud_width_pct === 50 && state().hud === 1 && state().cluster === 1;
    }), JSON.stringify(profiles()));
    before = files();
    r = await ask({ cmd: 'hud', on: 0, profile: A, own: 1 });
    r2 = await ask({ cmd: 'hud', on: 0, profile: GUEST, own: 1 });
    await saved();
    ok('the guest profile in effect: a write for A, or for the guest\'s own settings, refused, nothing saved',
        r.ok === false && r2.ok === false && files() === before);

    /* Own settings turned on and off mid-session. */
    await ask({ cmd: 'profile', id: 'driverC' });
    r = await ask({ cmd: 'profile-own', id: 'driverC', on: 1 });
    await when(function () { return 'driverC' in profiles().own; });
    before = files();
    r = await ask({ cmd: 'hud', on: 0, profile: 'driverC', own: 0 });
    await saved();
    ok('own settings ticked: a write the page made on the shared settings refused, nothing saved', r.ok === false &&
        /has its own/.test(r.reason) && files() === before && profiles().own.driverC.hud === 1);
    r = await ask({ cmd: 'hud', on: 0, profile: 'driverC', own: 1 });
    ok('own settings ticked: a write for them saved into them only', r.ok && await when(function () {
        pf = profiles();
        return pf.own.driverC.hud === 0 && pf.shared.hud === 1;
    }), JSON.stringify(profiles()));
    await ask({ cmd: 'profile-own', id: 'driverC', on: 0 });
    await when(function () { return !('driverC' in profiles().own) && state().hud === 1; });
    before = files();
    r = await ask({ cmd: 'hud', on: 0, profile: 'driverC', own: 1 });
    await saved();
    ok('own settings unticked: a write the page made on them refused, the shared settings unchanged', r.ok === false &&
        /uses the shared/.test(r.reason) && files() === before && profiles().shared.hud === 1);

    /* An earlier app: no "profile". Drivers with own settings: refused. */
    var st = await statusNow();
    before = files();
    r = await ask({ cmd: 'hud-size', hud_width_pct: 30 });
    await saved();
    ok('drivers with own settings: said in the status; a write without "profile" (an earlier app) refused, nothing saved',
        st.own_settings === true && r.ok === false && r.refused === 'profile' && /update Maps on cluster/.test(r.reason) &&
        r.own_settings === true && files() === before, JSON.stringify(r));
    await stop();

    /* No driver with own settings: the shared settings are the only ones, a
     * write without "profile" is saved; the first own settings ticked are said. */
    fs.unlinkSync(PROFILES);
    fs.writeFileSync(STATE, stateText(SHARED));
    await start();
    st = await statusNow();
    r = await ask({ cmd: 'hud-size', hud_width_pct: 30 });
    ok('no driver with own settings: said in the status; a write without "profile" saved', st.own_settings === false && r.ok &&
        r.settings.hud_width_pct === 30 && await when(function () { return state().hud_width_pct === 30; }), JSON.stringify(r));
    await ask({ cmd: 'profile', id: A });
    var told = statusNext();
    r = await ask({ cmd: 'profile-own', id: A, on: 1 });
    st = await told;
    ok('own settings ticked: the reply and a status say so', r.ok && r.own_settings === true && st.own_settings === true);
    await stop();

    /* profiles.json and map.state.conf of an earlier release: kept as they are. */
    threeSets(B);
    before = files();
    await start();
    r = await ask({ cmd: 'profile', id: B });
    await saved();
    ok('an earlier release\'s files: kept as they are at the start and when the profile in effect is told', r.ok && r.own && !r.changed &&
        files() === before);
    r = await ask({ cmd: 'profile', id: A });
    ok('then another driver: that driver\'s stored settings in effect, every set kept', r.ok && r.own && same(r.settings, OWN_A) &&
        await when(function () {
            pf = profiles();
            return pf.active === A && sameKeys(state(), OWN_A) && same(pf.own[A], OWN_A) && same(pf.own[B], OWN_B) && same(pf.shared, SHARED);
        }));
    await stop();
})().catch(function (e) {
    ok('no error: ' + e.message, false);
}).then(function () {
    if (fixture.child) fixture.child.kill();
    process.stdout.write(passed + '/' + total + ' passed\n');
    if (passed !== total) { process.stdout.write(fixture.log); process.exitCode = 1; }
});
