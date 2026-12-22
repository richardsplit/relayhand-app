"""ROS 2 node that links a physical robot to Relayhand.

Your autonomy stack talks to this node over plain topics:

  ~/request_help  std_msgs/String       publish a reason when the robot is stuck
  ~/resolved      std_msgs/Empty        publish if it recovered before an operator took over
  ~/mode          std_msgs/String       autonomous | waiting | teleop | escalated | offline
                                        (latched). Pause your own motion whenever it is not
                                        "autonomous".

While an operator drives, the node publishes:

  ~/cmd_twist     geometry_msgs/TwistStamped   end-effector velocity in ``twist_frame``,
                                               at ``publish_rate`` Hz. Feeds MoveIt Servo
                                               or your own Cartesian controller.
  ~/gripper       std_msgs/Bool                true = close

It reads ``joint_states`` (sensor_msgs/JointState) and sends joint positions to
the operator console, and records them in the session's episode file.
"""
import rclpy
from rclpy.node import Node
from rclpy.qos import QoSProfile, DurabilityPolicy, ReliabilityPolicy
from std_msgs.msg import String, Empty, Bool
from sensor_msgs.msg import JointState
from geometry_msgs.msg import TwistStamped

from .bridge import DispatchBridge
from .teleop import Teleop


class RelayhandAgent(Node):
    def __init__(self):
        super().__init__('relayhand_agent')
        p = self.declare_parameter
        url = p('dispatch_url', 'ws://localhost:8080/ws').value
        robot_id = p('robot_id', '').value
        robot_key = p('robot_key', '').value
        model = p('model', '').value
        site = p('site', '').value
        self.frame = p('twist_frame', 'base_link').value
        rate = float(p('publish_rate', 50.0).value)
        state_rate = float(p('state_rate', 5.0).value)
        self.max_joints = int(p('max_joints', 12).value)
        self.teleop = Teleop(linear_speed=float(p('linear_speed', 0.05).value),
                             step_duration=float(p('step_duration', 0.25).value))
        if not robot_id or not robot_key:
            raise SystemExit('Set robot_id and robot_key (from the owner dashboard) in the parameter file.')

        latched = QoSProfile(depth=1, durability=DurabilityPolicy.TRANSIENT_LOCAL, reliability=ReliabilityPolicy.RELIABLE)
        self.mode_pub = self.create_publisher(String, '~/mode', latched)
        self.twist_pub = self.create_publisher(TwistStamped, '~/cmd_twist', 10)
        self.grip_pub = self.create_publisher(Bool, '~/gripper', latched)
        self.create_subscription(String, '~/request_help', self.on_help, 10)
        self.create_subscription(Empty, '~/resolved', self.on_resolved, 10)
        self.create_subscription(JointState, 'joint_states', self.on_joints, 10)

        self.mode = None
        self.joints = {}
        self.ack = 0
        self.was_moving = False
        self.set_mode('offline')

        self.bridge = DispatchBridge(
            url, robot_id, robot_key, model, site,
            on_takeover=self.on_takeover, on_cmd=self.on_cmd, on_release=self.on_release,
            on_escalated=self.on_escalated, on_hold=self.on_hold,
            on_connection=self.on_connection, on_fatal=self.on_fatal).start()
        self.create_timer(1.0 / rate, self.tick)
        self.create_timer(1.0 / state_rate, self.push_state)
        self.get_logger().info(f'Relayhand agent for {robot_id} connecting to {url}')

    # ---- helpers ----
    def set_mode(self, mode):
        if mode == self.mode:
            return
        self.mode = mode
        self.mode_pub.publish(String(data=mode))
        self.get_logger().info(f'mode: {mode}')

    def publish_twist(self, v):
        msg = TwistStamped()
        msg.header.stamp = self.get_clock().now().to_msg()
        msg.header.frame_id = self.frame
        msg.twist.linear.x, msg.twist.linear.y, msg.twist.linear.z = v
        self.twist_pub.publish(msg)

    def state(self):
        return {'mode': self.mode, 'gripper': self.teleop.gripper_closed,
                'joints': dict(list(self.joints.items())[: self.max_joints])}

    # ---- ROS side ----
    def on_help(self, msg):
        if self.mode in ('autonomous', 'escalated') and self.bridge.request_help(msg.data or 'Needs help'):
            self.set_mode('waiting')

    def on_resolved(self, _msg):
        if self.mode == 'waiting' and self.bridge.resolved():
            self.set_mode('autonomous')

    def on_joints(self, msg):
        for name, pos in zip(msg.name, msg.position):
            self.joints[name] = round(float(pos), 4)

    def tick(self):
        if not self.teleop.enabled:
            return
        v = self.teleop.velocity()
        moving = v != (0.0, 0.0, 0.0)
        if moving or self.was_moving:   # keep streaming while moving, then one zero to stop
            self.publish_twist(v)
        self.was_moving = moving

    def push_state(self):
        if self.mode == 'teleop':
            self.bridge.send_state(self.state(), self.ack)

    # ---- dispatch side (called from the bridge thread) ----
    def on_connection(self, up):
        if not up:
            self.teleop.disable()
            self.publish_twist((0.0, 0.0, 0.0))
            self.set_mode('offline')
        else:
            self.set_mode('autonomous')

    def on_fatal(self, reason):
        self.get_logger().error(f'Relayhand refused this robot: {reason}. Fix robot_id/robot_key and restart.')

    def on_takeover(self, session_id):
        self.teleop.enable()
        self.ack = 0
        self.set_mode('teleop')
        self.get_logger().info(f'operator took over (session {session_id})')
        self.bridge.send_state(self.state())

    def on_cmd(self, cmd):
        changed = self.teleop.apply(cmd)
        if changed == 'grip':
            self.grip_pub.publish(Bool(data=self.teleop.gripper_closed))
        elif changed == 'stop':
            self.publish_twist((0.0, 0.0, 0.0))
        if cmd.get('n'):
            self.ack = int(cmd['n'])
        self.bridge.send_state(self.state(), self.ack)

    def _stop_teleop(self, mode):
        self.teleop.disable()
        self.publish_twist((0.0, 0.0, 0.0))
        self.set_mode(mode)

    def on_release(self):
        self._stop_teleop('autonomous')

    def on_escalated(self):
        self._stop_teleop('escalated')

    def on_hold(self):
        self._stop_teleop('waiting')

    def destroy_node(self):
        self.bridge.stop()
        super().destroy_node()


def main():
    rclpy.init()
    node = RelayhandAgent()
    try:
        rclpy.spin(node)
    except KeyboardInterrupt:
        pass
    finally:
        node.destroy_node()
        rclpy.try_shutdown()


if __name__ == '__main__':
    main()
