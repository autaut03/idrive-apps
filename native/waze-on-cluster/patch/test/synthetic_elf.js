// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu
'use strict';

module.exports = function finishElf(buf, fixes, labels, va, ph) {
    fixes.forEach(function (f) {
        if (f.va) { buf.writeUInt32LE(va(labels[f.va]) + (f.plus || 0), f.at); return; }
        var v = f.base ? va(labels[f.target]) - va(labels[f.base]) : va(labels[f.target]) - va(f.next);
        if (f.size === 1) buf.writeInt8(v, f.at); else buf.writeInt32LE(v, f.at);
    });

    buf.writeUInt32BE(0x7f454c46, 0); buf[4] = 2; buf[5] = 1; buf[6] = 1;
    buf.writeUInt16LE(3, 16); buf.writeUInt16LE(62, 18); buf.writeUInt32LE(1, 20);
    buf.writeUInt32LE(64, 32); buf.writeUInt16LE(64, 52); buf.writeUInt16LE(56, 54);
    buf.writeUInt16LE(ph.length, 56);
    ph.forEach(function (p, i) {
        var at = 64 + i * 56;
        buf.writeUInt32LE(p[0], at); buf.writeUInt32LE(p[1], at + 4);
        buf.writeUInt32LE(p[2], at + 8); buf.writeUInt32LE(p[3], at + 16); buf.writeUInt32LE(p[3], at + 24);
        buf.writeUInt32LE(p[4], at + 32); buf.writeUInt32LE(p[4], at + 40);
    });
};
