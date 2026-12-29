// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu
'use strict';
/* js/cluster_map_pictures.js against a service that speaks README.md "The
 * protocol": the newest of several pictures, its pixels, a part, one
 * overwritten passed over, the map gone, unknown events and fields
 * ignored, the service's restart, close(). */
var assert = require('assert');
var fs = require('fs');
var net = require('net');
var os = require('os');
var path = require('path');
var pictures = require('../../js/cluster_map_pictures.js');

assert.strictEqual(pictures.SOCK, '/run/waze-on-cluster/pictures.sock');
var dir = fs.mkdtempSync(path.join(os.tmpdir(), 'map-pictures-'));
var SOCK = path.join(dir, 'pictures.sock'), FILE = path.join(dir, 'pictures');
var SLOT = 4096, AT = 64, W = 8, H = 4, BYTES = W * H * 3 / 2;

function line(o) { return JSON.stringify(o) + '\n'; }
function hello(v) { return line({ ev: 'hello', version: v || 1, path: FILE, slots: 4, slot_bytes: SLOT, pixels_at: AT, later: 'field' }); }
/* A picture of one value in its slot, its slot's number as given. */
function put(seq, value, more, stamped) {
    var fd = fs.openSync(FILE, 'r+'), slot = seq % 4, word = Buffer.alloc(8);
    fs.writeSync(fd, Buffer.alloc(BYTES, value), 0, BYTES, slot * SLOT + AT);
    var n = stamped === undefined ? seq : stamped;
    word.writeUInt32LE(n % 0x100000000, 0);
    word.writeUInt32LE(Math.floor(n / 0x100000000), 4);
    fs.writeSync(fd, word, 0, 8, slot * SLOT);
    fs.closeSync(fd);
    return line(Object.assign({ ev: 'picture', seq: seq, slot: slot, id: seq, time_ms: 5, format: 'yuv420', w: W, h: H, stride: W, bytes: BYTES }, more));
}

var got = [], client = null, waiting = null;
function note(x) { got.push(x); if (waiting) waiting(); }
function until(n) {
    return new Promise(function (resolve, reject) {
        var t = setTimeout(function () { reject(new Error('waited for ' + n + ', got ' + JSON.stringify(got))); }, 10000);
        waiting = function () { if (got.length >= n) { clearTimeout(t); waiting = null; resolve(got.splice(0)); } };
        waiting();
    });
}
function serve() {
    fs.writeFileSync(FILE, Buffer.alloc(4 * SLOT));
    return new Promise(function (resolve) {
        var s = net.createServer(function (c) { client = c; c.on('error', function () {}); note('connected'); });
        s.listen(SOCK, function () { resolve(s); });
    });
}

var big = 0x100000000 * 3 + 1;
var server, feed = pictures.open({
    picture: function (p) {
        assert(p.data.length === BYTES && p.data.every(function (x) { return x === p.data[0]; }));
        note(p.part ? [p.id, p.data[0], p.w, p.h, p.stride, p.time_ms, p.part] : [p.id, p.data[0], p.w, p.h, p.stride, p.time_ms]);
    },
    map: function (shown) { note(shown); },
}, { sock: SOCK, retryMs: 20 });

serve().then(function (s) {
    server = s;
    return until(1);
}).then(function (g) {
    assert.deepStrictEqual(g, ['connected'], 'the service came after the client');
    client.write(hello() + line({ ev: 'something new' }) + line(null) + line(42) + line({ ev: 'map', shown: 1 }) + put(1, 11) + put(2, 22));
    return until(2);
}).then(function (g) {
    assert.deepStrictEqual(g, [true, [2, 22, W, H, W, 5]], 'the newest of those waiting');
    var l = put(big, 33, { part_x: 2, part_y: 4, part_w: 6, part_h: 8 });
    client.write(l.slice(0, 20));
    setTimeout(function () { client.write(l.slice(20)); }, 20);
    return until(1);
}).then(function (g) {
    assert.deepStrictEqual(g, [[big, 33, W, H, W, 5, { x: 2, y: 4, w: 6, h: 8 }]], 'a line in two pieces, a part, a long number');
    client.write(put(6, 44, {}, 0));
    setTimeout(function () { client.write(put(7, 55, {}, 11)); }, 20);
    setTimeout(function () { client.write(put(8, 66)); }, 40);
    return until(1);
}).then(function (g) {
    assert.deepStrictEqual(g, [[8, 66, W, H, W, 5]], 'one being written and one overwritten passed over');
    client.write(line({ ev: 'map', shown: 0 }) + put(9, 77));
    return until(1);
}).then(function (g) {
    assert.deepStrictEqual(g, [false], 'no picture without a map');
    client.write(line({ ev: 'map', shown: 1 }) + put(10, 78) + line({ ev: 'map', shown: 0 }) + line({ ev: 'map', shown: 1 }));
    return until(3);
}).then(function (g) {
    assert.deepStrictEqual(g, [true, false, true], 'none from before the map went and came back');
    client.destroy();
    return until(2);
}).then(function (g) {
    assert.deepStrictEqual(g.slice().sort(), ['connected', false], 'the service went: no map, and connected again');
    client.write(hello(2));
    return until(1);
}).then(function (g) {
    assert.deepStrictEqual(g, ['connected'], 'a version it does not know: no pictures');
    client.write(hello() + line({ ev: 'map', shown: 1 }) + put(1, 88));
    return until(2);
}).then(function (g) {
    assert.deepStrictEqual(g, [true, [1, 88, W, H, W, 5]]);
    var ended = new Promise(function (resolve) { client.on('close', resolve); });
    client.resume();
    feed.close();
    return ended;
}).then(function () {
    return new Promise(function (resolve) { setTimeout(resolve, 100); });
}).then(function () {
    assert.deepStrictEqual(got, [], 'closed: nothing more, no reconnect');
    server.close();
    fs.unlinkSync(FILE);
    fs.rmdirSync(dir);
    console.log('map_pictures_test: all passed');
}).catch(function (e) {
    console.error(e);
    process.exit(1);
});
