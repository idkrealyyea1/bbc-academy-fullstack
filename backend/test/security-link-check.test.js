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

test('lesson and submission links must be web links; normal links still work', async () => {
  const teacher = await makeUser('teacher', 'url-teacher@test.local');
  const student = await makeUser('student', 'url-student@test.local');
  const course = await store.createCourse({ slug: 'url-course', title_en: 'Url course', is_published: true, teacher_id: teacher.id });
  await store.createEnrolment({ student_id: student.id, course_id: course.id, status: 'active' });
  const token = await login('url-teacher@test.local');
  const post = body => call('/api/lessons', { method: 'POST', token, body: { course_id: course.id, title_en: 'L', ...body } });
  for (const evil of ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'data:text/html,hi', 'vbscript:x', 'https://x.com/a b', 'https://x.com/"onmouseover=']) {
    assert.equal((await post({ content_url: evil })).status, 400, evil);
  }
  assert.equal((await post({ live_class_url: 'ftp://x.com/f' })).status, 400);
  const good = await post({ content_url: 'https://example.com/lesson', material_url: 'http://example.com/a.pdf', live_class_url: 'meet.google.com/abc-defg-hij' });
  assert.equal(good.status, 201);
  assert.equal(good.data.lesson.content_url, 'https://example.com/lesson');
  assert.equal(good.data.lesson.live_class_url, 'https://meet.google.com/abc-defg-hij');
  assert.equal((await post({})).status, 201);
  const assignment = await store.createAssignment({ course_id: course.id, teacher_id: teacher.id, title: 'Link homework', questions: [] });
  const stoken = await login('url-student@test.local');
  const sub = body => call('/api/submissions', { method: 'POST', token: stoken, body: { assignment_id: assignment.id, ...body } });
  assert.equal((await sub({ content_url: 'javascript:alert(1)' })).status, 400);
  assert.equal((await sub({ content_url: 'https://docs.google.com/document/d/1' })).status, 201);
});
