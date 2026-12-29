// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu
/* A small synthetic x86-64 ELF shaped like a carplay build that reads its
 * cluster display from carplay.conf, written from scratch: the variant
 * converter switch in the function loading the converter's name, the
 * two-argument ICSafeAreaProvider constructor calling storeICParameters
 * (which loads /etc/carplay.conf), and a function loading the AVB stream 15
 * base URL; program headers, a build-id note and an .eh_frame_hdr search
 * table.
 *
 *   build({ padding, oneArgCtor, duplicateConverter, noStoreCall, noConfPath, noSink, noBuildId, alternate })
 *     -> { buf, at: the offsets the locator should report }
 */
'use strict';

var crypto = require('crypto');

function build(o) {
    o = o || {};
    var CODE = 0x400, DATA = 0x2000, SIZE = DATA + 0x1000, codeVa = 0x10000, dataVa = 0x600000;
    var buf = Buffer.alloc(SIZE), labels = {}, fixes = [], starts = [], pc = CODE, pd = DATA + 8 + (o.padding || 0);
    function va(off) { return off < DATA ? codeVa + off : dataVa + (off - DATA); }
    function b() { for (var i = 0; i < arguments.length; i++) buf[pc++] = arguments[i]; }
    function u32(v) { buf.writeUInt32LE(v >>> 0, pc); pc += 4; }
    function fn(name) { while (pc & 15) buf[pc++] = 0xcc; labels[name] = pc; starts.push(pc); }
    function label(name) { labels[name] = pc; }
    function rel(target, size) { fixes.push({ at: pc, next: pc + size, target: target, size: size }); pc += size; }
    function call(target) { b(0xe8); rel(target, 4); }
    function lea(rex, modrm, target) { b(rex, 0x8d, modrm); rel(target, 4); }
    function str(name, s) { labels[name] = pd; pd += buf.write(s, pd, 'latin1') + 1; }
    function table(name, targets) {
        pd = (pd + 3) & ~3;
        labels[name] = pd;
        targets.forEach(function (t) { fixes.push({ at: pd, base: name, target: t }); pd += 4; });
    }
    function converter(name, kinds) {
        fn(name);
        b(0x80, 0x3f, kinds.length - 1, 0x77); rel(name + '.ret', 1);
        b(0x0f, 0xb6, 0x07); lea(0x48, 0x15, name + '.table');
        b(0x48, 0x63, 0x04, 0x82, 0x48, 0x01, 0xd0, 0xff, 0xe0);
        var handlers = [];
        kinds.forEach(function (k) {
            if (handlers.indexOf(k) >= 0) return;
            handlers.push(k);
            label(name + '.h' + k); b(0xc7, 0x06); u32(k); b(0xb8, 1, 0, 0, 0, 0xc3);
        });
        label(name + '.ret');
        lea(0x48, 0x0d, 's.conv');
        b(0x31, 0xc0, 0xc3);
        table(name + '.table', kinds.map(function (k) { return name + '.h' + k; }));
    }

    var note = 0x200;
    buf.writeUInt32LE(4, note); buf.writeUInt32LE(20, note + 4); buf.writeUInt32LE(o.noBuildId ? 0 : 3, note + 8); buf.write('GNU\0', note + 12, 'latin1');
    crypto.createHash('sha1').update('conf' + JSON.stringify(o)).digest().copy(buf, note + 16);

    var kinds = [3, 2, 2, 2, 2, 2, 2, 2, 2, 0, 1, 2];
    converter('conv', kinds);
    if (o.duplicateConverter) converter('copy', kinds);
    /* the constructor taking the configuration manager, storeICParameters */
    fn('store'); b(0x31, 0xc0); lea(0x48, 0x0d, 's.store'); if (!o.noConfPath) lea(0x48, 0x35, 's.confPath'); b(0xc3);
    fn('ctor'); lea(0x48, 0x0d, 's.ctor'); if (!o.noStoreCall) call('store'); b(0xc3);
    if (o.oneArgCtor) { fn('ctor1'); lea(0x48, 0x0d, 's.ctor1'); b(0xc3); }
    fn('sinkUser'); if (!o.noSink) lea(0x48, 0x35, 's.avb'); b(0xc3);
    if (o.alternate) {
        fn('check');
        b(0x83, 0xbf); u32(0x428); b(2);
        label('load'); b(0x0f, 0xb6, 0x87); u32(0x110);
        b(0x74); rel('variant', 1);
        b(0x84, 0xc0, 0x75); rel('wifi', 1);
        label('exit'); b(0xc3);
        while (pc < labels.check + 44) b(0x90);
        label('wifi'); b(0x83, 0xfe, 1, 0x0f, 0x96, 0xc0, 0x22, 0x87); u32(0x41e);
        b(0xeb); rel('exit', 1);
        b(0x90, 0x90);
        label('variant'); b(0x83, 0xfe, 1, 0x0f, 0x96, 0xc2, 0x21, 0xd0, 0xeb); rel('exit', 1);
        fn('handler'); call('check'); lea(0x48, 0x35, 's.refusal'); b(0xc3);
        fn('builder'); call('check'); b(0x84, 0xc0, 0x75, 1, 0xc3, 0xc3);
        fn('setup'); lea(0x48, 0x35, 's.setup'); b(0xc3);
        fn('collect'); call('builder'); call('setup'); b(0xc3);
        str('s.setup', 'void base::config::ConfigCollector::setupDisplaysConfiguration(utils::cinemo::CinemoCarPlayInfoWrapper::Ptr&)');
        str('s.refusal', 'Head-Unit does not support Alternate Displays feature.');
    }
    fn('last'); b(0xc3);
    if (pc > DATA) throw new Error('synthetic code overruns its segment');

    str('s.conv', 'bool pmcommon::coding::codingToInternal(const CodingKOMBI_HUD::eKI_KOMBI_VARIANT&, pmcommon::coding::KombiVariant::Values&)');
    str('s.ctor', 'base::config::ICSafeAreaProvider::ICSafeAreaProvider(const pmcommon::coding::KombiVariant::Values&, base::confmanager::IConfigurationManager::Ptr)');
    for (var i = 1; i <= o.oneArgCtor; i++)
        str('s.ctor' + i, 'base::config::ICSafeAreaProvider::ICSafeAreaProvider(const pmcommon::coding::KombiVariant::Values&)');
    str('s.store', 'void base::config::ICSafeAreaProvider::storeICParameters()');
    str('s.confPath', '/etc/carplay.conf');
    str('s.avb', 'avb://media_transport.avb_streaming.15');
    pd = (pd + 3) & ~3;
    labels.eh = pd;
    buf.writeUInt32BE(0x011b033b, pd); buf.writeUInt32LE(starts.length, pd + 8);
    starts.forEach(function (s, i) { buf.writeInt32LE(va(s) - va(labels.eh), pd + 12 + i * 8); });
    pd += 12 + starts.length * 8;
    if (pd > SIZE) throw new Error('synthetic data overruns its segment');

    var ph = [[1, 5, 0, codeVa, DATA], [1, 4, DATA, dataVa, SIZE - DATA], [4, 4, note, va(note), 36],
              [0x6474e550, 4, labels.eh, va(labels.eh), 12 + starts.length * 8]];
    require('./synthetic_elf.js')(buf, fixes, labels, va, ph);
    return {
        buf: buf,
        at: {
            id: buf.toString('hex', note + 16, note + 36),
            slot: labels['conv.table'] + 28, slotVa: va(labels['conv.table'] + 28),
            load: labels.load, handler: labels.handler, builder: labels.builder, collect: labels.collect,
            ctor: labels.ctor, store: labels.store, avb: labels['s.avb'],
        },
    };
}

module.exports = { build: build };
