from setuptools import setup

package_name = 'relayhand_agent'
setup(
    name=package_name,
    version='0.1.0',
    packages=[package_name],
    data_files=[
        ('share/ament_index/resource_index/packages', ['resource/' + package_name]),
        ('share/' + package_name, ['package.xml']),
        ('share/' + package_name + '/config', ['config/agent.yaml']),
        ('share/' + package_name + '/launch', ['launch/agent.launch.py']),
    ],
    install_requires=['setuptools', 'websocket-client'],
    zip_safe=True,
    description='Links a ROS 2 robot to the Relayhand dispatch server.',
    entry_points={'console_scripts': ['relayhand_agent = relayhand_agent.node:main']},
)
