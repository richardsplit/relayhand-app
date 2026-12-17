// Relayhand dispatch server.
// Robots and operators connect over WebSocket at /ws. The server keeps the help
// queue, pairs one operator with one robot, relays commands and state, and
// records every session as a JSONL episode.
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = +(process.env.PORT || 8080);
const DATA = process.env.DATA_DIR || path.join(__dirname, 'data');
const PUB = path.join(__dirname, 'public');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css' };

const robots = new Map();    // id -> {ws, id, model, site, status, state}
const operators = new Map(); // id -> {ws, id, name, rtt, session, earned, done}
const requests = new Map();  // id -> {id, robotId, reason, createdAt, slaSec, pay}
const sessions = new Map();  // id -> {id, robotId, operatorId, request, startedAt, commands, log}
let seq = 1;

const send = (ws, msg) => { if (ws.readyState === 1) ws.send(JSON.stringify(msg)); };

function queueView() {
  return [...requests.values()].map(r => {
    const rb = robots.get(r.robotId);
    return { id: r.id, robotId: r.robotId, model: rb?.model, site: rb?.site, reason: r.reason,
      createdAt: r.createdAt, slaSec: r.slaSec, pay: r.pay };
  });
}
function fleetView() {
  return [...robots.values()].map(r => ({ id: r.id, model: r.model, site: r.site, status: r.status }));
}
function broadcast() {
  const msg = { type: 'queue', queue: queueView(), fleet: fleetView(), now: Date.now() };
  for (const op of operators.values()) send(op.ws, msg);
}
function statsOf(op) { return { type: 'stats', earned: +op.earned.toFixed(2), done: op.done }; }

function endSession(s, outcome) {
  sessions.delete(s.id);
  const op = operators.get(s.operatorId);
  const rb = robots.get(s.robotId);
  const durationMs = Date.now() - s.startedAt;
  s.log.write(JSON.stringify({ t: Date.now(), kind: 'end', outcome, durationMs, commands: s.commands }) + '\n');
  s.log.end();
  if (op) {
    op.session = null;
    if (outcome === 'handback') { op.earned += s.request.pay; op.done++; }
    send(op.ws, { type: 'session_end', sessionId: s.id, outcome, durationMs, commands: s.commands,
      episode: path.basename(s.file) });
    send(op.ws, statsOf(op));
  }
  if (rb) {
    if (outcome === 'handback') { rb.status = 'autonomous'; send(rb.ws, { type: 'release' }); }
    else if (outcome === 'escalated') { rb.status = 'escalated'; send(rb.ws, { type: 'escalated' }); }
    else if (outcome === 'operator_lost') { // put the robot back at the front of the queue
      rb.status = 'waiting';
      send(rb.ws, { type: 'hold' });
      requests.set(s.request.id, s.request);
    }
  }
  broadcast();
}

