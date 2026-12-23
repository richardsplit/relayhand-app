// Small file-backed store: accounts, login tokens, registered robots and the
// history of finished sessions. Good enough for one dispatch server; swap for
// a real database when there is more than one.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const TOKEN_DAYS = 30;

function createStore(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const dbFile = path.join(dir, 'db.json');
  const histFile = path.join(dir, 'sessions.jsonl');
  let db = { users: [], tokens: [], robots: [] };
  try { db = { ...db, ...JSON.parse(fs.readFileSync(dbFile, 'utf8')) }; } catch {}
  let history = [];
  try { history = fs.readFileSync(histFile, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse); } catch {}

  const save = () => {
    const tmp = dbFile + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(db, null, 1));
    fs.renameSync(tmp, dbFile);
  };
  const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex');
  const newId = p => p + crypto.randomBytes(6).toString('hex');
  const hashPw = (pw, salt = crypto.randomBytes(16).toString('hex')) =>
    salt + ':' + crypto.scryptSync(String(pw), salt, 64).toString('hex');
  const checkPw = (pw, stored) => {
    const [salt, hex] = String(stored).split(':');
    const a = Buffer.from(hex || '', 'hex'), b = crypto.scryptSync(String(pw), salt || '', 64);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  };
  const publicUser = u => u && { id: u.id, email: u.email, name: u.name, role: u.role };

  return {
    publicUser,
    createUser({ email, password, name, role }) {
      email = String(email || '').trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error('Enter a valid email address.');
      if (String(password || '').length < 8) throw new Error('Password must be at least 8 characters.');
      if (!['operator', 'owner'].includes(role)) throw new Error('Choose operator or robot owner.');
      if (db.users.some(u => u.email === email)) throw new Error('An account with that email already exists.');
      const u = { id: newId('u'), email, name: String(name || email.split('@')[0]).trim().slice(0, 40),
        role, pw: hashPw(password), createdAt: Date.now() };
      db.users.push(u); save();
      return publicUser(u);
    },
    login(email, password) {
      const u = db.users.find(x => x.email === String(email || '').trim().toLowerCase());
      // Hash anyway when the user does not exist, so timing does not reveal accounts.
      const ok = u ? checkPw(password, u.pw) : (checkPw(password, hashPw('x')), false);
      if (!ok) return null;
      const token = crypto.randomBytes(32).toString('base64url');
      const now = Date.now();
      db.tokens = db.tokens.filter(t => t.expires > now);
      db.tokens.push({ hash: sha(token), userId: u.id, expires: now + TOKEN_DAYS * 864e5 });
      save();
      return { token, user: publicUser(u) };
    },
    logout(token) { const h = sha(token); db.tokens = db.tokens.filter(t => t.hash !== h); save(); },
    userByToken(token) {
      if (!token) return null;
      const h = sha(token), t = db.tokens.find(x => x.hash === h && x.expires > Date.now());
      return t ? publicUser(db.users.find(u => u.id === t.userId)) : null;
    },

    addRobot(ownerId, { name, model, site }) {
      const key = 'rk_' + crypto.randomBytes(24).toString('base64url');
      const r = { id: 'rb-' + crypto.randomBytes(4).toString('hex'), ownerId,
        name: String(name || 'Robot').trim().slice(0, 40), model: String(model || '').trim().slice(0, 40),
        site: String(site || '').trim().slice(0, 40), keyHash: sha(key), createdAt: Date.now() };
      db.robots.push(r); save();
      return { robot: this.publicRobot(r), key };
    },
    removeRobot(ownerId, id) {
      const n = db.robots.length;
      db.robots = db.robots.filter(r => !(r.id === id && r.ownerId === ownerId));
      if (db.robots.length !== n) { save(); return true; }
      return false;
    },
    rotateKey(ownerId, id) {
      const r = db.robots.find(x => x.id === id && x.ownerId === ownerId); if (!r) return null;
      const key = 'rk_' + crypto.randomBytes(24).toString('base64url');
      r.keyHash = sha(key); save();
      return key;
    },
    robot(id) { return db.robots.find(r => r.id === id) || null; },
    checkRobotKey(id, key) {
      const r = db.robots.find(x => x.id === id);
      if (!r || !key) return null;
      const a = Buffer.from(r.keyHash, 'hex'), b = Buffer.from(sha(key), 'hex');
      return crypto.timingSafeEqual(a, b) ? r : null;
    },
    robotsOf(ownerId) { return db.robots.filter(r => r.ownerId === ownerId).map(this.publicRobot); },
    publicRobot(r) { return { id: r.id, name: r.name, model: r.model, site: r.site, createdAt: r.createdAt }; },

    recordSession(rec) { history.push(rec); fs.appendFileSync(histFile, JSON.stringify(rec) + '\n'); },
    history() { return history; }
  };
}

module.exports = { createStore };
