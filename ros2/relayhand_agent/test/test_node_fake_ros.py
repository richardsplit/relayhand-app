"""Runs the ROS 2 node's logic with stand-ins for rclpy and the message types,
so it can be checked on a machine without ROS. A real ROS 2 run is still needed
before trusting it on hardware.
"""
import os
import sys
import types
from types import SimpleNamespace as NS

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))


def msg_type(type_name, **fields):
    def init(self, **kw):
        for k, v in fields.items():
            setattr(self, k, v() if callable(v) else v)
        for k, v in kw.items():
            setattr(self, k, v)
    return type(type_name, (), {'__init__': init})


def install_fakes(params):
    published = []

    class Pub:
        def __init__(self, topic): self.topic = topic
        def publish(self, m): published.append((self.topic, m))

    class Node:
        def __init__(self, name): self.subs, self.timers = {}, []
        def declare_parameter(self, k, default): return NS(value=params.get(k, default))
        def create_publisher(self, t, topic, qos): return Pub(topic)
        def create_subscription(self, t, topic, cb, qos): self.subs[topic] = cb
        def create_timer(self, period, cb): self.timers.append(cb)
        def get_logger(self): return NS(info=lambda *a: None, error=lambda *a: None)
        def get_clock(self): return NS(now=lambda: NS(to_msg=lambda: 'stamp'))
        def destroy_node(self): pass

    rclpy = types.ModuleType('rclpy')
    sys.modules['rclpy'] = rclpy
    sys.modules['rclpy.node'] = NS(Node=Node)
    sys.modules['rclpy.qos'] = NS(QoSProfile=lambda **k: k, DurabilityPolicy=NS(TRANSIENT_LOCAL=1), ReliabilityPolicy=NS(RELIABLE=1))
    sys.modules['std_msgs'] = types.ModuleType('std_msgs')
    sys.modules['std_msgs.msg'] = NS(String=msg_type('String', data=''), Empty=msg_type('Empty'), Bool=msg_type('Bool', data=False))
    sys.modules['sensor_msgs'] = types.ModuleType('sensor_msgs')
    sys.modules['sensor_msgs.msg'] = NS(JointState=msg_type('JointState', name=list, position=list))
    sys.modules['geometry_msgs'] = types.ModuleType('geometry_msgs')
    twist = lambda: NS(linear=NS(x=0.0, y=0.0, z=0.0))
    sys.modules['geometry_msgs.msg'] = NS(TwistStamped=msg_type('TwistStamped', header=lambda: NS(stamp=None, frame_id=''), twist=twist))
    return published


class FakeBridge:
    def __init__(self, *a, **cb):
        self.cb, self.sent, self.help = cb, [], []
    def start(self): return self
    def stop(self): pass
    def request_help(self, r): self.help.append(r); return True
    def resolved(self): return True
    def send_state(self, s, ack=None): self.sent.append((s, ack)); return True


def main():
    published = install_fakes({'robot_id': 'rb-1', 'robot_key': 'rk_x', 'linear_speed': 0.1})
    from relayhand_agent import node as node_mod
    node_mod.DispatchBridge = FakeBridge
    n = node_mod.RelayhandAgent()
    b = n.bridge
    tick, push = n.timers
    modes = lambda: [m.data for t, m in published if t == '~/mode']
    twists = lambda: [(m.twist.linear.x, m.twist.linear.y, m.twist.linear.z) for t, m in published if t == '~/cmd_twist']

    assert modes() == ['offline']
    b.cb['on_connection'](True); assert modes()[-1] == 'autonomous'
    n.subs['~/request_help'](NS(data='Grasp failed')); assert b.help == ['Grasp failed'] and modes()[-1] == 'waiting'
    n.subs['joint_states'](NS(name=['shoulder', 'elbow'], position=[0.12341, -1.5]))
    b.cb['on_takeover']('s1'); assert modes()[-1] == 'teleop'
    assert b.sent[-1][0]['joints'] == {'shoulder': 0.1234, 'elbow': -1.5}
    tick(); assert twists() == [], 'no motion before a command'
    b.cb['on_cmd']({'action': 'move', 'dir': 'up', 'n': 1}); assert b.sent[-1][1] == 1, 'ack sent'
    tick(); assert twists()[-1] == (0.0, 0.0, 0.1), twists()
    b.cb['on_cmd']({'action': 'grip', 'n': 2})
    assert [m.data for t, m in published if t == '~/gripper'] == [True]
    push(); assert b.sent[-1][0]['gripper'] is True and b.sent[-1][1] == 2
    b.cb['on_cmd']({'action': 'stop', 'n': 3}); assert twists()[-1] == (0.0, 0.0, 0.0), 'stop publishes zero'
    b.cb['on_release'](); assert modes()[-1] == 'autonomous'
    b.cb['on_cmd']({'action': 'move', 'dir': 'up', 'n': 4}); tick()
    assert twists()[-1] == (0.0, 0.0, 0.0), 'no motion after release'
    b.cb['on_connection'](False); assert modes()[-1] == 'offline'
    print('PASS ROS node logic (with stand-in rclpy)')


if __name__ == '__main__':
    main()
