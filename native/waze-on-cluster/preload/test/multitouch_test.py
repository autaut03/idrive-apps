"""Exercise the shared Maps and multitouch loader on a generated ELF fixture."""

import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import time

from elftools.elf.elffile import ELFFile


out = Path(sys.argv[2]).resolve()
target = out / 'multitouch-target'


def fixture_sites():
    with target.open('rb') as binary:
        image = ELFFile(binary)
        symbols = image.get_section_by_name('.symtab')
        locations = (('fixture_touch', 5), ('fixture_register_call', 5), ('fixture_map_immediate', 5),
                     ('fixture_stock_touch', 5), ('fixture_touch_alternate', 5),
                     ('fixture_publish_start_call', 14), ('fixture_publish_update_call', 14))
        sites = []

        for name, length in locations:
            address = symbols.get_symbol_by_name(name)[0]['st_value']
            segment = next(segment for segment in image.iter_segments() if
                           segment['p_type'] == 'PT_LOAD' and
                           segment['p_vaddr'] <= address < segment['p_vaddr'] + segment['p_filesz'])
            offset = segment['p_offset'] + address - segment['p_vaddr']
            binary.seek(offset)
            sites.append((address, offset, binary.read(length)))

        return sites


touch, register, maps, stock_touch, alternate_touch, publish_start, publish_update = fixture_sites()

if sys.argv[1] == 'profile':
    output = []

    for name, (_, offset, stock) in [('touch', touch), ('register', register),
                                     ('publish_start', publish_start), ('publish_update', publish_update)]:
        output.append('static const uintptr_t {}_offset = {:#x};'.format(name, offset))
        output.append('static const uint8_t {}_stock[] = {{{}}};'.format(name, ', '.join(hex(byte) for byte in stock)))

    output.append('static const uintptr_t touch_ranges[][2] = {{{{{:#x}, {:#x}}}}};'.format(
        stock_touch[0], stock_touch[0] + 1))
    (out / 'multitouch_profile.h').write_text('\n'.join(output) + '\n')
    sys.exit(0)


notes = subprocess.check_output(['readelf', '-n', str(target)], universal_newlines=True)
build_id = next(line.split()[-1] for line in notes.splitlines() if 'Build ID:' in line)
plan = out / 'carplay.plan'
result = out / 'carplay.result'
original = target.read_bytes()
marker_dir = out / 'carplay.multitouch'
marker_dir.mkdir(exist_ok=True)
invocation = 'f' * 32
receipt = marker_dir / ('run-' + invocation)


def use_plan(address, stock, replacement):
    text = 'wocplan 1\nbuild-id {}\nedit map {:x} {:02x} {:02x}\nend 1\n'.format(build_id, address, stock, replacement)
    plan.write_text(text)

    return hashlib.sha256(text.encode()).hexdigest()


def run(identity, expected, executable=target, maps_applied=True, invocation_id=invocation):
    result.write_text('')
    env = os.environ.copy()
    env.update(LD_PRELOAD=str(out / 'libwocpatch-multitouch.so'), WOC_PATCH_PLAN=str(plan),
               WOC_PATCH_RESULT=str(result), WOC_PATCH_ID=identity, INVOCATION_ID=invocation_id)
    child = subprocess.run([str(executable)], env=env, universal_newlines=True,
                           stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=True)
    assert child.stdout.strip() == expected, (expected, child.stdout, child.stderr)
    status = json.loads(result.read_text())
    assert status['edits'] == (['map'] if maps_applied else [])
    assert status['applied'] == maps_applied
    trial = expected.startswith('multitouch')
    assert status.get('multitouch', False) == trial
    for event in ('trial supplied the 129-byte two-contact HID descriptor',
                  'descriptor published to the touch-report connection',
                  'descriptor publication rejected by the local SDK', 'reporter received a touch frame',
                  'reporter received multiple contacts', 'report accepted by the local SDK',
                  'report rejected by the local SDK (0xffffffd6)'):
        assert child.stderr.count('wocpatch: multitouch ' + event) == int(trial), child.stderr


identity = use_plan(maps[0], 7, 8)
marker = marker_dir / identity
for path in (marker, receipt):
    if path.exists():
        path.unlink()
run(identity, 'stock map=8')
marker.touch()
run(identity, 'stock map=8', invocation_id='')
assert marker.exists()
run('1' * 64, 'stock map=8')
assert marker.exists()
stale = time.time() - 120
os.utime(str(marker), (stale, stale))
run(identity, 'stock map=8')
assert marker.exists()
marker.touch()
run(identity, 'multitouch map=8')
assert not marker.exists()
assert receipt.exists()
run(identity, 'stock map=8')

# A changed plan can coexist if it touches a different region.
identity = use_plan(maps[0], 7, 9)
marker = marker_dir / identity
marker.touch()
run(identity, 'multitouch map=9')
assert not marker.exists()

# A stock-byte mismatch disables the trial while the Maps edit still works.
changed = bytearray(original)
changed[touch[1] + 1:touch[1] + 5] = (alternate_touch[0] - touch[0] - 5).to_bytes(4, 'little', signed=True)
copy = out / 'multitouch-changed'
copy.write_bytes(changed)
copy.chmod(0o755)
marker.touch()
run(identity, 'stock map=9', copy)
assert not marker.exists() and not receipt.exists()

# Refuse an overlap with the branch or the preserved factory routine.
for address, _, stock in (touch, stock_touch, publish_start, publish_update):
    identity = use_plan(address, stock[0], stock[0])
    marker = marker_dir / identity
    marker.touch()
    run(identity, 'stock map=7')
    assert not marker.exists() and not receipt.exists()

# A build-matching plan with an invalid edit still consumes the trial.
identity = use_plan(0xffffffff, 0x7f, 0)
marker = marker_dir / identity
marker.touch()
run(identity, 'stock map=7', maps_applied=False)
assert not marker.exists()
assert target.read_bytes() == original
print('PASS Maps-only fallback, overlap, plan identity, expiry and one-start multitouch trial')
