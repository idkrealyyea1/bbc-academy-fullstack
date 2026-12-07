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

test('placement scoring works for visitors without an account, and matches the saved result', async () => {
  const key = [1, 0, 1, 1, 1, 0, 1, 1, 0, 1, 0, 0, 0, 2, 1, 1, 1, 0, 1, 1];
  const perfect = await call('/api/placement-score', { method: 'POST', body: { answers: key } });
  assert.equal(perfect.status, 200);
  assert.deepEqual(perfect.data.result, { score: 20, total: 20, recommended_level: 'C2' });
  const wrong = key.map(a => (a + 1) % 3);
  const low = await call('/api/placement-score', { method: 'POST', body: { answers: wrong } });
  assert.equal(low.data.result.score, 0);
  assert.equal(low.data.result.recommended_level, 'A1');
  assert.equal((await call('/api/placement-score', { method: 'POST', body: { answers: [1, 2] } })).status, 400);
  assert.equal((await call('/api/placement-score', { method: 'POST', body: { answers: key.map(() => 7) } })).status, 400);
  // The saved path still stores the same server-side score.
  await makeUser('student', 'place-student@test.local');
  const token = await login('place-student@test.local');
  const saved = await call('/api/placement-tests', { method: 'POST', token, body: { answers: key } });
  assert.equal(saved.status, 201);
  assert.equal(saved.data.result.score, 20);
  assert.equal(saved.data.result.recommended_level, 'C2');
  assert.equal((await call('/api/placement-tests', { method: 'POST', body: { answers: key } })).status, 401);
});
