// SPDX-License-Identifier: MPL-2.0
// Copyright (C) 2026 Robert Nisipeanu
'use strict';
/* cluster_map_pictures.js — the phone's map as Maps on cluster decodes it,
 * for Node tools and apps (README.md "The map's pictures").
 *
 *   const pictures = require('./cluster_map_pictures.js');
 *   const feed = pictures.open({
 *       picture: (p) => { ... p.data, p.w, p.h, p.stride ... },
 *       map: (shown) => { ... the phone has a map to show, or not ... },
 *   });
 *   feed.close();
 *
 * p.data is full-range BT.601 4:2:0, valid only during the call: y at 0
 * (w x h), u at stride * h and v at stride * h + stride / 2 (each w/2 x
 * h/2), every row stride bytes after the last. p.part, when there, is the
 * part of the map ({ x, y, w, h }) the picture is, scaled to w x h. A
 * picture that came while another was handled is passed over for the
 * newest. While Maps on cluster does not run, it is tried again every 2 s.
 *
 * Copy this file into yours, or require it from
 * /var/opt/waze-on-cluster/current/cluster_map_pictures.js. Node 8, no
 * dependencies. */
const fs = require('fs');
const net = require('net');

const SOCK = '/run/waze-on-cluster/pictures.sock';
const RETRY_MS = 2000;

function open(on, opts) {
    const o = opts || {};
    let sock = null, timer = null, closed = false;
    let file = -1, hello = null, shown = false, data = null;
    const word = Buffer.alloc(8);

    function setShown(v) {
        if (v === shown) return;
        shown = v;
        if (on.map) on.map(v);
    }

    function read(p) {
        const at = p.slot * hello.slot_bytes;
        if (!data || data.length < p.bytes) data = Buffer.alloc(p.bytes);
        if (fs.readSync(file, data, 0, p.bytes, at + hello.pixels_at) !== p.bytes) return;
        /* its number still there after the pixels were read: they were its own */
        fs.readSync(file, word, 0, 8, at);
        if (word.readUInt32LE(0) + word.readUInt32LE(4) * 0x100000000 !== p.seq) return;
        const pic = { data: data.slice(0, p.bytes), w: p.w, h: p.h, stride: p.stride, id: p.id, time_ms: p.time_ms };
        if (p.part_w) pic.part = { x: p.part_x, y: p.part_y, w: p.part_w, h: p.part_h };
        on.picture(pic);
    }

    function connect() {
        timer = null;
        const s = sock = net.connect(o.sock || SOCK);
        let buf = '';
        s.setEncoding('utf8');
        s.on('error', () => {});   /* its close follows */
        s.on('close', () => {
            if (file >= 0) fs.closeSync(file);
            file = -1;
            hello = null;
            if (closed) return;
            timer = setTimeout(connect, o.retryMs || RETRY_MS);
            setShown(false);
        });
        s.on('data', (d) => {
            const lines = (buf + d).split('\n');
            buf = lines.pop();
            let newest = null;
            for (const line of lines) {
                let ev;
                try { ev = JSON.parse(line); } catch (e) { continue; }
                if (ev === null || typeof ev !== 'object') continue;
                if (ev.ev === 'hello') {
                    if (ev.version !== 1) return s.destroy();
                    try { file = fs.openSync(ev.path, 'r'); } catch (e) { return s.destroy(); }
                    hello = ev;
                } else if (ev.ev === 'map') {
                    if (ev.shown !== 1) newest = null;   /* one from before the map went */
                    setShown(ev.shown === 1);
                } else if (ev.ev === 'picture' && ev.format === 'yuv420') {
                    newest = ev;
                }
                if (closed) return;
            }
            if (newest && shown && hello) read(newest);
        });
    }

    connect();
    return {
        close: () => {
            closed = true;
            clearTimeout(timer);
            if (sock) sock.destroy();
        },
    };
}

module.exports = { open: open, SOCK: SOCK };
