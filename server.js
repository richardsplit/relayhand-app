// Relayhand dispatch server.
// Robots and operators connect over WebSocket at /ws. The server keeps the help
// queue, pairs one operator with one robot, relays commands and state, and
// records every session as a JSONL episode. Operators and robot owners sign in
// with accounts; robots prove who they are with a key issued to their owner.
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');
const { createStore } = require('./store');

const PORT = +(process.env.PORT || 8080);
const DATA = process.env.DATA_DIR || path.join(__dirname, 'data');
const EPISODES = path.join(DATA, 'episodes');
const PUB = path.join(__dirname, 'public');
const OPEN_ROBOTS = process.env.OPEN_ROBOTS === '1';     // let robots without a key join (simulator, local dev)
const SIGNUP_CODE = process.env.SIGNUP_CODE || '';         // if set, new accounts need this invite code
const COOKIE_SECURE = process.env.COOKIE_SECURE === '1';
const PAY_PER_SESSION = +(process.env.PAY_PER_SESSION || 1.2); // what the operator earns per handed-back session, EUR
const RATE_PER_MIN = +(process.env.RATE_PER_MIN || 0.45);      // what the owner is billed per started operator minute, EUR
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css' };

const store = createStore(DATA);
const robots = new Map();    // id -> {ws, id, name, model, site, ownerId, status, state}
const operators = new Map(); // connection id -> {ws, id, user, rtt, session}
const requests = new Map();  // id -> {id, robotId, reason, createdAt, slaSec, pay}
const sessions = new Map();  // id -> {id, robotId, operatorId, request, startedAt, commands, log}
const lastStatus = new Map(); // robot id -> last known status, kept after it disconnects
let seq = 1;

const send = (ws, msg) => { if (ws.readyState === 1) ws.send(JSON.stringify(msg)); };
const billOf = ms => +(Math.max(1, Math.ceil(ms / 60000)) * RATE_PER_MIN).toFixed(2);
const today = () => { const d = new Date(); d.setHours(0, 0, 0, 0); return d.getTime(); };

function queueView() {
  return [...requests.values()].map(r => {
    const rb = robots.get(r.robotId);
    return { id: r.id, robotId: r.robotId, name: rb?.name, model: rb?.model, site: rb?.site, reason: r.reason,
      createdAt: r.createdAt, slaSec: r.slaSec, pay: r.pay };
  });
}
function fleetView() {
  return [...robots.values()].map(r => ({ id: r.id, name: r.name, model: r.model, site: r.site, status: r.status }));
}
function broadcast() {
  const msg = { type: 'queue', queue: queueView(), fleet: fleetView(), now: Date.now() };
  for (const op of operators.values()) send(op.ws, msg);
}
function statsOf(user) {
  const t0 = today();
  const mine = store.history().filter(h => h.operatorId === user.id && h.endedAt >= t0);
  return { type: 'stats', earned: +mine.reduce((a, h) => a + (h.earned || 0), 0).toFixed(2),
    done: mine.filter(h => h.outcome === 'handback').length };
}
function setStatus(rb, status) { rb.status = status; lastStatus.set(rb.id, status); }

function endSession(s, outcome) {
  sessions.delete(s.id);
  const op = operators.get(s.operatorId);
  const rb = robots.get(s.robotId);
  const endedAt = Date.now();
  const durationMs = endedAt - s.startedAt;
  s.log.write(JSON.stringify({ t: endedAt, kind: 'end', outcome, durationMs, commands: s.commands }) + '\n');
  s.log.end();
  store.recordSession({
    id: s.id, robotId: s.robotId, robotName: s.robot.name, ownerId: s.robot.ownerId || null,
    operatorId: s.user.id, operatorName: s.user.name, reason: s.request.reason,
    requestedAt: s.request.createdAt, startedAt: s.startedAt, endedAt, waitedMs: s.startedAt - s.request.createdAt,
    durationMs, commands: s.commands, outcome,
    earned: outcome === 'handback' ? s.request.pay : 0,
    billed: outcome === 'operator_lost' ? 0 : billOf(durationMs),
    episode: path.basename(s.file)
  });
  if (op) {
    op.session = null;
    send(op.ws, { type: 'session_end', sessionId: s.id, outcome, durationMs, commands: s.commands,
      episode: path.basename(s.file) });
    send(op.ws, statsOf(op.user));
  }
  if (rb) {
    if (outcome === 'handback') { setStatus(rb, 'autonomous'); send(rb.ws, { type: 'release' }); }
    else if (outcome === 'escalated') { setStatus(rb, 'escalated'); send(rb.ws, { type: 'escalated' }); }
    else if (outcome === 'operator_lost') { // put the robot back at the front of the queue
      setStatus(rb, 'waiting');
      send(rb.ws, { type: 'hold' });
      requests.set(s.request.id, s.request);
    }
  }
  broadcast();
}

