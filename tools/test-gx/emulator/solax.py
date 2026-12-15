"""Synthetic SolaX Modbus TCP endpoint. Never connects to an inverter."""
import socketserver
import struct
import threading
import time
import uuid


class Fixture:
    def __init__(self):
        self.lock = threading.Lock()
        self.use_mode = 0
        self.system_on = True
        self.on_attempted = False
        self.soc = 77
        self.battery_decivolts = 3787
        self.offline = False
        self.feedback = False
        self.peak_grid_w = None
        self.hold_off_after_on = False
        self.target = 0
        self.until = 0
        self.refresh_at = None
        self.ended_at = None
        self.expiry_observed_at = None
        self.last = None
        self.count = 0
        self.write_sequence = 0
        self.write_epoch = uuid.uuid4().hex
        self.history = []
        self.write_history = []
        self.rejected_write_sequence = 0
        self.rejected_write_epoch = uuid.uuid4().hex
        self.rejected_write_history = []
        self.event_sequence = 0
        self.event_epoch = uuid.uuid4().hex
        self.event_history = []

    def reset(self):
        with self.lock:
            self.use_mode = 0
            self.system_on = True
            self.on_attempted = False
            self.soc = 77
            self.battery_decivolts = 3787
            self.offline = False
            self.feedback = False
            self.peak_grid_w = None
            self.hold_off_after_on = False
            self.target = 0
            self.until = 0
            self.refresh_at = None
            self.ended_at = None
            self.expiry_observed_at = None
            self.last = None
            self.count = 0
            self.write_epoch = uuid.uuid4().hex
            self.history.clear()
            self.write_history.clear()
            self.rejected_write_epoch = uuid.uuid4().hex
            self.rejected_write_history.clear()
            self.event_sequence = 0
            self.event_epoch = uuid.uuid4().hex
            self.event_history.clear()

    def configure(self, body):
        bounds = {'soc': 100, 'batteryDecivolts': 65535}
        if not isinstance(body, dict) or any(
                not (type(value) is bool if key in ('manual', 'offline', 'holdOffAfterOn', 'feedback')
                     else key in bounds and type(value) is int and 0 <= value <= bounds[key])
                for key, value in body.items()):
            raise ValueError('invalid synthetic SolaX options')
        with self.lock:
            if 'manual' in body:
                self.use_mode = 3 if body['manual'] else 0
            if 'offline' in body:
                self.offline = body['offline']
            if 'feedback' in body:
                self.feedback = body['feedback']
                self.peak_grid_w = None
            if 'holdOffAfterOn' in body:
                self.hold_off_after_on = body['holdOffAfterOn']
            if 'soc' in body:
                self.soc = body['soc']
            if 'batteryDecivolts' in body:
                self.battery_decivolts = body['batteryDecivolts']
            if body.get('offline') is True:
                return dict(count=self.count, writeSequence=self.write_sequence, writeEpoch=self.write_epoch,
                            rejectedWriteSequence=self.rejected_write_sequence,
                            rejectedWriteEpoch=self.rejected_write_epoch,
                            leaseRemainingS=max(0, self.until - time.monotonic()))
            return None

    def _delivered_w(self, now):
        running = self.system_on and not (self.hold_off_after_on and self.on_attempted)
        return -self.target if self.feedback and running and now < self.until else 0

    def delivered_w(self):
        with self.lock:
            now = time.monotonic()
            if self.feedback and self.refresh_at is not None and self.ended_at is None and now >= self.until:
                self.ended_at = self.until
                self.expiry_observed_at = now
            return self._delivered_w(now)

    def observe_grid(self, watts):
        with self.lock:
            if self.feedback and (self.peak_grid_w is None or watts > self.peak_grid_w):
                self.peak_grid_w = watts

    def snapshot(self):
        with self.lock:
            now = time.monotonic()
            return dict(count=self.count, last=self.last, history=self.history[-4:], leaseClockS=now,
                        deliveredW=self._delivered_w(now), peakGridW=self.peak_grid_w,
                        target=self.target if now < self.until else 0,
                        leaseRemainingS=max(0, self.until - now),
                        leaseEndElapsedS=None if self.ended_at is None else self.ended_at - self.refresh_at,
                        expiryObservedElapsedS=(None if self.expiry_observed_at is None
                                                else self.expiry_observed_at - self.refresh_at),
                        writeSequence=self.write_sequence, writeEpoch=self.write_epoch,
                        writeHistory=self.write_history[-200:],
                        rejectedWriteSequence=self.rejected_write_sequence,
                        rejectedWriteEpoch=self.rejected_write_epoch,
                        rejectedWriteHistory=self.rejected_write_history[-200:],
                        eventSequence=self.event_sequence, eventEpoch=self.event_epoch,
                        eventHistory=self.event_history[-500:],
                        systemOn=self.system_on, holdOffAfterOn=self.hold_off_after_on,
                        useMode=self.use_mode, offline=self.offline)

    def record_event(self, item):
        self.event_sequence += 1
        self.event_history.append(dict(eventSequence=self.event_sequence, **item))
        del self.event_history[:-500]

    def record_write(self, item):
        self.write_sequence += 1
        at = time.monotonic()
        self.write_history.append(dict(sequence=self.write_sequence, at=at, **item))
        del self.write_history[:-200]
        self.record_event(dict(kind='write', at=at, **item))

    def record_rejected_write(self, fc, address, value):
        self.rejected_write_sequence += 1
        item = dict(sequence=self.rejected_write_sequence, fc=fc, address=address, value=value)
        self.rejected_write_history.append(item)
        del self.rejected_write_history[:-200]
        self.record_event(dict(kind='rejected-write', fc=fc, address=address))

    def exchange(self, pdu):
        with self.lock:
            if self.offline:
                return None
            fc, address, count = struct.unpack('>BHH', pdu[:5])
            if (fc, address, count) == (16, 0x7c, 13) and len(pdu) == 32 and pdu[5] == 26:
                words = struct.unpack('>13H', pdu[6:])
                watts = struct.unpack('<i', struct.pack('<HH', *words[2:4]))[0]
                if any(words) and (not -500 <= watts <= 0 or words[:2] != (1, 1)
                        or words[4:] != (0, 0, 30, 0, 0, 0, 0, 0, 30)):
                    self.record_rejected_write(fc, address, None)
                    return bytes((fc | 128, 3))
                now = time.monotonic()
                if any(words):
                    self.refresh_at, self.until = now, now + words[6]
                    self.ended_at = self.expiry_observed_at = None
                else:
                    if self.refresh_at is not None and self.ended_at is None:
                        self.ended_at = min(now, self.until)
                    self.until = 0
                self.target = watts
                self.count += 1
                self.last = watts
                self.history.append(dict(watts=watts, at=now))
                del self.history[:-4]
                self.record_write(dict(fc=16, address=address, target=watts, release=not any(words)))
                return pdu[:5]
            if fc == 6 and len(pdu) == 5:
                value = count
                if (address, value) not in ((0x00, 2014), (0x1c, 0), (0x1c, 1)):
                    self.record_rejected_write(fc, address, value)
                    return bytes((fc | 128, 3))
                self.record_write(dict(fc=6, address=address, value=value))
                if address == 0x1c:
                    self.system_on = value == 1
                    self.on_attempted = value == 1
                return pdu
            leased = time.monotonic() < self.until
            if (fc, address, count) == (4, 0, 0x26):
                run_mode = 0 if not self.system_on or self.hold_off_after_on and self.on_attempted else 20 if leased else 2
                self.record_event(dict(kind='telemetry', fc=fc, address=address, runMode=run_mode))
                values = {0: 2312, 1: 8, 2: 190, 7: 5002, 8: 15, 9: run_mode,
                          0x14: self.battery_decivolts, 0x15: 0xfff5, 0x16: 0xfe43,
                          0x1c: self.soc, 0x24: 15, 0x25: 15}
                if self.feedback:
                    delivered = self._delivered_w(time.monotonic())
                    grid_current = round(delivered * 100 / values[0])
                    battery_current = round(-delivered * 100 / self.battery_decivolts) if self.battery_decivolts else 0
                    values.update({1: grid_current, 2: delivered,
                                   0x15: battery_current & 65535, 0x16: -delivered & 65535})
            elif (fc, address, count) == (4, 0x100, 14):
                watts = self.target if leased else 0
                values = {0: int(leased), 1: int(not leased),
                          2: watts & 65535, 3: (watts >> 16) & 65535}
            elif (fc, address, count) == (3, 0x8b, 7):
                values = {0: self.use_mode, 5: 30, 6: 30}
            else:
                if fc in (5, 6, 15, 16, 22, 23):
                    self.record_rejected_write(fc, address, count)
                return bytes((fc | 128, 2))
            return bytes((fc, count * 2)) + struct.pack(f'>{count}H', *(values.get(i, 0) for i in range(count)))


fixture = Fixture()


class Handler(socketserver.StreamRequestHandler):
    def handle(self):
        while True:
            header = self.rfile.read(7)
            if len(header) != 7:
                return
            transaction, protocol, length, unit = struct.unpack('>HHHB', header)
            if protocol or unit != 1 or not 6 <= length <= 254:
                return
            request = self.rfile.read(length - 1)
            if len(request) != length - 1:
                return
            reply = fixture.exchange(request)
            if reply is None:
                return
            self.wfile.write(struct.pack('>HHHB', transaction, 0, len(reply) + 1, unit) + reply)


def start():
    server = socketserver.ThreadingTCPServer(('0.0.0.0', 502), Handler)
    server.daemon_threads = True
    threading.Thread(target=server.serve_forever, daemon=True).start()
