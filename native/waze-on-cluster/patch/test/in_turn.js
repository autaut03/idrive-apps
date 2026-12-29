// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu
'use strict';
/* Cases that each run in a world of their own, several at once: most of
 * their time is waiting on the timers of the processes they run.
 *
 *   for await (const [item, result] of inTurn(items, fn)) ...
 *
 * fn(item) (async, never rejecting) runs for up to LIMIT items at a time;
 * the results come in the items' order, each as soon as it and those
 * before it are in. */
const LIMIT = 6;

async function* inTurn(items, fn) {
    const results = [];
    let next = 0;
    const start = () => {
        if (next >= items.length) return;
        const i = next++;
        results[i] = fn(items[i]).finally(start);
    };
    for (let i = 0; i < LIMIT; i++) start();
    for (let i = 0; i < items.length; i++) yield [items[i], await results[i]];
}

module.exports = { inTurn };