const handlers = {
  robot: {
    state(c, m) {
      const rb = robots.get(c.id); if (!rb || rb.ws !== c.ws) return;
      rb.state = m.state;
      const s = [...sessions.values()].find(x => x.robotId === rb.id);
      if (!s) return;
      s.log.write(JSON.stringify({ t: Date.now(), kind: 'state', state: m.state }) + '\n');
      const op = operators.get(s.operatorId);
      if (op) send(op.ws, { type: 'state', state: m.state, ack: m.ack, t: Date.now() });
    },
    help(c, m) {
      const rb = robots.get(c.id); if (!rb || rb.ws !== c.ws) return;
      if (!['autonomous', 'escalated'].includes(rb.status)) return;
      setStatus(rb, 'waiting');
      const id = 'r' + seq++;
      requests.set(id, { id, robotId: rb.id, reason: String(m.reason || 'Needs help').slice(0, 120),
        createdAt: Date.now(), slaSec: 90, pay: PAY_PER_SESSION });
      broadcast();
    },
    resolved(c) { // robot recovered by itself before anyone accepted
      const rb = robots.get(c.id); if (!rb || rb.ws !== c.ws || rb.status !== 'waiting') return;
      for (const [id, r] of requests) if (r.robotId === rb.id) requests.delete(id);
      setStatus(rb, 'autonomous'); broadcast();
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
      const id = 's' + seq++ + '-' + Date.now().toString(36);
      fs.mkdirSync(EPISODES, { recursive: true });
      const file = path.join(EPISODES, `episode-${id}-${rb.id}.jsonl`);
      const log = fs.createWriteStream(file);
      const robot = { id: rb.id, name: rb.name, model: rb.model, site: rb.site, ownerId: rb.ownerId };
      const s = { id, robotId: rb.id, robot, operatorId: op.id, user: op.user, request: r, startedAt: Date.now(),
        commands: 0, log, file };
      log.write(JSON.stringify({ t: s.startedAt, kind: 'start', sessionId: id,
        robot: { id: rb.id, name: rb.name, model: rb.model, site: rb.site },
        operator: { id: op.user.id, name: op.user.name }, reason: r.reason, waitedMs: s.startedAt - r.createdAt }) + '\n');
      sessions.set(id, s); op.session = id; setStatus(rb, 'teleop');
      send(rb.ws, { type: 'takeover', sessionId: id });
      send(c.ws, { type: 'session_start', sessionId: id, robot: { id: rb.id, name: rb.name, model: rb.model, site: rb.site },
        reason: r.reason, pay: r.pay, state: rb.state });
      broadcast();
    },
    cmd(c, m) {
      const op = operators.get(c.id); const s = op && sessions.get(op.session); if (!s) return;
      const rb = robots.get(s.robotId); if (!rb) return;
      const cmd = { action: m.action, dir: m.dir, n: +m.n || 0 };
      if (!['move', 'grip', 'stop'].includes(cmd.action)) return;
      if (cmd.action === 'move' && !['left', 'right', 'up', 'down', 'forward', 'back'].includes(cmd.dir)) return;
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

// ---------- HTTP ----------
const cookies = req => Object.fromEntries((req.headers.cookie || '').split(';').map(p => {
  const i = p.indexOf('='); return i < 0 ? [p.trim(), ''] : [p.slice(0, i).trim(), decodeURIComponent(p.slice(i + 1).trim())];
}));
const tokenOf = req => {
  const auth = req.headers.authorization || '';
  return auth.startsWith('Bearer ') ? auth.slice(7) : cookies(req).rh_session;
};
const json = (res, code, body, headers = {}) => {
  res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers });
  res.end(JSON.stringify(body));
};
const sessionCookie = (token, maxAge) =>
  `rh_session=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${COOKIE_SECURE ? '; Secure' : ''}`;
function readBody(req) {
  return new Promise((resolve, reject) => {
    if (!/^application\/json/.test(req.headers['content-type'] || '')) return reject(new Error('Send JSON.'));
    let size = 0; const chunks = [];
    req.on('data', d => { size += d.length; if (size > 16384) { reject(new Error('Too large.')); req.destroy(); } else chunks.push(d); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString() || '{}')); } catch { reject(new Error('Bad JSON.')); } });
  });
}
const failures = new Map(); // ip -> {n, until}
function limited(ip) { const f = failures.get(ip); return f && f.n >= 10 && f.until > Date.now(); }
function failed(ip) {
  const f = failures.get(ip); const now = Date.now();
  if (!f || f.until < now) failures.set(ip, { n: 1, until: now + 15 * 60e3 }); else f.n++;
}

