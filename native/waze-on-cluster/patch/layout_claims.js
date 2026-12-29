// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu
'use strict';
/* layout_claims.js — proof that a runtime layout registration over
 * patch.sock comes from the owner it names (README.md "Map layouts",
 * "Registering at runtime"). patch.sock is open to every OAP app (group
 * tm_oap_app), and Node 8 cannot read a socket peer's uid, so the sender
 * proves its uid through a file:
 *
 *   1. ask(owner, what): a one-time code (128 random bits) for the change;
 *   2. the sender creates an empty file named by the code in DIR
 *      (/dev/shm/waze-on-cluster/claims: root:tm_oap_app, mode 1770, so
 *      every app may create files there and none may remove another's);
 *   3. redeem(code): the change is taken only when that file is a plain
 *      file with one link, owned by the owner's uid: the userId of the
 *      app's registry entry (each OAP app runs as its own uid), or 0 for an
 *      installed tool. The file goes in every case, and so does the code.
 *
 * A code not redeemed within TTL_MS is stale, and goes with its file at the
 * next ask(). At most MAX_OPEN codes are open; past that an ask is refused.
 * What the sender made under a code's name goes with the code: a file or
 * link removed, an empty folder too; nothing in it is ever followed or
 * entered (the folder is the sender's, in tmpfs, until it empties it).
 *
 * Node 8. No dependencies. */
var fs = require('fs');
var path = require('path');
var crypto = require('crypto');

var DIR = '/dev/shm/waze-on-cluster/claims';
var TTL_MS = 60000;
var MAX_OPEN = 32;

/* o.dir, o.now (ms), o.owner(owner) -> { kind, uid } while installed, else
 * null; o.prepare(dir): makes DIR as the header says. */
function Claims(o) {
    this.dir = o.dir || DIR;
    this.now = o.now;
    this.owner = o.owner;
    this.open = Object.create(null);   /* code: { owner, what, at } */
    this.last = null;  /* the last outcome, for Save logs */
    if (o.prepare) o.prepare(this.dir);
}

/* A code for owner's change `what`: { code, path }, or { reason } when
 * MAX_OPEN codes are open. */
Claims.prototype.ask = function (owner, what) {
    var self = this, now = this.now();
    Object.keys(this.open).forEach(function (c) { if (now - self.open[c].at >= TTL_MS) self.forget(c); });
    if (Object.keys(this.open).length >= MAX_OPEN)
        return { reason: 'too many runtime registrations wait for their claim (at most ' + MAX_OPEN + '): try again within a minute' };
    var code = crypto.randomBytes(16).toString('hex');
    this.open[code] = { owner: owner, what: what, at: now };
    return { code: code, path: path.join(this.dir, code) };
};

/* A code no longer open, what was made under its name gone with it. */
Claims.prototype.forget = function (code) {
    delete this.open[code];
    remove(path.join(this.dir, code));
};

/* The entry p itself, quiet: a file or link unlinked, an empty folder
 * removed. Neither call follows a link at p, and nothing below p is
 * touched (the sender may swap p for a link at any moment), so a folder
 * that holds something stays, the sender's, in tmpfs. */
function remove(p) {
    try { fs.unlinkSync(p); } catch (e) {
        if (e.code === 'EISDIR' || e.code === 'EPERM') { try { fs.rmdirSync(p); } catch (e2) {} }
    }
}

/* { owner, kind, what } when the claim holds, else { reason }. */
Claims.prototype.redeem = function (code) {
    var c = typeof code === 'string' && /^[0-9a-f]{32}$/.test(code) ? this.open[code] : null;
    var file = c ? path.join(this.dir, code) : null;
    var st = null;
    if (file) { try { st = fs.lstatSync(file); } catch (e) {} }
    if (file) remove(file);
    if (c) delete this.open[code];
    var out = this.decide(c, st);
    this.last = { owner: c ? c.owner : null, ok: !out.reason, reason: out.reason || null };
    return out;
};

Claims.prototype.decide = function (c, st) {
    if (!c) return { reason: 'no such code (stale or used)' };
    if (this.now() - c.at >= TTL_MS) return { reason: 'the code is stale' };
    if (!st) return { reason: 'no claim file for the code' };
    if (!st.isFile() || st.nlink !== 1) return { reason: 'the claim is not a plain file of its own' };
    var o = this.owner(c.owner);
    if (!o) return { reason: c.owner + ' is not installed' };
    if (st.uid !== o.uid)
        return { reason: 'the claim file belongs to uid ' + st.uid + ', not ' + c.owner + '\'s (' + o.uid + ')' };
    return { owner: c.owner, kind: o.kind, what: c.what };
};

module.exports = { Claims: Claims, DIR: DIR, TTL_MS: TTL_MS, MAX_OPEN: MAX_OPEN };
