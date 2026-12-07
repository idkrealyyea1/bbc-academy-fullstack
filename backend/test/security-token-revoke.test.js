const test = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcryptjs');
const { app, store } = require('../src/server');

let server;
let base;

test.before(async () => {
  server = app.listen(0);
  await new Promise(resolve => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(() => server.close());

async function call(path, { method = 'GET', body, token, headers: extraHeaders } = {}) {
  const headers = { 'Content-Type': 'application/json', ...(extraHeaders || {}) };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(base + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

async function makeUser(role, email) {
  return store.createUser({
    email,
    full_name: `Test ${role}`,
    role,
    password_hash: await bcrypt.hash('Password1!', 10),
  });
}

async function login(email) {
  const r = await call('/api/auth/login', { method: 'POST', body: { email, password: 'Password1!' } });
  assert.equal(r.status, 200);
  return r.data.token;
}

test('a password change or admin reset signs out older tokens; the changing device gets a fresh one', async () => {
  await makeUser('student', 'rev-student@test.local');
  await makeUser('admin', 'rev-admin@test.local');
  const old = await login('rev-student@test.local');
  assert.equal((await call('/api/auth/me', { token: old })).status, 200);
  const changed = await call('/api/profile/password', { method: 'POST', token: old, body: { current_password: 'Password1!', new_password: 'Fresh-Pass-77' } });
  assert.equal(changed.status, 200);
  assert.ok(changed.data.token);
  assert.equal((await call('/api/auth/me', { token: old })).status, 401);
  assert.equal((await call('/api/auth/me', { token: changed.data.token })).status, 200);
  // Admin reset kills the fresh one too.
  const admin = await login('rev-admin@test.local');
  const user = await store.findUserByEmail('rev-student@test.local');
  assert.equal((await call('/api/admin/users/' + user.id, { method: 'PUT', token: admin, body: { password: 'Admin-Reset-88' } })).status, 200);
  assert.equal((await call('/api/auth/me', { token: changed.data.token })).status, 401);
  // A token without the fingerprint (issued before this change) still works until it expires.
  const jwt = require('jsonwebtoken');
  const legacy = jwt.sign({ id: user.id, email: user.email, role: user.role }, process.env.JWT_SECRET || 'dev-only-change-me', { expiresIn: '1h' });
  assert.equal((await call('/api/auth/me', { token: legacy })).status, 200);
  // Default lifetime is one day.
  const fresh = jwt.decode(await login('rev-admin@test.local'));
  assert.ok(fresh.exp - fresh.iat <= 24 * 3600 + 5 && fresh.exp - fresh.iat >= 24 * 3600 - 5);
});