function ownerOverview(user) {
  const mine = store.robotsOf(user.id);
  const ids = new Set(mine.map(r => r.id));
  const hist = store.history().filter(h => ids.has(h.robotId) || h.ownerId === user.id);
  const live = [...sessions.values()].filter(s => ids.has(s.robotId));
  return {
    rate: RATE_PER_MIN,
    robots: mine.map(r => {
      const rb = robots.get(r.id);
      const s = live.find(x => x.robotId === r.id);
      return { ...r, online: !!rb, status: rb ? rb.status : 'offline', lastStatus: lastStatus.get(r.id) || null,
        operator: s ? s.user.name : null, sessionStartedAt: s ? s.startedAt : null };
    }),
    waiting: queueView().filter(q => ids.has(q.robotId)),
    sessions: hist.slice(-500).reverse()
  };
}

async function api(req, res, url) {
  const ip = req.socket.remoteAddress;
  const user = store.userByToken(tokenOf(req));
  const method = req.method;
  try {
    if (url === '/api/health') return json(res, 200, { ok: true, robots: robots.size, operators: operators.size,
      waiting: requests.size, sessions: sessions.size });
    if (url === '/api/config') return json(res, 200, { signupCode: !!SIGNUP_CODE });

    if (url === '/api/signup' && method === 'POST') {
      if (limited(ip)) return json(res, 429, { error: 'Too many attempts. Try again in 15 minutes.' });
      const b = await readBody(req);
      if (SIGNUP_CODE && b.code !== SIGNUP_CODE) { failed(ip); return json(res, 403, { error: 'That invite code is not valid.' }); }
      try { store.createUser(b); } catch (e) { return json(res, 400, { error: e.message }); }
      const s = store.login(b.email, b.password);
      return json(res, 200, { user: s.user, token: s.token }, { 'set-cookie': sessionCookie(s.token, 30 * 86400) });
    }
    if (url === '/api/login' && method === 'POST') {
      if (limited(ip)) return json(res, 429, { error: 'Too many attempts. Try again in 15 minutes.' });
      const b = await readBody(req);
      const s = store.login(b.email, b.password);
      if (!s) { failed(ip); return json(res, 401, { error: 'Wrong email or password.' }); }
      return json(res, 200, { user: s.user, token: s.token }, { 'set-cookie': sessionCookie(s.token, 30 * 86400) });
    }
    if (url === '/api/logout' && method === 'POST') {
      const t = tokenOf(req); if (t) store.logout(t);
      return json(res, 200, { ok: true }, { 'set-cookie': sessionCookie('', 0) });
    }

    if (!user) return json(res, 401, { error: 'Sign in first.' });
    if (url === '/api/me') return json(res, 200, { user });

    if (url === '/api/operator/history' && user.role === 'operator') {
      return json(res, 200, { sessions: store.history().filter(h => h.operatorId === user.id).slice(-200).reverse() });
    }

    if (user.role !== 'owner' || !url.startsWith('/api/owner/')) return json(res, 404, { error: 'Not found.' });
    if (url === '/api/owner/overview' && method === 'GET') return json(res, 200, ownerOverview(user));
    if (url === '/api/owner/robots' && method === 'POST') {
      const b = await readBody(req);
      if (!String(b.name || '').trim()) return json(res, 400, { error: 'Give the robot a name.' });
      return json(res, 200, store.addRobot(user.id, b));
    }
    let m = url.match(/^\/api\/owner\/robots\/([\w-]+)(\/key)?$/);
    if (m && method === 'POST' && m[2]) {
      const key = store.rotateKey(user.id, m[1]);
      if (!key) return json(res, 404, { error: 'Not found.' });
      const rb = robots.get(m[1]); if (rb) rb.ws.close(4003, 'Key changed'); // old key no longer valid
      return json(res, 200, { key });
    }
    if (m && method === 'DELETE' && !m[2]) {
      if (!store.removeRobot(user.id, m[1])) return json(res, 404, { error: 'Not found.' });
      const rb = robots.get(m[1]); if (rb) rb.ws.close(4003, 'Robot removed');
      return json(res, 200, { ok: true });
    }
    m = url.match(/^\/api\/owner\/episodes\/(episode-[\w.-]+\.jsonl)$/);
    if (m && method === 'GET') {
      const ids = new Set(store.robotsOf(user.id).map(r => r.id));
      const rec = store.history().find(h => h.episode === m[1] && (ids.has(h.robotId) || h.ownerId === user.id));
      if (!rec) return json(res, 404, { error: 'Not found.' });
      res.writeHead(200, { 'content-type': 'application/x-ndjson', 'content-disposition': `attachment; filename="${m[1]}"` });
      return fs.createReadStream(path.join(EPISODES, m[1])).on('error', () => res.end()).pipe(res);
    }
    return json(res, 404, { error: 'Not found.' });
  } catch (e) {
    return json(res, 400, { error: e.message });
  }
}

