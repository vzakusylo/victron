import io
import json
import struct
import sys
import unittest
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

# Exercise the real HTTP handler without starting Venus D-Bus or binding a port.
dbus = MagicMock(DBusException=type('DBusException', (Exception,), {}))
with patch.dict(sys.modules, {name: MagicMock() for name in (
        'dbus.mainloop.glib', 'gi.repository', 'vedbus')} | {'dbus': dbus}):
    import emulator
    from emulator import Api

from solax import fixture


def post(options, path='/solax'):
    body = json.dumps(options).encode()
    responses = []
    request = SimpleNamespace(path=path, headers={'Content-Length': str(len(body))},
                              rfile=io.BytesIO(body), _send=lambda status, _: responses.append(status))
    Api.do_POST(request)
    status, = responses
    return status


class SolaxOptionsTest(unittest.TestCase):
    def setUp(self):
        fixture.reset()

    def test_scenario_options_reach_modbus_registers(self):
        self.assertEqual(post({'manual': True, 'offline': False, 'soc': 60, 'batteryDecivolts': 3700}), 200)
        pdu = fixture.exchange(struct.pack('>BHH', 4, 0, 0x26))
        registers = struct.unpack('>38H', pdu[2:])
        self.assertEqual((registers[0x1c], registers[0x14]), (60, 3700))

    def test_fc06_system_off_and_on_writes_are_modeled(self):
        unlock = struct.pack('>BHH', 6, 0x00, 2014)
        off = struct.pack('>BHH', 6, 0x1c, 0)
        on = struct.pack('>BHH', 6, 0x1c, 1)
        self.assertEqual(fixture.exchange(unlock), unlock)
        self.assertEqual(fixture.exchange(off), off)
        registers = struct.unpack('>38H', fixture.exchange(struct.pack('>BHH', 4, 0, 0x26))[2:])
        self.assertEqual(registers[9], 0)
        self.assertEqual(fixture.exchange(unlock), unlock)
        self.assertEqual(fixture.exchange(on), on)
        registers = struct.unpack('>38H', fixture.exchange(struct.pack('>BHH', 4, 0, 0x26))[2:])
        self.assertEqual(registers[9], 2)
        self.assertEqual([item['value'] for item in fixture.snapshot()['writeHistory'] if item['fc'] == 6],
                         [2014, 0, 2014, 1])
        self.assertEqual(fixture.snapshot()['rejectedWriteHistory'], [])

    def test_on_write_can_be_held_off_until_the_fixture_is_released(self):
        unlock = struct.pack('>BHH', 6, 0x00, 2014)
        off = struct.pack('>BHH', 6, 0x1c, 0)
        on = struct.pack('>BHH', 6, 0x1c, 1)
        self.assertEqual(post({'holdOffAfterOn': True}), 200)
        registers = struct.unpack('>38H', fixture.exchange(struct.pack('>BHH', 4, 0, 0x26))[2:])
        self.assertEqual(registers[9], 2)
        fixture.exchange(unlock)
        fixture.exchange(off)
        fixture.exchange(unlock)
        self.assertEqual(fixture.exchange(on), on)
        registers = struct.unpack('>38H', fixture.exchange(struct.pack('>BHH', 4, 0, 0x26))[2:])
        self.assertEqual(registers[9], 0)
        self.assertTrue(fixture.snapshot()['systemOn'])
        events = fixture.snapshot()['eventHistory']
        self.assertEqual(events[-1]['kind'], 'telemetry')
        self.assertEqual(events[-1]['runMode'], 0)
        self.assertEqual(post({'holdOffAfterOn': False}), 200)
        registers = struct.unpack('>38H', fixture.exchange(struct.pack('>BHH', 4, 0, 0x26))[2:])
        self.assertEqual(registers[9], 2)
        self.assertEqual(fixture.snapshot()['eventHistory'][-1]['runMode'], 2)

    def test_fc06_rejects_other_registers_and_values(self):
        before = fixture.snapshot()
        for address, value in [(0x00, 0), (0x00, 2015), (0x1c, 2), (0x1d, 0)]:
            with self.subTest(address=address, value=value):
                reply = fixture.exchange(struct.pack('>BHH', 6, address, value))
                self.assertEqual(reply, bytes((0x86, 3)))
        self.assertEqual(fixture.snapshot()['writeHistory'], [])
        after = fixture.snapshot()
        self.assertEqual(after['rejectedWriteSequence'], before['rejectedWriteSequence'] + 4)
        self.assertEqual([(item['address'], item['value']) for item in after['rejectedWriteHistory'][-4:]],
                         [(0, 0), (0, 2015), (0x1c, 2), (0x1d, 0)])

    def test_rejected_fc16_and_other_modbus_write_functions_are_audited_without_actuation(self):
        before = fixture.snapshot()
        invalid_fc16 = struct.pack('>BHHB13H', 16, 0x7c, 13, 26, 2, *([0] * 12))
        invalid_fc06 = struct.pack('>BHH', 6, 0x1c, 2)
        invalid_fc05 = struct.pack('>BHH', 5, 0x1c, 0xff00)
        for request in (invalid_fc16, invalid_fc06, invalid_fc05):
            fixture.exchange(request)
        after = fixture.snapshot()
        self.assertEqual(after['writeSequence'], before['writeSequence'])
        self.assertTrue(after['systemOn'])
        self.assertEqual(after['rejectedWriteSequence'], before['rejectedWriteSequence'] + 3)
        self.assertEqual([item['fc'] for item in after['rejectedWriteHistory'][-3:]], [16, 6, 5])

    def test_write_history_is_bounded_and_sequence_cursor_survives_trimming(self):
        unlock = struct.pack('>BHH', 6, 0x00, 2014)
        before = fixture.snapshot()
        for _ in range(205):
            fixture.exchange(unlock)
        snapshot = fixture.snapshot()
        self.assertEqual(snapshot['writeSequence'], before['writeSequence'] + 205)
        self.assertEqual(len(snapshot['writeHistory']), 200)
        self.assertEqual(snapshot['writeHistory'][0]['sequence'], before['writeSequence'] + 6)
        self.assertEqual(snapshot['writeHistory'][-1]['sequence'], before['writeSequence'] + 205)
        self.assertEqual(snapshot['writeEpoch'], before['writeEpoch'])
        fixture.reset()
        reset = fixture.snapshot()
        self.assertNotEqual(reset['writeEpoch'], snapshot['writeEpoch'])
        self.assertEqual(reset['writeSequence'], snapshot['writeSequence'])

    def test_invalid_options_are_rejected_without_partial_updates(self):
        self.assertEqual(post({'soc': 77}), 200)
        for invalid in [[], {'soc': True}, {'soc': 101}, {'soc': -1}, {'soc': 60.5},
                        {'soc': 60, 'batteryDecivolts': 65536}, {'batteryDecivolts': -1},
                        {'manual': 1}, {'offline': 'true'}, {'holdOffAfterOn': 1}, {'watts': 1}]:
            with self.subTest(invalid=invalid):
                self.assertEqual(post(invalid), 400)
                self.assertEqual(fixture.soc, 77)

    def test_reset_recovers_offline_services_before_resetting_outputs(self):
        events = []
        services = {'system': object()}
        failed = {'vebus': 'offline'}

        def build(name):
            events.append(('build', name))
            services[name] = object()

        def reset_outputs():
            self.assertEqual(failed, {})
            self.assertIn('vebus', services)
            events.append(('outputs', None))

        with patch.object(emulator, 'ready', True), \
                patch.object(emulator, 'services', services), \
                patch.object(emulator, 'failed', failed), \
                patch.object(emulator, 'build', side_effect=build), \
                patch.object(emulator, 'reset_outputs', side_effect=reset_outputs), \
                patch.object(emulator, 'set_bms_instance'), \
                patch.object(emulator, 'state', {}), \
                patch.object(emulator, 'forced', {}), \
                patch.object(emulator, 'stale_until', {}), \
                patch.object(emulator, 'bms', {}), \
                patch.object(emulator, 'writes', []), \
                patch.object(emulator.tuya, 'reset'):
            self.assertEqual(post({'outputs': True}, '/reset'), 200)

        self.assertEqual(events, [('build', 'vebus'), ('build', 'battery'), ('outputs', None)])


if __name__ == '__main__':
    unittest.main()
