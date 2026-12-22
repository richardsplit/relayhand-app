// End-to-end check: start dispatch and one simulated robot, sign up as an
// operator, accept the help request, carry the item to the tote, hand back,
// and confirm the episode file was written.
const fs = require('fs'), path = require('path');
const assert = require('assert');
const { harness, client, runSession, sleep } = require('./helpers');

const h = harness({ OPEN_ROBOTS: '1' });
(async () => {
  h.run('server.js'); await h.waitUp(); h.run('robot-sim.js'); await sleep(300);
  const su = await h.call('POST', '/api/signup', { email: 'op@example.test', password: 'correct-horse', name: 'E2E Op', role: 'operator' });
  assert.equal(su.status, 200, JSON.stringify(su.data));
  const op = client(h.env.DISPATCH_URL); await op.open;
  op.tx({ type: 'hello', role: 'operator', token: su.data.token });
  const welcome = await op.wait('welcome'); assert.equal(welcome.user.name, 'E2E Op');
  const { end, n } = await runSession(op);
  assert.equal(end.outcome, 'handback');
  const stats = await op.wait(m => m.type === 'stats' && m.done > 0); assert.equal(stats.done, 1); assert.equal(stats.earned, 1.2);
  await sleep(200);
  const lines = fs.readFileSync(path.join(h.DATA, 'episodes', end.episode), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(lines[0].kind, 'start'); assert.equal(lines[0].operator.name, 'E2E Op'); assert.equal(lines.at(-1).kind, 'end');
  assert.equal(lines.filter(l => l.kind === 'cmd').length, n);
  console.log(`PASS e2e: ${n} commands, episode ${end.episode} has ${lines.length} lines`);
  h.done(0);
})().catch(e => { console.error('FAIL e2e:', e.message); h.done(1); });