const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  if (url.startsWith('/api/')) return api(req, res, url);
  const file = path.normalize(path.join(PUB, url === '/' ? 'index.html' : url));
  if (!file.startsWith(PUB + path.sep)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream',
      'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY' });
    res.end(buf);
  });
});

// ---------- WebSocket ----------
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 256 * 1024 });
wss.on('connection', (ws, req) => {
  // A browser sends its cookie with the upgrade. Only trust it from our own pages,
  // so another site cannot open a socket with an operator's cookie.
  const origin = req.headers.origin;
  const sameOrigin = !origin || origin.replace(/^https?:\/\//, '') === req.headers.host;
  const cookieUser = sameOrigin ? store.userByToken(cookies(req).rh_session) : null;
  const c = { ws, role: null, id: null };
  const reject = msg => { send(ws, { type: 'error', message: msg }); ws.close(4001, msg); };

  ws.on('message', raw => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (m.type === 'hello' && !c.role) {
      if (m.role === 'robot' && m.id) {
        const id = String(m.id).slice(0, 40);
        const reg = store.checkRobotKey(id, m.key);
        if (!reg && !OPEN_ROBOTS) return reject('Unknown robot id or key.');
        if (!reg && store.robot(id)) return reject('Unknown robot id or key.'); // registered ids always need their key
        const old = robots.get(id);
        if (old) old.ws.close(4002, 'Replaced by a new connection');
        c.role = 'robot'; c.id = id;
        robots.set(id, { ws, id, ownerId: reg?.ownerId || null,
          name: reg?.name || id, model: reg?.model || String(m.model || 'robot').slice(0, 40),
          site: reg?.site || String(m.site || '').slice(0, 40), status: 'autonomous', state: m.state || null });
        lastStatus.set(id, 'autonomous');
        send(ws, { type: 'welcome', robotId: id, registered: !!reg });
        // A robot that reconnects mid-session (network blip) ends that session.
        const s = old && [...sessions.values()].find(x => x.robotId === id);
        if (s) endSession(s, 'robot_lost');
      } else if (m.role === 'operator') {
        const user = cookieUser || store.userByToken(m.token);
        if (!user) return reject('Sign in first.');
        if (user.role !== 'operator') return reject('This account is a robot owner account, not an operator account.');
        c.role = 'operator'; c.id = 'o' + seq++;
        const op = { ws, id: c.id, user, rtt: 0, session: null };
        operators.set(c.id, op);
        send(ws, { type: 'welcome', operatorId: c.id, user }); send(ws, statsOf(user));
      } else return;
      return broadcast();
    }
    const h = c.role && handlers[c.role][m.type];
    if (h) h(c, m);
  });
  ws.on('close', () => {
    if (c.role === 'robot') {
      const rb = robots.get(c.id);
      if (!rb || rb.ws !== ws) return; // already replaced by a newer connection
      for (const [id, r] of requests) if (r.robotId === c.id) requests.delete(id);
      const s = [...sessions.values()].find(x => x.robotId === c.id);
      robots.delete(c.id); lastStatus.set(c.id, 'offline');
      if (s) endSession(s, 'robot_lost'); else broadcast();
    } else if (c.role === 'operator') {
      const op = operators.get(c.id); const s = op && sessions.get(op.session);
      operators.delete(c.id);
      if (s) endSession(s, 'operator_lost');
    }
  });
});

server.listen(PORT, () => console.log(`Relayhand dispatch on http://localhost:${PORT}${OPEN_ROBOTS ? ' (robots without a key allowed)' : ''}`));
module.exports = { server };
