// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu
'use strict';

// Share only the pure one-buffer lookup. Each caller
// gets a fresh result, and all file reads and state checks still run.
const path = require('path');
const fs = require('fs');

// A shared folder may outlive this checkout and hold scans of every
// release. Key each scan by the locator's sources, not their location.
function sources(file, seen = new Map()) {
    if (seen.has(file)) return seen;
    const text = fs.readFileSync(file, 'utf8');
    seen.set(file, text);
    const local = require('module').createRequire(file);
    for (const [, id] of text.matchAll(/require\('(\.\.?\/[^']+)'\)/g)) sources(local.resolve(id), seen);
    return seen;
}

// Inputs seen in this thread, compared by content. Each is a private
// copy, so a caller may change its buffer afterwards.
const KEEP_BYTES = 16 << 20;
const recent = [];
let kept = 0;

function input(buf) {
    const i = recent.findIndex(e => e.buf.equals(buf));
    if (i >= 0) {
        const [hit] = recent.splice(i, 1);
        recent.unshift(hit);
        return hit;
    }
    const entry = { hash: require('crypto').createHash('sha256').update(buf) };
    if (buf.length <= KEEP_BYTES) {
        entry.buf = Buffer.from(buf);
        recent.unshift(entry);
        kept += buf.length;
        while (kept > KEEP_BYTES || recent.length > 16) kept -= recent.pop().buf.length;
    }
    return entry;
}

// The synchronous CLI hashes the same bytes as the locator. Each caller
// needs independent state because updating or finalizing a hash consumes it.
function createHash(...args) {
    const crypto = require('crypto');
    if (args.length !== 1 || args[0] !== 'sha256') return crypto.createHash(...args);
    let hash;
    return {
        update(data, encoding) {
            if (!hash && Buffer.isBuffer(data) && data.length >= 512 * 1024) {
                hash = input(data).hash.copy();
            } else {
                if (!hash) hash = crypto.createHash('sha256');
                hash.update(data, encoding);
            }
            return hash;
        },
        digest(encoding) {
            if (!hash) hash = crypto.createHash('sha256');
            return hash.digest(encoding);
        }
    };
}

function cached(script) {
    const file = path.join(path.dirname(script), path.basename(script, '_patch.js') + '_locate.js');
    return lookup(file, 'locate');
}

function lookup(file, method) {
    const locator = require(file);
    const scan = locator[method];
    let id;
    function locate(buf) {
        if (arguments.length !== 1 || !Buffer.isBuffer(buf)) return scan.apply(this, arguments);
        const crypto = require('crypto');
        const v8 = require('v8');
        if (!id) {
            const hash = crypto.createHash('sha256').update(process.version);
            for (const text of sources(file).values()) hash.update('\0' + text.length + '\0' + text);
            id = path.basename(file, '.js') + '-' + hash.digest('hex').slice(0, 32);
        }
        const entry = input(buf);
        if (entry.id === id) return v8.deserialize(entry.data);
        const out = path.join(process.env.WOC_SCANS, id + '-' + entry.hash.copy().digest('hex'));
        let data, result;
        try {
            data = fs.readFileSync(out);
            result = v8.deserialize(data);
        } catch (e) {
            if (e.code && e.code !== 'ENOENT') throw e;
            data = v8.serialize(scan(buf));
            result = v8.deserialize(data);
            const temp = out + '.' + process.pid + '.' + require('worker_threads').threadId;
            fs.writeFileSync(temp, data);
            fs.renameSync(temp, out);
        }
        entry.id = id;
        entry.data = data;
        return result;
    }
    return { ...locator, [method]: locate };
}

const script = path.resolve(process.argv[1] || '');
if (/^(carplay|aapd)_patch\.js$/.test(path.basename(script)) && path.dirname(script) === path.dirname(__dirname)) {
    const locator = require(script.replace(/_patch\.js$/, '_locate.js'));
    locator.locate = cached(script).locate;
}
module.exports = { cached, createHash, lookup };

// Only the runner's unmodified preloads may accelerate absent targets.
// Fault injection and alternative patchers must keep their own processes.
if (script === path.join(__dirname, '..', 'patchd.js') && !process.argv[2] && process.env.WOC_SCANS) {
    const preload = file => '--require=' + JSON.stringify(file);
    const expected = process.env.WOC_TRACE ? preload(path.join(__dirname, 'incremental.js')) + ' ' + preload(__filename) : preload(__filename);
    if (process.env.NODE_OPTIONS === expected) require('./fast_cli.js').install(true, true);
}
