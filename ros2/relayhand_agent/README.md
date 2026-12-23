# relayhand_agent (ROS 2)

Links a physical robot to the Relayhand dispatch server. When your autonomy
stack is stuck it asks for help; a remote operator takes over, nudges the arm
step by step, and hands it back.

## Install

    cd ~/ros2_ws/src && cp -r <repo>/ros2/relayhand_agent .
    pip install websocket-client          # or: sudo apt install python3-websocket
    cd ~/ros2_ws && colcon build --packages-select relayhand_agent && source install/setup.bash

## Configure and run

In the owner dashboard, add the robot and copy its `robot_id`, `robot_key`
and `dispatch_url` into a copy of `config/agent.yaml`. Then:

    ros2 launch relayhand_agent agent.launch.py params:=/path/to/agent.yaml

By default operator motion goes to MoveIt Servo (`/servo_node/delta_twist_cmds`).
Change it with `twist_topic:=/your/topic`, and the gripper with `gripper_topic:=...`.

## Topics

| Topic | Type | Direction | Meaning |
|---|---|---|---|
| `~/request_help` | std_msgs/String | you publish | robot is stuck; the text is shown to the operator |
| `~/resolved` | std_msgs/Empty | you publish | recovered before anyone took over |
| `~/mode` | std_msgs/String (latched) | agent publishes | `autonomous`, `waiting`, `teleop`, `escalated`, `offline`. **Pause your own motion whenever it is not `autonomous`.** |
| `~/cmd_twist` | geometry_msgs/TwistStamped | agent publishes | end-effector velocity in `twist_frame` while the operator moves |
| `~/gripper` | std_msgs/Bool (latched) | agent publishes | true = close |
| `joint_states` | sensor_msgs/JointState | agent reads | shown to the operator and saved in the episode |

## Safety

- One key press is one short burst (`linear_speed` × `step_duration`,
  12.5 mm by default), then the velocity returns to zero by itself. If the
  network stalls, motion stops within one step.
- Esc in the console sends an immediate stop.
- Handback, escalation, a lost operator or a lost connection all publish a
  zero twist and change `~/mode`.
- A refused or changed key stops the agent from reconnecting.
- This is not a safety system. Keep the robot's own limits, e-stop and
  MoveIt Servo collision checking on.

## Tests

    npm run test:agent     # from the repo root; needs websocket-client

`test_bridge.py` runs the agent's network link against a real dispatch server.
`test_node_fake_ros.py` runs the ROS node's logic with stand-ins for rclpy.
Neither has run on real ROS 2 or hardware yet.
