#!/usr/bin/env python3
"""Read or write Venus OS settings over MQTT-over-websocket (Python stdlib only).

Venus OS exposes its MQTT broker at ws://HOST/websocket-mqtt (subprotocol "mqtt"); plain port 1883
is closed by default. This sets things that otherwise need the gui-v2 touch gestures, e.g.
the 5-second hold that unlocks the Superuser access level.

Usage:
  venus_mqtt.py HOST read [PATH ...]
  venus_mqtt.py HOST write PATH INT

PATH is under settings/0, e.g. Settings/System/SSHLocal. `read` without paths shows the access
settings (AccessLevel, SSHLocal, SecurityProfile).

First-time setup of a fresh device (see docs/rpi-venus-pi4.md):
  venus_mqtt.py <venus-pi-ip> write Settings/System/AccessLevel 2    # 2 = Superuser
  venus_mqtt.py <venus-pi-ip> write Settings/System/SSHLocal 1       # SSH on LAN
"""
import base64
import json
import os
import socket
import struct
import sys
import time

DEFAULT_PATHS = [
    "Settings/System/AccessLevel",
    "Settings/System/SSHLocal",
    "Settings/System/SecurityProfile",
]


class WS:
    """Just enough of a websocket client (RFC 6455) to carry binary MQTT frames."""

    def __init__(self, host, port=80):
        self.s = socket.create_connection((host, port), timeout=10)
        key = base64.b64encode(os.urandom(16)).decode()
        req = (f"GET /websocket-mqtt HTTP/1.1\r\nHost: {host}\r\nUpgrade: websocket\r\n"
               f"Connection: Upgrade\r\nSec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n"
               f"Sec-WebSocket-Protocol: mqtt\r\n\r\n")
        self.s.sendall(req.encode())
        resp = b""
        while b"\r\n\r\n" not in resp:
            chunk = self.s.recv(1024)
            if not chunk:
                raise RuntimeError("websocket handshake closed")
            resp += chunk
        head, self.buf = resp.split(b"\r\n\r\n", 1)
        status = head.split(b"\r\n")[0]
        if b" 101 " not in status:
            raise RuntimeError("websocket handshake failed: " + status.decode(errors="replace"))
        self.mbuf = b""

    def send(self, data):
        # Client frames must be masked.
        hdr = bytearray([0x82])
        n = len(data)
        if n < 126:
            hdr.append(0x80 | n)
        elif n < 65536:
            hdr.append(0x80 | 126)
            hdr += struct.pack(">H", n)
        else:
            hdr.append(0x80 | 127)
            hdr += struct.pack(">Q", n)
        mask = os.urandom(4)
        hdr += mask
        self.s.sendall(bytes(hdr) + bytes(b ^ mask[i % 4] for i, b in enumerate(data)))

    def _need(self, n):
        while len(self.buf) < n:
            chunk = self.s.recv(65536)
            if not chunk:
                raise EOFError
            self.buf += chunk
        out, self.buf = self.buf[:n], self.buf[n:]
        return out

    def _frame(self):
        b1, b2 = self._need(2)
        n = b2 & 0x7F
        if n == 126:
            n = struct.unpack(">H", self._need(2))[0]
        elif n == 127:
            n = struct.unpack(">Q", self._need(8))[0]
        if b2 & 0x80:
            mask = self._need(4)
            return b1 & 0x0F, bytes(b ^ mask[i % 4] for i, b in enumerate(self._need(n)))
        return b1 & 0x0F, self._need(n)

    def recv_mqtt(self):
        """Return one complete MQTT packet (MQTT packets may span websocket frames)."""
        while True:
            pkt = self._parse()
            if pkt is not None:
                return pkt
            op, data = self._frame()
            if op == 0x8:
                raise EOFError("websocket closed")
            if op in (0x0, 0x1, 0x2):
                self.mbuf += data

    def _parse(self):
        b = self.mbuf
        mult, length, i = 1, 0, 1
        while True:
            if i >= len(b):
                return None
            d = b[i]
            length += (d & 0x7F) * mult
            mult *= 128
            i += 1
            if not d & 0x80:
                break
        if len(b) < i + length:
            return None
        pkt, self.mbuf = b[:i + length], b[i + length:]
        return pkt


