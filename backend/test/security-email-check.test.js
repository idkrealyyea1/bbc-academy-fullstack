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

test('email check keeps its old rule and cannot be used to freeze the server', async () => {
  const { isEmailForTest } = require('../src/server');
  const re = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  const alphabet = ['a', '.', '@', ' ', 'b'];
  // Every string up to length 6 over a small alphabet: new rule == old rule.
  const walk = (prefix, depth) => {
    if (prefix) assert.equal(isEmailForTest(prefix), re.test(prefix), JSON.stringify(prefix));
    if (depth) for (const c of alphabet) walk(prefix + c, depth - 1);
  };
  walk('', 6);
  const started = Date.now();
  const huge = 'a@' + '.'.repeat(500000) + '@';
  for (const path of ['/api/auth/login', '/api/booking-requests']) {
    const r = await call(path, { method: 'POST', body: { email: huge, full_name: 'x', password: 'whatever1' } });
    // Login rejects it outright; booking trims it to 200 chars first (as before) and answers fast.
    assert.ok(path === '/api/auth/login' ? r.status === 400 : r.status < 500, path + ' ' + r.status);
  }
  assert.ok(Date.now() - started < 3000, 'long email must be rejected fast');
});
