// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu
'use strict';

function retryDelay(failures, base, cap) {
    return Math.min(cap, base * Math.pow(2, Math.min(20, Math.max(0, failures - 1))));
}

// A reply to a request sent before the last start or stop cannot undo it.
function windowState(sent, changed, failed, state) {
    if (sent < changed) return null;
    return { open: !failed && state === 'open', poll: failed || state === 'opening' || state === 'open' };
}

module.exports = { retryDelay: retryDelay, windowState: windowState };
