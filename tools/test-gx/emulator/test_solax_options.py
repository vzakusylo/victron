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
    from emulator import Api

from solax import fixture


def post(options):
    body = json.dumps(options).encode()
    responses = []
    request = SimpleNamespace(path='/solax', headers={'Content-Length': str(len(body))},
                              rfile=io.BytesIO(body), _send=lambda status, _: responses.append(status))
    Api.do_POST(request)
    status, = responses
    return status


class SolaxOptionsTest(unittest.TestCase):
    def test_scenario_options_reach_modbus_registers(self):
        self.assertEqual(post({'manual': True, 'offline': False, 'soc': 60, 'batteryDecivolts': 3700}), 200)
        pdu = fixture.exchange(struct.pack('>BHH', 4, 0, 0x26))
        registers = struct.unpack('>38H', pdu[2:])
        self.assertEqual((registers[0x1c], registers[0x14]), (60, 3700))

    def test_invalid_options_are_rejected_without_partial_updates(self):
        self.assertEqual(post({'soc': 77}), 200)
        for invalid in [[], {'soc': True}, {'soc': 101}, {'soc': -1}, {'soc': 60.5},
                        {'soc': 60, 'batteryDecivolts': 65536}, {'batteryDecivolts': -1},
                        {'manual': 1}, {'offline': 'true'}, {'watts': 1}]:
            with self.subTest(invalid=invalid):
                self.assertEqual(post(invalid), 400)
                self.assertEqual(fixture.soc, 77)


if __name__ == '__main__':
    unittest.main()
