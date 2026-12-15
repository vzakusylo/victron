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


LEASE_500W = struct.pack('>BHHB13H', 16, 0x7c, 13, 26, 1, 1, 65036, 65535,
                         0, 0, 30, 0, 0, 0, 0, 0, 30)


def post_response(options, path='/solax'):
    body = json.dumps(options).encode()
    responses = []
    request = SimpleNamespace(path=path, headers={'Content-Length': str(len(body))},
                              rfile=io.BytesIO(body), _send=lambda status, result: responses.append((status, result)))
    Api.do_POST(request)
    response, = responses
    return response


def post(options, path='/solax'):
    return post_response(options, path)[0]


class SolaxOptionsTest(unittest.TestCase):
    def setUp(self):
        fixture.reset()

    def test_scenario_options_reach_modbus_registers(self):
        self.assertEqual(post({'manual': True, 'offline': False, 'soc': 60, 'batteryDecivolts': 3700}), 200)
        pdu = fixture.exchange(struct.pack('>BHH', 4, 0, 0x26))
        registers = struct.unpack('>38H', pdu[2:])
        self.assertEqual((registers[0x1c], registers[0x14]), (60, 3700))

    def test_delivery_unloads_ess_then_reduces_grid_when_ess_is_limited(self):
        command = LEASE_500W
        with patch('solax.time.monotonic', return_value=100) as clock, \
                patch.object(emulator, 'state', {**emulator.DEFAULTS, 'load_w': 7000}), \
                patch.object(emulator, 'computed', {}), patch.object(emulator, 'forced', {}), \
                patch.object(emulator, 'settings_value', side_effect=[4850, -1] * 5):
            self.assertEqual(fixture.exchange(command), command[:5])
            emulator.physics(0)
            self.assertEqual((emulator.computed['grid_w'], emulator.computed['batt_w']), (4850, -2150))

            self.assertEqual(post({'feedback': True}), 200)
            emulator.physics(0)
            self.assertEqual((emulator.computed['grid_w'], emulator.computed['batt_w']), (4850, -1650))
            telemetry = fixture.exchange(struct.pack('>BHH', 4, 0, 0x26))
            self.assertEqual(struct.unpack_from('>h', telemetry, 2 + 2 * 2)[0], 500)

            emulator.state['bms_max_discharge_a'] = 30  # 1500 W at 50 V
            emulator.physics(0)
            self.assertEqual((emulator.computed['grid_w'], emulator.computed['batt_w']), (5000, -1500))
            clock.return_value = 129.5
            self.assertEqual(post({'offline': True}), 200)
            self.assertIsNone(fixture.exchange(command))
            emulator.physics(0)
            self.assertEqual(emulator.computed['grid_w'], 5000)
            self.assertEqual(fixture.snapshot()['leaseRemainingS'], 0.5)

            clock.return_value = 130.25
            emulator.physics(0)
            self.assertEqual((emulator.computed['grid_w'], emulator.computed['batt_w']), (5500, -1500))
            snapshot = fixture.snapshot()
            self.assertEqual((snapshot['target'], snapshot['deliveredW'], snapshot['count']), (0, 0, 1))
            self.assertEqual((snapshot['leaseEndElapsedS'], snapshot['expiryObservedElapsedS']), (30, 30.25))

    def test_release_timing_uses_latest_accepted_refresh(self):
        command = LEASE_500W
        release = command[:6] + bytes(26)
        with patch('solax.time.monotonic', return_value=100) as clock:
            fixture.exchange(command)
            clock.return_value = 110
            fixture.exchange(command)
            clock.return_value = 117
            self.assertEqual(fixture.snapshot()['leaseRemainingS'], 23)
            fixture.exchange(release)
            clock.return_value = 150
            snapshot = fixture.snapshot()
            self.assertEqual((snapshot['leaseEndElapsedS'], snapshot['leaseRemainingS']), (7, 0))
            self.assertIsNone(snapshot['expiryObservedElapsedS'])

    def test_feedback_currents_match_delivered_power(self):
        self.assertEqual(post({'feedback': True, 'batteryDecivolts': 3787}), 200)
        telemetry = struct.pack('>BHH', 4, 0, 0x26)
        with patch('solax.time.monotonic', return_value=100) as clock:
            fixture.exchange(LEASE_500W)
            registers = struct.unpack('>38h', fixture.exchange(telemetry)[2:])
            self.assertEqual(registers[:3], (2312, 22, 500))
            self.assertEqual(registers[0x14:0x17], (3787, -13, -500))

            clock.return_value = 130
            registers = struct.unpack('>38h', fixture.exchange(telemetry)[2:])
            self.assertEqual(registers[:3], (2312, 0, 0))
            self.assertEqual(registers[0x14:0x17], (3787, 0, 0))

    def test_offline_post_captures_last_accepted_and_rejected_writes(self):
        invalid = struct.pack('>BHH', 6, 0x1c, 2)
        with patch('solax.time.monotonic', return_value=100) as clock:
            fixture.exchange(LEASE_500W)
            before = fixture.snapshot()
            clock.return_value = 110
            fixture.exchange(LEASE_500W)
            fixture.exchange(invalid)
            clock.return_value = 112
            lock = fixture.lock
            lock_probe = MagicMock()
            lock_probe.__enter__.side_effect = lock.acquire

            def after_offline_unlock(*_):
                lock.release()
                lock_probe.__exit__.side_effect = lambda *_: lock.release()
                with patch.object(fixture, 'lock', lock):
                    self.assertIsNone(fixture.exchange(LEASE_500W))
                    self.assertIsNone(fixture.exchange(invalid))
                    fixture.configure({'offline': False})
                    fixture.exchange(LEASE_500W)
                    fixture.exchange(invalid)

            lock_probe.__exit__.side_effect = after_offline_unlock
            with patch.object(fixture, 'lock', lock_probe):
                status, response = post_response({'offline': True})
            self.assertEqual(status, 200)
            baseline = response['offlineBaseline']
            self.assertEqual(baseline['writeSequence'], before['writeSequence'] + 1)
            self.assertEqual(baseline['rejectedWriteSequence'], before['rejectedWriteSequence'] + 1)
            self.assertEqual(baseline['leaseRemainingS'], 28)
            after = fixture.snapshot()
            self.assertEqual(after['writeSequence'], baseline['writeSequence'] + 1)
            self.assertEqual(after['rejectedWriteSequence'], baseline['rejectedWriteSequence'] + 1)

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