def _len(n):
    out = bytearray()
    while True:
        d, n = n % 128, n // 128
        out.append(d | (0x80 if n else 0))
        if not n:
            return bytes(out)


def _str(x):
    x = x.encode() if isinstance(x, str) else x
    return struct.pack(">H", len(x)) + x


class Venus:
    def __init__(self, host):
        self.ws = WS(host)
        # CONNECT, MQTT 3.1.1, clean session, keepalive 60 s
        body = _str("MQTT") + bytes([4, 0x02]) + struct.pack(">H", 60) + _str("venus-setup-%d" % os.getpid())
        self.ws.send(bytes([0x10]) + _len(len(body)) + body)
        pkt = self.ws.recv_mqtt()
        if pkt[0] != 0x20 or pkt[-1] != 0:
            raise RuntimeError("CONNACK refused: %r" % pkt)
        self.pid = 0
        self.portal = self._portal_id()

    def subscribe(self, topic):
        self.pid += 1
        body = struct.pack(">H", self.pid) + _str(topic) + b"\x00"
        self.ws.send(bytes([0x82]) + _len(len(body)) + body)

    def publish(self, topic, payload=""):
        body = _str(topic) + payload.encode()
        self.ws.send(bytes([0x30]) + _len(len(body)) + body)

    def collect(self, seconds, want=()):
        """Gather PUBLISH messages for up to `seconds`; stop early once every topic in `want` arrived."""
        got = {}
        self.ws.s.settimeout(0.5)
        end = time.time() + seconds
        while time.time() < end:
            try:
                pkt = self.ws.recv_mqtt()
            except socket.timeout:
                continue
            if pkt[0] >> 4 != 3:
                continue
            i = 1
            while pkt[i] & 0x80:
                i += 1
            i += 1
            tl = struct.unpack(">H", pkt[i:i + 2])[0]
            topic = pkt[i + 2:i + 2 + tl].decode()
            got[topic] = pkt[i + 2 + tl:].decode(errors="replace")
            if want and all(any(t.endswith(w) for t in got) for w in want):
                break
        return got

    def _portal_id(self):
        # The broker publishes N/<portal id>/system/0/Serial; the id is needed for every W/ and R/ topic.
        self.subscribe("N/+/system/0/Serial")
        got = self.collect(8, ["system/0/Serial"])
        topic = next((t for t in got if t.endswith("system/0/Serial")), None)
        if not topic:
            raise RuntimeError("no portal id received (is this a Venus OS device with MQTT on?)")
        return topic.split("/")[1]

    def read(self, paths):
        for p in paths:
            self.subscribe(f"N/{self.portal}/settings/0/{p}")
        self.publish(f"R/{self.portal}/keepalive")
        for p in paths:
            self.publish(f"R/{self.portal}/settings/0/{p}")
        got = self.collect(6, paths)
        return {p: got.get(f"N/{self.portal}/settings/0/{p}", "(no answer)") for p in paths}

    def write(self, path, value):
        self.publish(f"W/{self.portal}/settings/0/{path}", json.dumps({"value": value}))


def main(argv):
    if len(argv) < 2 or argv[1] not in ("read", "write") or (argv[1] == "write" and len(argv) != 4):
        print(__doc__)
        return 2
    host, cmd = argv[0], argv[1]
    v = Venus(host)
    print("portal id:", v.portal)
    if cmd == "write":
        path, value = argv[2], int(argv[3])
        v.write(path, value)
        print("wrote", path, "=", value)
        time.sleep(1.5)
        paths = [path]
    else:
        paths = argv[2:] or DEFAULT_PATHS
    for p, val in v.read(paths).items():
        print(p, "=", val)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
