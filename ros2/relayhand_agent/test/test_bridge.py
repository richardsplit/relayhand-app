"""Tests for the robot agent without ROS: the teleop mapping, and the bridge
against a real dispatch server (started here) with a scripted operator.

Run from the repository root:  npm run test:agent
Needs: node, and `pip install websocket-client`.
"""
import json
import os
import random
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))
ROOT = os.path.abspath(os.path.join(HERE, '..', '..', '..'))

import websocket  # noqa: E402
from relayhand_agent.bridge import DispatchBridge  # noqa: E402
from relayhand_agent.teleop import Teleop  # noqa: E402


def check(cond, what):
    if not cond:
        raise AssertionError(what)


def test_teleop():
    now = [100.0]
    t = Teleop(linear_speed=0.05, step_duration=0.25, clock=lambda: now[0])
    check(t.apply({'action': 'move', 'dir': 'forward'}) is None, 'ignores commands before takeover')
    t.enable()
    check(t.apply({'action': 'move', 'dir': 'forward'}) == 'move', 'move accepted')
    check(t.velocity() == (0.05, 0.0, 0.0), 'forward is +x')
    now[0] += 0.3
    check(t.velocity() == (0.0, 0.0, 0.0), 'step ends by itself (deadman)')
    t.apply({'action': 'move', 'dir': 'down'})
    check(t.velocity() == (0.0, 0.0, -0.05), 'down is -z')
    t.apply({'action': 'stop'})
    check(t.velocity() == (0.0, 0.0, 0.0), 'stop is immediate')
    check(t.apply({'action': 'move', 'dir': 'sideways'}) is None, 'unknown direction ignored')
    t.apply({'action': 'grip'}); check(t.gripper_closed, 'grip closes')
    t.apply({'action': 'grip'}); check(not t.gripper_closed, 'grip again opens')
    t.apply({'action': 'move', 'dir': 'left'}); t.disable()
    check(t.velocity() == (0.0, 0.0, 0.0), 'release stops motion')
    print('PASS teleop mapping')


def api(base, path, body=None, token=None):
    req = urllib.request.Request(base + path, data=json.dumps(body).encode() if body is not None else None,
                                 method='POST' if body is not None else 'GET')
    req.add_header('content-type', 'application/json')
    if token:
        req.add_header('authorization', 'Bearer ' + token)
    with urllib.request.urlopen(req) as r:
        return json.loads(r.read())


class Events:
    def __init__(self):
        self.items, self.cv = [], threading.Condition()

    def add(self, *e):
        with self.cv:
            self.items.append(e)
            self.cv.notify_all()

    def wait(self, pred, timeout=5):
        end = time.time() + timeout
        with self.cv:
            while True:
                for e in self.items:
                    if pred(e):
                        self.items.remove(e)
                        return e
                left = end - time.time()
                if left <= 0:
                    raise AssertionError('timed out waiting; have %r' % self.items)
                self.cv.wait(left)


def test_bridge():
    port = 19000 + random.randint(0, 900)
    data = tempfile.mkdtemp(prefix='relayhand-agent-')
    env = dict(os.environ, PORT=str(port), DATA_DIR=data)
    srv = subprocess.Popen(['node', os.path.join(ROOT, 'server.js')], env=env)
    base, wsurl = 'http://localhost:%d' % port, 'ws://localhost:%d/ws' % port
    bridges = []
    try:
        for _ in range(50):
            try:
                urllib.request.urlopen(base + '/api/health'); break
            except Exception:
                time.sleep(0.1)
        owner = api(base, '/api/signup', {'email': 'o@example.test', 'password': 'correct-horse', 'role': 'owner', 'name': 'Owner'})
        op = api(base, '/api/signup', {'email': 'p@example.test', 'password': 'correct-horse', 'role': 'operator', 'name': 'Op'})
        added = api(base, '/api/owner/robots', {'name': 'Arm A', 'model': 'SO-100 arm', 'site': 'Sofia BG'}, owner['token'])
        rid, key = added['robot']['id'], added['key']

        # Wrong key: the bridge gives up instead of hammering the server.
        bad = Events()
        b0 = DispatchBridge(wsurl, rid, 'rk_wrong', on_fatal=lambda r: bad.add('fatal', r)).start(); bridges.append(b0)
        bad.wait(lambda e: e[0] == 'fatal')
        b0._thread.join(timeout=2)
        check(b0.fatal and not b0._thread.is_alive(), 'bridge stopped for good')
        print('PASS wrong key refused, no retry')

        # Right key: a full takeover, command, ack and handback.
        ev = Events()
        teleop = Teleop()
        b = DispatchBridge(wsurl, rid, key, 'SO-100 arm', 'Sofia BG',
                           on_connection=lambda up: ev.add('conn', up),
                           on_takeover=lambda sid: (teleop.enable(), ev.add('takeover', sid)),
                           on_cmd=lambda c: (teleop.apply(c), ev.add('cmd', c)),
                           on_release=lambda: (teleop.disable(), ev.add('release'))).start()
        bridges.append(b)
        ev.wait(lambda e: e == ('conn', True))

        opq = Events()
        ows = websocket.WebSocket(); ows.connect(wsurl)
        ows.send(json.dumps({'type': 'hello', 'role': 'operator', 'token': op['token']}))
        def reader():
            try:
                while True:
                    opq.add(json.loads(ows.recv()))
            except Exception:
                pass
        threading.Thread(target=reader, daemon=True).start()

        check(b.request_help('Grasp failed 3 times'), 'help sent')
        q = opq.wait(lambda m: m[0]['type'] == 'queue' and m[0]['queue'])[0]
        check(q['queue'][0]['name'] == 'Arm A', 'queue shows robot name')
        ows.send(json.dumps({'type': 'accept', 'requestId': q['queue'][0]['id']}))
        ev.wait(lambda e: e[0] == 'takeover')
        opq.wait(lambda m: m[0]['type'] == 'session_start')

        ows.send(json.dumps({'type': 'cmd', 'action': 'move', 'dir': 'forward', 'n': 1}))
        c = ev.wait(lambda e: e[0] == 'cmd')[1]
        check(c == {'action': 'move', 'dir': 'forward', 'n': 1}, 'command relayed: %r' % c)
        check(teleop.velocity()[0] > 0, 'arm moving forward')
        b.send_state({'mode': 'teleop', 'gripper': False, 'joints': {'shoulder': 0.1}}, 1)
        st = opq.wait(lambda m: m[0]['type'] == 'state' and m[0].get('ack') == 1)[0]
        check(st['state']['joints']['shoulder'] == 0.1, 'telemetry reaches operator')

        ows.send(json.dumps({'type': 'handback'}))
        ev.wait(lambda e: e[0] == 'release')
        check(teleop.velocity() == (0.0, 0.0, 0.0), 'stopped after handback')
        end = opq.wait(lambda m: m[0]['type'] == 'session_end')[0]
        check(end['outcome'] == 'handback', 'handed back')
        print('PASS bridge: help, takeover, command, telemetry, handback')

        # Owner rotates the key: the robot is dropped and the bridge stops retrying.
        api(base, '/api/owner/robots/%s/key' % rid, {}, owner['token'])
        ev.wait(lambda e: e == ('conn', False))
        time.sleep(0.5)
        check(b.fatal, 'bridge reports the key change')
        print('PASS key change disconnects the robot')
        ows.close()
    finally:
        for x in bridges:
            x.stop()
        srv.terminate()


if __name__ == '__main__':
    test_teleop()
    test_bridge()
