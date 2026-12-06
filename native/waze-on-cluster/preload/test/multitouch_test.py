"""Exercise the shared Maps and multitouch loader on a generated ELF fixture."""

import json
import os
from pathlib import Path
import subprocess
import sys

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

notes = subprocess.check_output(['readelf', '-n', str(target)], universal_newlines=True)
build_id = next(line.split()[-1] for line in notes.splitlines() if 'Build ID:' in line)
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


plan = out / 'carplay.plan'
result = out / 'carplay.result'
touch_status = out / 'carplay-touch.result'
original = target.read_bytes()
invocation = 'f' * 32


def use_plan(address, stock, replacement):
    text = 'wocplan 1\nbuild-id {}\nedit map {:x} {:02x} {:02x}\nend 1\n'.format(build_id, address, stock, replacement)
    plan.write_text(text)


def run(expected, executable=target, maps_applied=True, maps=True, touch_enabled=True,
        invocation_id=invocation, expected_touch_status=None, verified_build=build_id):
    result.write_text('')
    touch_status.write_text('')
    env = os.environ.copy()
    env.update(LD_PRELOAD=str(out / 'libwocpatch-multitouch.so'), INVOCATION_ID=invocation_id)
    if maps:
        env.update(WOC_PATCH_PLAN=str(plan), WOC_PATCH_RESULT=str(result))
    if touch_enabled:
        env.update(WOC_TOUCH_RESULT=str(touch_status), WOC_TOUCH_BUILD_ID=verified_build)
    child = subprocess.run([str(executable)], env=env, universal_newlines=True,
                           stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    assert child.returncode == 0 and child.stdout.strip() == expected, (expected, child.stdout, child.stderr)
    multitouch = expected.startswith('multitouch')
    if maps:
        status = json.loads(result.read_text())
        assert status['edits'] == (['map'] if maps_applied else [])
        assert status['applied'] == maps_applied
        assert status.get('multitouch', False) == multitouch
    else:
        assert result.read_text() == ''
    if expected_touch_status:
        status = json.loads(touch_status.read_text())
        assert status['run'] == invocation_id and status['state'] == expected_touch_status
    else:
        assert touch_status.read_text() == ''
    for event in ('supplied the 129-byte two-contact HID descriptor',
                  'descriptor published to the touch-report connection',
                  'descriptor publication rejected by the local SDK', 'reporter received a touch frame',
                  'reporter received multiple contacts', 'report accepted by the local SDK',
                  'report rejected by the local SDK (0xffffffd6)'):
        assert child.stderr.count('wocpatch: multitouch ' + event) == int(multitouch), child.stderr


use_plan(maps[0], 7, 8)
run('stock map=8', touch_enabled=False)
run('stock map=8', invocation_id='')
run('stock map=8', verified_build='0' * len(build_id))
run('stock map=8', verified_build='malformed')
run('multitouch map=8', expected_touch_status='descriptor-refused')
run('multitouch map=7', maps=False, expected_touch_status='descriptor-refused')
run('stock map=7', maps=False, touch_enabled=False)

use_plan(maps[0], 7, 9)
run('multitouch map=9', expected_touch_status='descriptor-refused')

# A stock-byte mismatch disables the touch hooks while the Maps edit still works.
changed = bytearray(original)
changed[touch[1] + 1:touch[1] + 5] = (alternate_touch[0] - touch[0] - 5).to_bytes(4, 'little', signed=True)
copy = out / 'multitouch-changed'
copy.write_bytes(changed)
copy.chmod(0o755)
run('stock map=9', copy, expected_touch_status='hooks-refused')
run('stock map=7', copy, maps=False, expected_touch_status='hooks-refused')

# Refuse an overlap with the branch or the preserved factory routine.
for address, _, stock in (touch, stock_touch, publish_start, publish_update):
    use_plan(address, stock[0], stock[0])
    run('stock map=7', expected_touch_status='hooks-refused')

use_plan(0xffffffff, 0x7f, 0)
run('stock map=7', maps_applied=False, expected_touch_status='hooks-refused')
assert target.read_bytes() == original
print('PASS standalone multitouch, combined Maps, factory touch, invocation status and hook refusal')
