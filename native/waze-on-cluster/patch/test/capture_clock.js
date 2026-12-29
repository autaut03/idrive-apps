// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu
'use strict';

// Drive only the capture poll. The daemon still makes real socket requests.
// A tick completes when the socket has closed or the daemon skipped the poll.
const interval = global.setInterval;
global.setInterval = function (fn, ms, ...args) {
    if (fn.name !== 'pollCapture') return interval(fn, ms, ...args);
    global.setInterval = interval;
    const net = require('net');
    process.on('message', tick => {
        const connect = net.connect;
        let pending = false;
        net.connect = function (...params) {
            const socket = connect(...params);
            if (params[0] === process.env.WOC_CAPTURE_SOCK) {
                pending = true;
                socket.once('close', () => process.send(tick));
            }
            return socket;
        };
        try { fn(); } finally { net.connect = connect; }
        if (!pending) process.send(tick);
    });
    process.send(ms);
};
