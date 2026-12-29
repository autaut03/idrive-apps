// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu
'use strict';

var fs = require('fs');

/* Each call recorded; remount,ro fails while a process runs a file no name
 * links any more (its fake /proc exe is the inode's only link), as the
 * kernel refuses it. */
module.exports = function writeMount(MOUNT, MOUNTS, MOUNT_CALLS, PROC, RW_FAILS) {
    fs.writeFileSync(MOUNT, [
        '#!/bin/sh',
        'echo "$*" >> "' + MOUNT_CALLS + '"',
        'case "$*" in',
        '*remount,rw*)',
        RW_FAILS ? '  if [ -e "' + RW_FAILS + '" ]; then echo "mount: / is busy" >&2; exit 32; fi' : '',
        '  echo "/dev/root / ext4 rw 0 0" > "' + MOUNTS + '";;',
        '*remount,ro*)',
        '  if [ -n "$(find "' + PROC + '" -mindepth 2 -maxdepth 2 -name exe -links -2)" ]; then echo "mount: / is busy" >&2; exit 32; fi',
        '  echo "/dev/root / ext4 ro 0 0" > "' + MOUNTS + '";;',
        'esac',
    ].join('\n') + '\n');
    fs.chmodSync(MOUNT, 0o755);
};
