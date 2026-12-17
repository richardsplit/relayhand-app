// End-to-end check: start dispatch and one simulated robot, then act as an
// operator: accept the help request, carry the item to the tote, hand back,
// and confirm the episode file was written.
const { spawn } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path');
const WebSocket = require('ws');
const assert = require('assert');

const PORT = 18080 + Math.floor(Math.random() * 1000);
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'relayhand-'));
const root = path.join(__dirname, '..');
const env = { ...process.env, PORT, DATA_DIR: DATA, DISPATCH_URL: `ws://localhost:${PORT}/ws`, ROBOTS: 1, STUCK_MS: 300 };
const procs = [];
const run = f => { const p = spawn('node', [path.join(root, f)], { env, stdio: 'inherit' }); procs.push(p); return p; };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const done = code => { procs.forEach(p => p.kill()); process.exit(code); };
setTimeout(() => { console.error('FAIL: timed out'); done(1); }, 15000);

(async () => {
  run('server.js'); await sleep(600); run('robot-sim.js'); await sleep(300);
  const ws = new WebSocket(env.DISPATCH_URL);
  const wait = type => new Promise(res => { const h = raw => { const m = JSON.parse(raw); if (m.type === type) { ws.off('message', h); res(m); } }; ws.on('message', h); });
  const tx = m => ws.send(JSON.stringify(m));
  let state, n = 0;
  ws.on('message', raw => { const m = JSON.parse(raw); if (m.type === 'state') state = m.state; });
  await new Promise(r => ws.on('open', r));
  tx({ type: 'hello', role: 'operator', name: 'e2e' });

  let q; do { q = await wait('queue'); } while (!q.queue.length);
  assert.equal(q.queue[0].robotId, 'sim-01');
  tx({ type: 'accept', requestId: q.queue[0].id });
  const start = await wait('session_start'); state = start.state;
  const acked = k => new Promise(res => { const h = raw => { const m = JSON.parse(raw); if (m.type === 'state' && m.ack === k) { ws.off('message', h); res(); } }; ws.on('message', h); });
  const cmd = async c => { const p = acked(++n); tx({ type: 'cmd', ...c, n }); await p; };
  const go = async (tx_, ty) => {
    while (Math.abs(state.x - tx_) > 8) await cmd({ action: 'move', dir: state.x < tx_ ? 'right' : 'left' });
    while (Math.abs(state.y - ty) > 8) await cmd({ action: 'move', dir: state.y < ty ? 'down' : 'up' });
  };
  await go(state.item.x, state.item.y - 22);
  await cmd({ action: 'grip' }); assert.equal(state.hold, true, 'item gripped');
  await go(310, 170);
  await cmd({ action: 'grip' }); assert.equal(state.placed, true, 'item placed in tote');
  tx({ type: 'handback' });
  const end = await wait('session_end');
  assert.equal(end.outcome, 'handback');
  const stats = await wait('stats'); assert.equal(stats.done, 1);
  await sleep(200);
  const lines = fs.readFileSync(path.join(DATA, end.episode), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(lines[0].kind, 'start'); assert.equal(lines.at(-1).kind, 'end');
  assert.equal(lines.filter(l => l.kind === 'cmd').length, n);
  console.log(`PASS: ${n} commands, episode ${end.episode} has ${lines.length} lines`);
  done(0);
})().catch(e => { console.error('FAIL:', e.message); done(1); });
