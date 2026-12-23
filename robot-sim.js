// Simulated robots. Each one works on its own, gets stuck now and then, asks
// for help, and obeys operator commands while under remote control.
// A real robot would run the same protocol from a small ROS 2 node.
const WebSocket = require('ws');
const URL = process.env.DISPATCH_URL || 'ws://localhost:8080/ws';
const COUNT = +(process.env.ROBOTS || 4);
const STUCK_MS = +(process.env.STUCK_MS || 6000); // average time before a robot gets stuck
const NET_MS = +(process.env.NET_MS || 0);        // extra one-way delay to imitate a distant site
// Registered robots: ROBOT_KEYS="rb-1a2b3c4d:rk_...,rb-5e6f:rk_..." (ids and keys from the owner dashboard).
// Without it the robots join as unregistered sim-01, sim-02 ..., which the server allows only with OPEN_ROBOTS=1.
const KEYS = (process.env.ROBOT_KEYS || '').split(',').filter(Boolean).map(p => { const i = p.indexOf(':'); return { id: p.slice(0, i), key: p.slice(i + 1) }; });

const MODELS = ['Unitree G1', 'SO-100 arm', 'Franka FR3', 'AgileX Piper'];
const SITES = ['Frankfurt DE', 'Milan IT', 'Vienna AT', 'Rotterdam NL'];
const REASONS = ['Grasp failed 3 times', 'Object not recognised', 'Item wedged in bin', 'Low confidence on placement'];
const TOTE = { x1: 255, x2: 365, y1: 150 };
const pick = a => a[Math.floor(Math.random() * a.length)];
const later = fn => NET_MS ? setTimeout(fn, NET_MS) : fn();

function newTask() {
  return { x: 200, y: 60, hold: false, item: { x: 70 + Math.random() * 80, y: 175 + Math.random() * 30 }, placed: false };
}

function robot(i) {
  const id = KEYS[i]?.id || `sim-${String(i + 1).padStart(2, '0')}`;
  const ws = new WebSocket(URL);
  let mode = 'autonomous', st = newTask(), acked = 0, timer = null;
  const tx = m => later(() => ws.readyState === 1 && ws.send(JSON.stringify(m)));
  const pushState = () => tx({ type: 'state', state: st, ack: acked });
  const planStuck = () => {
    clearTimeout(timer);
    timer = setTimeout(() => { if (mode !== 'autonomous') return; mode = 'waiting'; st = newTask(); pushState();
      tx({ type: 'help', reason: pick(REASONS) }); }, STUCK_MS * (0.5 + Math.random()));
  };
  const apply = cmd => {
    if (cmd.action === 'move') {
      const d = 14;
      if (cmd.dir === 'left') st.x = Math.max(20, st.x - d);
      if (cmd.dir === 'right') st.x = Math.min(380, st.x + d);
      if (cmd.dir === 'up') st.y = Math.max(20, st.y - d);
      if (cmd.dir === 'down') st.y = Math.min(200, st.y + d);
      if (st.hold) { st.item.x = st.x; st.item.y = st.y + 22; }
    } else if (cmd.action === 'grip') {
      if (!st.hold) {
        if (Math.abs(st.x - st.item.x) < 18 && Math.abs(st.y + 22 - st.item.y) < 22) st.hold = true;
      } else {
        st.hold = false; st.item.y = Math.min(215, st.y + 22);
        st.placed = st.item.x > TOTE.x1 && st.item.x < TOTE.x2 && st.item.y > TOTE.y1;
      }
    }
    if (cmd.n) acked = cmd.n;
  };
  ws.on('open', () => { ws.send(JSON.stringify({ type: 'hello', role: 'robot', id, key: KEYS[i]?.key, model: MODELS[i % MODELS.length],
    site: SITES[i % SITES.length], state: st })); planStuck(); });
  ws.on('message', raw => later(() => {
    const m = JSON.parse(raw);
    if (m.type === 'error') console.error(id, m.message);
    else if (m.type === 'takeover') { mode = 'teleop'; pushState(); }
    else if (m.type === 'cmd' && mode === 'teleop') { apply(m.cmd); pushState(); }
    else if (m.type === 'hold') mode = 'waiting';
    else if (m.type === 'release' || m.type === 'escalated') { mode = 'autonomous'; st = newTask(); planStuck(); }
  }));
  const beat = setInterval(() => { if (mode === 'teleop') pushState(); }, 500);
  ws.on('close', () => { clearInterval(beat); clearTimeout(timer); });
  ws.on('error', e => console.error(id, e.message));
  return ws;
}

const all = Array.from({ length: KEYS.length || COUNT }, (_, i) => robot(i));
console.log(`${all.length} simulated robots connecting to ${URL}`);
module.exports = { all };
