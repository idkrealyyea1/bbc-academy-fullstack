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

test('too many wrong passwords lock that login name, other accounts are unaffected', async () => {
  await makeUser('student', 'lock-a@test.local');
  await makeUser('student', 'lock-b@test.local');
  for (let i = 0; i < 10; i++) {
    const r = await call('/api/auth/login', { method: 'POST', body: { email: 'lock-a@test.local', password: 'wrong-' + i } });
    assert.equal(r.status, 401);
  }
  // Even the right password is refused while locked.
  const locked = await call('/api/auth/login', { method: 'POST', body: { email: 'lock-a@test.local', password: 'Password1!' } });
  assert.equal(locked.status, 429);
  const other = await call('/api/auth/login', { method: 'POST', body: { email: 'lock-b@test.local', password: 'Password1!' } });
  assert.equal(other.status, 200);
});

test('a correct login clears earlier failures; unknown accounts get the same answer as wrong passwords', async () => {
  await makeUser('student', 'clear-a@test.local');
  for (let i = 0; i < 4; i++) await call('/api/auth/login', { method: 'POST', body: { email: 'clear-a@test.local', password: 'nope' + i } });
  assert.equal((await call('/api/auth/login', { method: 'POST', body: { email: 'clear-a@test.local', password: 'Password1!' } })).status, 200);
  for (let i = 0; i < 4; i++) await call('/api/auth/login', { method: 'POST', body: { email: 'clear-a@test.local', password: 'nope' + i } });
  assert.equal((await call('/api/auth/login', { method: 'POST', body: { email: 'clear-a@test.local', password: 'Password1!' } })).status, 200);
  const ghost = await call('/api/auth/login', { method: 'POST', body: { email: 'nobody-here@test.local', password: 'whatever123' } });
  assert.equal(ghost.status, 401);
  assert.equal(ghost.data.error, 'Invalid email or password');
});

test('very common passwords are refused for new passwords, normal ones still work', async () => {
  const token = await (async () => { await makeUser('admin', 'pw-admin@test.local'); return login('pw-admin@test.local'); })();
  const weak = await call('/api/admin/users', { method: 'POST', token, body: { email: 'weak1@test.local', password: '12345678', full_name: 'Weak' } });
  assert.equal(weak.status, 400);
  const same = await call('/api/admin/users', { method: 'POST', token, body: { email: 'weak2@test.local', password: 'aaaaaaaaaa', full_name: 'Weak' } });
  assert.equal(same.status, 400);
  const fine = await call('/api/admin/users', { method: 'POST', token, body: { email: 'fine1@test.local', password: 'Blue-River-42', full_name: 'Fine' } });
  assert.equal(fine.status, 201);
});
