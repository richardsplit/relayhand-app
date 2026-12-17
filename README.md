# Relayhand

Dispatch server and operator console for remote robot operators. When a robot
gets stuck it asks for help, an operator accepts the request, drives the robot
through the stuck step, and hands it back to autonomy. Every session is saved
as an episode file.

## Run it

    npm install
    npm start          # dispatch server and operator console on http://localhost:8080
    npm run sim        # in a second terminal: 4 simulated robots
    npm test           # end-to-end check of one full session

Open http://localhost:8080, accept a request, move with the arrow keys, grip
with Space, drop the item in the green tote, then hand back.

Settings (environment variables): `PORT`, `DATA_DIR`, and for the simulator
`DISPATCH_URL`, `ROBOTS`, `STUCK_MS`, `NET_MS` (extra one-way delay in ms, to
imitate a distant site).

## Parts

- `server.js`: help queue, pairing of one operator with one robot, command and
  state relay, episode recording to `data/episode-*.jsonl`.
- `robot-sim.js`: simulated robots speaking the robot side of the protocol.
- `public/index.html`: the operator console.
- `test/e2e.js`: scripted operator that completes a session.

## Protocol (JSON over WebSocket at `/ws`)

Robot sends `hello {role:"robot", id, model, site}`, `help {reason}`,
`state {state, ack}`. It receives `takeover`, `cmd {cmd}`, `release`,
`escalated`, `hold`.

Operator sends `hello {role:"operator", name}`, `accept {requestId}`,
`cmd {action:"move"|"grip", dir, n}`, `handback`, `escalate`, `ping`.
It receives `queue`, `session_start`, `state`, `session_end`, `stats`, `pong`.

## Not built yet

Operator login, real video (WebRTC), a ROS 2 robot agent, a database, the
fleet owner dashboard, billing, and export of episodes to LeRobot format.
