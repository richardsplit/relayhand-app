"""WebSocket link between a robot and the Relayhand dispatch server.
No ROS imports, so it can be tested and reused without ROS.

The bridge connects, says hello with the robot's id and key, reconnects with
backoff when the network drops, and calls back into the robot for each
message from the server. It stops for good if the server refuses the key.
"""
import json
import logging
import random
import threading
import time

import websocket  # pip install websocket-client

log = logging.getLogger('relayhand.bridge')

# Close codes from the server that mean "do not retry with the same key".
FATAL_CODES = {4001: 'robot id or key refused', 4003: 'key changed or robot removed by its owner'}


class DispatchBridge:
    def __init__(self, url, robot_id, robot_key, model='', site='',
                 on_takeover=None, on_cmd=None, on_release=None, on_escalated=None, on_hold=None,
                 on_connection=None, on_fatal=None):
        self.url, self.robot_id, self.robot_key = url, robot_id, robot_key
        self.model, self.site = model, site
        self.cb = dict(takeover=on_takeover, cmd=on_cmd, release=on_release, escalated=on_escalated,
                       hold=on_hold, connection=on_connection, fatal=on_fatal)
        self.connected = False
        self.fatal = None
        self._ws = None
        self._stop = threading.Event()
        self._thread = None
        self._send_lock = threading.Lock()

    # ---- lifecycle ----
    def start(self):
        self._thread = threading.Thread(target=self._loop, name='relayhand-bridge', daemon=True)
        self._thread.start()
        return self

    def stop(self):
        self._stop.set()
        ws = self._ws
        if ws:
            try:
                ws.close()
            except Exception:
                pass
        if self._thread:
            self._thread.join(timeout=3)

    def _call(self, name, *args):
        fn = self.cb.get(name)
        if fn:
            try:
                fn(*args)
            except Exception:
                log.exception('callback %s failed', name)

    def _loop(self):
        delay = 1.0
        while not self._stop.is_set():
            close = {}
            self._ws = websocket.WebSocketApp(
                self.url,
                on_open=self._on_open,
                on_message=self._on_message,
                on_close=lambda ws, code, reason: close.update(code=code, reason=reason),
                on_error=lambda ws, err: log.warning('dispatch link error: %s', err),
            )
            started = time.monotonic()
            self._ws.run_forever(ping_interval=10, ping_timeout=5)
            if self.connected:
                self.connected = False
                self._call('connection', False)
            code = close.get('code')
            if code in FATAL_CODES:
                self.fatal = FATAL_CODES[code]
                log.error('dispatch server closed the link: %s. Not retrying.', self.fatal)
                self._call('fatal', self.fatal)
                return
            if self._stop.is_set():
                return
            if time.monotonic() - started > 30:
                delay = 1.0   # it was a healthy connection; start backoff again
            wait = delay * (0.8 + 0.4 * random.random())
            log.info('reconnecting to dispatch in %.1f s', wait)
            self._stop.wait(wait)
            delay = min(delay * 2, 30.0)

    def _on_open(self, ws):
        self._send({'type': 'hello', 'role': 'robot', 'id': self.robot_id, 'key': self.robot_key,
                    'model': self.model, 'site': self.site})

    def _on_message(self, ws, raw):
        try:
            m = json.loads(raw)
        except ValueError:
            return
        t = m.get('type')
        if t == 'welcome':
            self.connected = True
            self._call('connection', True)
        elif t == 'takeover':
            self._call('takeover', m.get('sessionId'))
        elif t == 'cmd':
            self._call('cmd', m.get('cmd') or {})
        elif t in ('release', 'escalated', 'hold'):
            self._call(t)
        elif t == 'error':
            log.error('dispatch: %s', m.get('message'))

    # ---- robot -> server ----
    def _send(self, msg):
        ws = self._ws
        if not ws or not ws.sock or not ws.sock.connected:
            return False
        with self._send_lock:
            try:
                ws.send(json.dumps(msg))
                return True
            except Exception as e:
                log.warning('send failed: %s', e)
                return False

    def request_help(self, reason):
        return self._send({'type': 'help', 'reason': str(reason)[:120]})

    def resolved(self):
        return self._send({'type': 'resolved'})

    def send_state(self, state, ack=None):
        msg = {'type': 'state', 'state': state}
        if ack:
            msg['ack'] = ack
        return self._send(msg)
