// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu
'use strict';

const fs = require('fs');

// Keep the bytes private. Each restore creates independent inodes, including
// when the previous image is still mapped by a simulated running process.
module.exports = function snapshot(files) {
    const entries = files.map(file => [file, fs.readFileSync(file), fs.statSync(file).mode & 0o777]);
    return function restore() {
        for (const [file, data, mode] of entries) {
            fs.writeFileSync(file, data, { mode, flag: 'wx' });
            fs.chmodSync(file, mode);
        }
    };
};
