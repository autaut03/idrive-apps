// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu
'use strict';

const assert = require('assert');

module.exports = function (patchd, check) {
    check('Android Auto accepts each density step and card exactly at the spacing deadline', () => {
        for (const [cmd, values] of [['aa-density', Array.from({ length: 26 }, (_, i) => 150 + 10 * i)], ['aa-card', ['shown', 'hidden']]]) {
            for (const value of values) {
                const msg = { cmd, value: String(value) };
                assert.match(patchd.aaChoice(msg, 999, 1000).error, /moments ago/);
                assert.deepStrictEqual(patchd.aaChoice(msg, 1000, 1000), { density: cmd === 'aa-density', value });
            }
        }
        for (const value of [140, 155, 410, '180dpi', null]) {
            assert.match(patchd.aaChoice({ cmd: 'aa-density', value }, 0, 1000).error, /150-400/);
        }
        assert.match(patchd.aaChoice({ cmd: 'aa-card', value: 'hide' }, 1000, 1000).error, /shown or hidden/);
    });
    check('settings alone never enable Android Auto, but update an enabled, applied or pending patch', () => {
        for (const rec of [null, { enabled: false }]) {
            assert.strictEqual(patchd.aaNeedsPlan({ state: 'stock', pending: 'revert' }, rec), false);
            for (const st of [{ state: 'patched' }, { binary: 'patched' }, { pending: 'apply' }]) {
                assert.strictEqual(patchd.aaNeedsPlan(st, rec), true);
            }
        }
        assert.strictEqual(patchd.aaNeedsPlan({}, { enabled: true }), true);
    });

    for (const name of ['carplay', 'aapd']) {
        for (const action of ['apply', 'revert']) {
            check(name + ' ' + action + ': only restart when needed and allowed, then verify the new process', () => {
                const t = { name, pending: name + '.pending', reasons: {} };
                const want = action === 'apply' ? 'patched' : 'stock';
                const other = action === 'apply' ? 'stock' : 'patched';
                function run(before, opts = {}) {
                    const calls = [];
                    const io = {
                        memOf(target, cb, plan) {
                            assert.strictEqual(target, t);
                            assert.strictEqual(plan, 'plan');
                            cb(before ? 42 : 0, before);
                        },
                        runsPatch(target, pid, mem) { return pid && mem === 'patched'; },
                        unlinkQuiet(file) { assert.strictEqual(file, t.pending); calls.push('clear'); },
                        restartBlocked(target, cb) { calls.push('guard'); cb(opts.blocked); },
                        writePending(target, op, run) {
                            assert.deepStrictEqual([target, op, run], [t, action, 7]);
                            calls.push('pending');
                        },
                        restartUnit(target, cb) { calls.push('restart'); cb(opts.fail && Error('start failed')); },
                        afterStart(target, op, cb, tries, plan) {
                            assert.deepStrictEqual([target, op, tries, plan], [t, action, 0, 'plan']);
                            calls.push('verify');
                            cb(43, opts.bad ? other : want);
                        },
                        log() {}
                    };
                    patchd.activateWith(io, t, action, opts.install, (err, _, result) => {
                        calls.push(err ? 'error' : result || 'done');
                    }, 'plan', opts.keep, 7);
                    return calls.join(' ');
                }
                assert.strictEqual(run(want), 'clear done');
                assert.strictEqual(run(want, { keep: true }), 'done');
                assert.strictEqual(run(null), action === 'apply' ? 'guard restart verify restarted' : 'clear done');
                assert.strictEqual(run(other, { install: true }), 'pending deferred');
                assert.strictEqual(run(other, { blocked: 'recmgr' }), 'guard pending deferred');
                assert.strictEqual(run(other, { fail: true }), 'guard restart error');
                assert.strictEqual(run(other, { bad: true }), 'guard restart verify error');
                assert.strictEqual(run(other), 'guard restart verify restarted');
            });
        }
    }
};
