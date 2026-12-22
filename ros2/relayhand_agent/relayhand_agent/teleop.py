"""Turns operator commands into motion targets. No ROS imports, so it can be
tested on any machine.

Each "move" from the console is one key press. It becomes a short burst of
end-effector velocity (``linear_speed`` for ``step_duration`` seconds) along one
axis, then the velocity drops back to zero by itself. If the link to the
operator stalls, the arm stops within one step: nothing keeps it moving.
"""
import threading
import time

DEFAULT_AXES = {
    'forward': (1.0, 0.0, 0.0),
    'back': (-1.0, 0.0, 0.0),
    'left': (0.0, 1.0, 0.0),
    'right': (0.0, -1.0, 0.0),
    'up': (0.0, 0.0, 1.0),
    'down': (0.0, 0.0, -1.0),
}
ZERO = (0.0, 0.0, 0.0)


class Teleop:
    def __init__(self, linear_speed=0.05, step_duration=0.25, axes=None, clock=time.monotonic):
        if linear_speed <= 0 or step_duration <= 0:
            raise ValueError('linear_speed and step_duration must be positive')
        self.linear_speed = float(linear_speed)
        self.step_duration = float(step_duration)
        self.axes = dict(axes or DEFAULT_AXES)
        self.clock = clock
        self._lock = threading.Lock()
        self._vel = ZERO
        self._until = 0.0
        self.gripper_closed = False
        self.enabled = False   # only true while an operator holds the robot

    def enable(self):
        with self._lock:
            self.enabled = True
            self._vel, self._until = ZERO, 0.0

    def disable(self):
        with self._lock:
            self.enabled = False
            self._vel, self._until = ZERO, 0.0

    def apply(self, cmd):
        """Apply one operator command. Returns what changed: 'move', 'grip', 'stop' or None."""
        with self._lock:
            if not self.enabled:
                return None
            action = cmd.get('action')
            if action == 'move':
                axis = self.axes.get(cmd.get('dir'))
                if axis is None:
                    return None
                self._vel = tuple(a * self.linear_speed for a in axis)
                self._until = self.clock() + self.step_duration
                return 'move'
            if action == 'grip':
                self.gripper_closed = not self.gripper_closed
                return 'grip'
            if action == 'stop':
                self._vel, self._until = ZERO, 0.0
                return 'stop'
            return None

    def velocity(self):
        """Linear velocity (x, y, z) in m/s to send right now."""
        with self._lock:
            if not self.enabled or self.clock() >= self._until:
                return ZERO
            return self._vel

    def moving(self):
        return self.velocity() != ZERO
