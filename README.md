# Relayhand

Dispatch server and operator console for remote robot operators. When a robot
gets stuck it asks for help, an operator accepts the request, drives the robot
through the stuck step, and hands it back to autonomy. Every session is saved
as an episode file.

## Run it

    npm install
    npm run dev        # server with 4 unregistered simulated robots, on http://localhost:8080
    npm test           # end-to-end checks (session, login, robot keys, owner dashboard API)

Open http://localhost:8080 and create an account. Pick **operator** to drive
robots, or **robot owner** to register robots and see their sessions.

As an operator: accept a request, move with the arrow keys (W and S for
forward and back), grip with Space, stop with Esc, drop the item in the green
tote, then hand back.

As a robot owner: add a robot, copy its id and key (shown once), and put them
on the robot. To try it with the simulator: `ROBOT_KEYS=<id>:<key> npm run sim`.

Settings (environment variables):

| Variable | Default | What it does |
|---|---|---|
| `PORT` | 8080 | HTTP and WebSocket port |
| `DATA_DIR` | `./data` | accounts, robots, session history, episode files |
| `OPEN_ROBOTS` | off | `1` lets robots join without a key (simulator, local dev only) |
| `SIGNUP_CODE` | none | if set, new accounts need this invite code |
| `COOKIE_SECURE` | off | `1` behind HTTPS, so the login cookie is only sent over TLS |
| `PAY_PER_SESSION` | 1.2 | EUR an operator earns per handed-back session |
| `RATE_PER_MIN` | 0.45 | EUR billed to the owner per started operator minute |

Simulator: `DISPATCH_URL`, `ROBOTS`, `ROBOT_KEYS`, `STUCK_MS`, `NET_MS` (extra
one-way delay in ms, to imitate a distant site).

## Parts

- `server.js`: accounts and login, help queue, pairing of one operator with one
  robot, command and state relay, episode recording to `data/episodes/`, owner API.
- `store.js`: file-backed store for accounts, login tokens, robots (keys are
  stored hashed) and session history.
- `robot-sim.js`: simulated robots speaking the robot side of the protocol.
- `public/login.html`, `public/index.html` (operator console),
  `public/owner.html` (robot owner dashboard).
- `ros2/relayhand_agent/`: ROS 2 package that links a physical robot. See its README.
- `test/`: end-to-end checks.

## Accounts and access

- Passwords are hashed with scrypt. Login sets an HttpOnly cookie (30 days);
  scripts can send the same token as `Authorization: Bearer`.
- Ten failed logins from one address lock it out for 15 minutes.
- Operators can only use the console. Owners only see their own robots,
  sessions and episode files.
- Each robot has a key from its owner. A new key or removing the robot
  disconnects it at once.

## Protocol (JSON over WebSocket at `/ws`)

Robot sends `hello {role:"robot", id, key, model, site}`, `help {reason}`,
`resolved`, `state {state, ack}`. It receives `welcome`, `takeover`,
`cmd {cmd}`, `release`, `escalated`, `hold`.

Operator sends `hello {role:"operator"}` (signed in by cookie, or `token`),
`accept {requestId}`, `cmd {action:"move"|"grip"|"stop", dir, n}` where `dir`
is `left|right|up|down|forward|back`, `handback`, `escalate`, `ping`.
It receives `welcome`, `queue`, `session_start`, `state`, `session_end`,
`stats`, `pong`.

Owner HTTP API: `GET /api/owner/overview`, `POST /api/owner/robots`,
`POST /api/owner/robots/:id/key`, `DELETE /api/owner/robots/:id`,
`GET /api/owner/episodes/:file`.

## Not built yet

Real video (WebRTC), a proper database, billing and payouts, operator vetting
and approval, and export of episodes to LeRobot format. The ROS 2 agent has
been tested without ROS (see its README) but not yet on a real robot.
