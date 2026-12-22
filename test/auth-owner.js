// Login, robot keys and the owner dashboard API. Robots without a key are
// refused here (OPEN_ROBOTS is off), as on a real deployment.
const assert = require('assert');
const { harness, client, runSession, sleep } = require('./helpers');

const h = harness({ SIGNUP_CODE: 'letmein' });
(async () => {
  h.run('server.js'); await h.waitUp();
  const signup = b => h.call('POST', '/api/signup', { code: 'letmein', password: 'correct-horse', ...b });

  // Accounts
  assert.equal((await h.call('POST', '/api/signup', { email: 'x@example.test', password: 'correct-horse', role: 'operator', code: 'nope' })).status, 403, 'invite code enforced');
  assert.equal((await signup({ email: 'bad', role: 'operator' })).status, 400, 'email validated');
  assert.equal((await signup({ email: 'short@example.test', password: 'short', role: 'operator' })).status, 400, 'password length');
  const owner = (await signup({ email: 'owner@example.test', name: 'Acme Robotics', role: 'owner' })).data;
  const other = (await signup({ email: 'other@example.test', role: 'owner' })).data;
  const opr = (await signup({ email: 'op@example.test', name: 'Mila', role: 'operator' })).data;
  assert.equal((await signup({ email: 'OP@example.test', role: 'operator' })).status, 400, 'duplicate email');
  const login = await h.call('POST', '/api/login', { email: 'owner@example.test', password: 'correct-horse' });
  assert.equal(login.status, 200); assert.match(login.headers.get('set-cookie'), /rh_session=.*HttpOnly/);
  assert.equal((await h.call('POST', '/api/login', { email: 'owner@example.test', password: 'wrong-password' })).status, 401);
  assert.equal((await h.call('GET', '/api/me')).status, 401, 'me needs login');
  assert.equal((await h.call('GET', '/api/me', null, owner.token)).data.user.role, 'owner');
  assert.equal((await h.call('GET', '/api/owner/overview', null, opr.token)).status, 404, 'operators cannot see owner API');

  // Owner registers a robot and gets its key once
  const add = await h.call('POST', '/api/owner/robots', { name: 'Picker 1', model: 'SO-100 arm', site: 'Sofia BG' }, owner.token);
  assert.equal(add.status, 200); const { robot, key } = add.data; assert.match(key, /^rk_/);

  // Robot without a key, or with a wrong key, is refused
  const anon = client(h.env.DISPATCH_URL); await anon.open; anon.tx({ type: 'hello', role: 'robot', id: 'sim-01' });
  assert.equal((await anon.closed).code, 4001, 'unregistered robot refused');
  const wrong = client(h.env.DISPATCH_URL); await wrong.open; wrong.tx({ type: 'hello', role: 'robot', id: robot.id, key: 'rk_wrong' });
  assert.equal((await wrong.closed).code, 4001, 'wrong key refused');
  // Owner accounts cannot drive robots; no token cannot either
  const ow = client(h.env.DISPATCH_URL); await ow.open; ow.tx({ type: 'hello', role: 'operator', token: owner.token });
  assert.equal((await ow.closed).code, 4001, 'owner cannot join as operator');
  const nt = client(h.env.DISPATCH_URL); await nt.open; nt.tx({ type: 'hello', role: 'operator' });
  assert.equal((await nt.closed).code, 4001, 'operator needs login');

  // The registered robot joins with its key and an operator completes a session
  h.run('robot-sim.js', { ROBOT_KEYS: `${robot.id}:${key}` });
  const op = client(h.env.DISPATCH_URL); await op.open;
  op.tx({ type: 'hello', role: 'operator', token: opr.token }); await op.wait('welcome');
  const { start, end } = await runSession(op);
  assert.equal(start.robot.name, 'Picker 1'); assert.equal(start.robot.site, 'Sofia BG');
  assert.equal(end.outcome, 'handback');
  await sleep(300);

  // Owner dashboard sees the robot and the session
  const ov = (await h.call('GET', '/api/owner/overview', null, owner.token)).data;
  assert.equal(ov.robots.length, 1); assert.equal(ov.robots[0].online, true);
  assert.equal(ov.sessions.length, 1);
  const s = ov.sessions[0];
  assert.equal(s.outcome, 'handback'); assert.equal(s.operatorName, 'Mila'); assert.equal(s.robotName, 'Picker 1');
  assert.ok(s.billed >= 0.45, 'billed at least one minute');
  assert.equal((await h.call('GET', '/api/owner/overview', null, other.token)).data.sessions.length, 0, 'other owners see nothing');

  // Episode download is limited to the robot's owner
  const ep = await h.call('GET', '/api/owner/episodes/' + s.episode, null, owner.token);
  assert.equal(ep.status, 200); assert.match(ep.data, /"kind":"start"/);
  assert.equal((await h.call('GET', '/api/owner/episodes/' + s.episode, null, other.token)).status, 404);
  assert.equal((await h.call('GET', '/api/owner/episodes/..%2Fdb.json', null, owner.token)).status, 404);

  // Operator history
  const hist = (await h.call('GET', '/api/operator/history', null, opr.token)).data.sessions;
  assert.equal(hist.length, 1); assert.equal(hist[0].earned, 1.2);

  // New key disconnects the robot; removing it works
  const rot = await h.call('POST', `/api/owner/robots/${robot.id}/key`, {}, owner.token);
  assert.equal(rot.status, 200); assert.notEqual(rot.data.key, key);
  await sleep(200);
  assert.equal((await h.call('GET', '/api/owner/overview', null, owner.token)).data.robots[0].online, false, 'old key dropped');
  assert.equal((await h.call('DELETE', `/api/owner/robots/${robot.id}`, null, other.token)).status, 404, 'cannot remove others\u2019 robots');
  assert.equal((await h.call('DELETE', `/api/owner/robots/${robot.id}`, null, owner.token)).status, 200);

  // Logout ends the token
  await h.call('POST', '/api/logout', null, opr.token);
  assert.equal((await h.call('GET', '/api/me', null, opr.token)).status, 401);
  console.log('PASS auth-owner: accounts, robot keys, owner dashboard API, episode access');
  h.done(0);
})().catch(e => { console.error('FAIL auth-owner:', e.stack); h.done(1); });
