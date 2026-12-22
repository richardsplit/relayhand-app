import os
from ament_index_python.packages import get_package_share_directory
from launch import LaunchDescription
from launch.actions import DeclareLaunchArgument
from launch.substitutions import LaunchConfiguration
from launch_ros.actions import Node


def generate_launch_description():
    default = os.path.join(get_package_share_directory('relayhand_agent'), 'config', 'agent.yaml')
    return LaunchDescription([
        DeclareLaunchArgument('params', default_value=default, description='Parameter file with robot_id and robot_key'),
        DeclareLaunchArgument('twist_topic', default_value='/servo_node/delta_twist_cmds',
                              description='Where operator motion goes (MoveIt Servo by default)'),
        DeclareLaunchArgument('gripper_topic', default_value='/relayhand_agent/gripper'),
        Node(package='relayhand_agent', executable='relayhand_agent', name='relayhand_agent',
             parameters=[LaunchConfiguration('params')], output='screen',
             remappings=[('~/cmd_twist', LaunchConfiguration('twist_topic')),
                         ('~/gripper', LaunchConfiguration('gripper_topic'))]),
    ])
