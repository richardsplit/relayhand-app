// Shared helpers for the end-to-end tests: start processes, call the HTTP API,
// and drive a simulated robot through one session as an operator.
const { spawn } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path');
const WebSocket = require('ws');
const assert = require('assert');

const root = path.join(__dirname, '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));

function harness(extraEnv = {}) {
  const PORT = 18080 + Math.floor(Math.random() * 1000);
  const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'relayhand-'));
  const base = `http://localhost:${PORT}`;
  const env = { ...process.env, PORT, DATA_DIR: DATA, DISPATCH_URL: `ws://localhost:${PORT}/ws`, ROBOTS: 1, STUCK_MS: 300, ...extraEnv };
  const procs = [];
  const run = (f, more = {}) => { const p = spawn('node', [path.join(root, f)], { env: { ...env, ...more }, stdio: 'inherit' }); procs.push(p); return p; };
  const done = code => { procs.forEach(p => p.kill()); process.exit(code); };
  setTimeout(() => { console.error('FAIL: timed out'); done(1); }, 20000);
  async function call(method, url, body, token) {
    const headers = {};
    if (body) headers['content-type'] = 'application/json';
    if (token) headers.authorization = 'Bearer ' + token;
    const r = await fetch(base + url, { method, headers, body: body ? JSON.stringify(body) : undefined });
    const text = await r.text();
    let data; try { data = JSON.parse(text); } catch { data = text; }
    return { status: r.status, data, headers: r.headers };
  }
  async function waitUp() { for (let i = 0; i < 50; i++) { try { await fetch(base + '/api/health'); return; } catch { await sleep(100); } } }
  return { PORT, DATA, base, env, run, done, call, waitUp };
}

function client(url) {
  const ws = new WebSocket(url);
  const inbox = [];
  const waiters = [];
  // Messages nobody has waited for yet stay in the inbox, so a wait() that
  // starts after its message arrived still gets it.
  ws.on('message', raw => {
    const m = JSON.parse(raw);
    const w = waiters.find(x => x.test(m));
    if (w) { waiters.splice(waiters.indexOf(w), 1); w.res(m); } else inbox.push(m);
  });
  const wait = (t) => new Promise(res => {
    const test = typeof t === 'string' ? m => m.type === t : t;
    const i = inbox.findIndex(test);
    if (i >= 0) res(inbox.splice(i, 1)[0]); else waiters.push({ test, res });
  });
  const tx = m => ws.send(JSON.stringify(m));
  const open = new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej); });
  const closed = new Promise(res => ws.on('close', (code, reason) => res({ code, reason: String(reason) })));
  return { ws, wait, tx, open, closed, inbox };
}

// Accept the first request, pick the item, drop it in the tote, hand back.
async function runSession(op) {
  let q; do { q = await op.wait('queue'); } while (!q.queue.length);
  op.tx({ type: 'accept', requestId: q.queue[0].id });
  const start = await op.wait('session_start');
  let state = start.state, n = 0;
  const cmd = async c => {
    const k = ++n; const p = op.wait(m => m.type === 'state' && m.ack === k);
    op.tx({ type: 'cmd', ...c, n: k }); state = (await p).state;
  };
  const go = async (x, y) => {
    while (Math.abs(state.x - x) > 8) await cmd({ action: 'move', dir: state.x < x ? 'right' : 'left' });
    while (Math.abs(state.y - y) > 8) await cmd({ action: 'move', dir: state.y < y ? 'down' : 'up' });
  };
  await go(state.item.x, state.item.y - 22);
  await cmd({ action: 'grip' }); assert.equal(state.hold, true, 'item gripped');
  await go(310, 170);
  await cmd({ action: 'grip' }); assert.equal(state.placed, true, 'item placed in tote');
  op.tx({ type: 'handback' });
  const end = await op.wait('session_end');
  return { start, end, n };
}

module.exports = { harness, client, runSession, sleep };