const handlers = {
  robot: {
    state(c, m) {
      const rb = robots.get(c.id); if (!rb) return;
      rb.state = m.state;
      const s = [...sessions.values()].find(x => x.robotId === rb.id);
      if (!s) return;
      s.log.write(JSON.stringify({ t: Date.now(), kind: 'state', state: m.state }) + '\n');
      const op = operators.get(s.operatorId);
      if (op) send(op.ws, { type: 'state', state: m.state, ack: m.ack, t: Date.now() });
    },
    help(c, m) {
      const rb = robots.get(c.id); if (!rb || rb.status !== 'autonomous') return;
      rb.status = 'waiting';
      const id = 'r' + seq++;
      requests.set(id, { id, robotId: rb.id, reason: String(m.reason || 'Needs help').slice(0, 120),
        createdAt: Date.now(), slaSec: 90, pay: 1.2 });
      broadcast();
    },
    resolved(c) { // robot recovered by itself before anyone accepted
      const rb = robots.get(c.id); if (!rb) return;
      for (const [id, r] of requests) if (r.robotId === rb.id) requests.delete(id);
      rb.status = 'autonomous'; broadcast();
    }
  },
  operator: {
    accept(c, m) {
      const op = operators.get(c.id); const r = requests.get(m.requestId);
      if (!op || op.session) return send(c.ws, { type: 'error', message: 'Finish your current session first.' });
      if (!r) return send(c.ws, { type: 'error', message: 'Another operator already took that request.' });
      const rb = robots.get(r.robotId);
      if (!rb) { requests.delete(r.id); return broadcast(); }
      requests.delete(r.id);
      const id = 's' + seq++;
      fs.mkdirSync(DATA, { recursive: true });
      const file = path.join(DATA, `episode-${id}-${rb.id}.jsonl`);
      const log = fs.createWriteStream(file);
      const s = { id, robotId: rb.id, operatorId: op.id, request: r, startedAt: Date.now(), commands: 0, log, file };
      log.write(JSON.stringify({ t: s.startedAt, kind: 'start', sessionId: id, robot: { id: rb.id, model: rb.model, site: rb.site },
        operator: op.name, reason: r.reason, waitedMs: s.startedAt - r.createdAt }) + '\n');
      sessions.set(id, s); op.session = id; rb.status = 'teleop';
      send(rb.ws, { type: 'takeover', sessionId: id });
      send(c.ws, { type: 'session_start', sessionId: id, robot: { id: rb.id, model: rb.model, site: rb.site },
        reason: r.reason, pay: r.pay, state: rb.state });
      broadcast();
    },
    cmd(c, m) {
      const op = operators.get(c.id); const s = op && sessions.get(op.session); if (!s) return;
      const rb = robots.get(s.robotId); if (!rb) return;
      const cmd = { action: m.action, dir: m.dir, n: m.n };
      if (!['move', 'grip'].includes(cmd.action)) return;
      s.commands++;
      s.log.write(JSON.stringify({ t: Date.now(), kind: 'cmd', cmd }) + '\n');
      send(rb.ws, { type: 'cmd', cmd });
    },
    handback(c) {
      const op = operators.get(c.id); const s = op && sessions.get(op.session);
      if (s) endSession(s, 'handback');
    },
    escalate(c) {
      const op = operators.get(c.id); const s = op && sessions.get(op.session);
      if (s) endSession(s, 'escalated');
    },
    ping(c, m) { send(c.ws, { type: 'pong', t: m.t }); },
    rtt(c, m) { const op = operators.get(c.id); if (op) op.rtt = +m.ms || 0; }
  }
};

const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  if (url === '/api/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, robots: robots.size, operators: operators.size,
      waiting: requests.size, sessions: sessions.size }));
  }
  const file = path.normalize(path.join(PUB, url === '/' ? 'index.html' : url));
  if (!file.startsWith(PUB)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream' });
    res.end(buf);
  });
});

const wss = new WebSocketServer({ server, path: '/ws' });
wss.on('connection', ws => {
  const c = { ws, role: null, id: null };
  ws.on('message', raw => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (m.type === 'hello' && !c.role) {
      if (m.role === 'robot' && m.id) {
        c.role = 'robot'; c.id = String(m.id).slice(0, 40);
        robots.set(c.id, { ws, id: c.id, model: String(m.model || 'robot').slice(0, 40),
          site: String(m.site || '').slice(0, 40), status: 'autonomous', state: m.state || null });
      } else if (m.role === 'operator') {
        c.role = 'operator'; c.id = 'o' + seq++;
        const op = { ws, id: c.id, name: String(m.name || 'Operator').slice(0, 40), rtt: 0, session: null, earned: 0, done: 0 };
        operators.set(c.id, op);
        send(ws, { type: 'welcome', operatorId: c.id }); send(ws, statsOf(op));
      } else return;
      return broadcast();
    }
    const h = c.role && handlers[c.role][m.type];
    if (h) h(c, m);
  });
  ws.on('close', () => {
    if (c.role === 'robot') {
      for (const [id, r] of requests) if (r.robotId === c.id) requests.delete(id);
      const s = [...sessions.values()].find(x => x.robotId === c.id);
      robots.delete(c.id);
      if (s) endSession(s, 'robot_lost'); else broadcast();
    } else if (c.role === 'operator') {
      const op = operators.get(c.id); const s = op && sessions.get(op.session);
      operators.delete(c.id);
      if (s) endSession(s, 'operator_lost');
    }
  });
});

server.listen(PORT, () => console.log(`Relayhand dispatch on http://localhost:${PORT}`));
module.exports = { server };
