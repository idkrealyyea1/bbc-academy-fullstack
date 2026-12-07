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

test('a pending or cancelled enrolment does not unlock lessons, homework or submissions', async () => {
  const teacher = await makeUser('teacher', 'gate-teacher@test.local');
  const student = await makeUser('student', 'gate-student@test.local');
  const course = await store.createCourse({ slug: 'gate-course', title_en: 'Gate course', is_published: true, teacher_id: teacher.id });
  const lesson = await store.createLesson({ course_id: course.id, title_en: 'Secret lesson', content_url: 'https://example.com/x' });
  const assignment = await store.createAssignment({ course_id: course.id, teacher_id: teacher.id, title: 'Gate homework', questions: [] });
  const token = await login('gate-student@test.local');

  // Self-enrolment is pending: no access yet.
  const enrol = await call('/api/enrolments', { method: 'POST', token, body: { course_id: course.id } });
  assert.equal(enrol.status, 201);
  assert.equal(enrol.data.enrolment.status, 'pending');
  assert.equal((await call('/api/lessons?course_id=' + course.id, { token })).status, 403);
  assert.equal((await call('/api/lessons', { token })).data.lessons.length, 0);
  assert.equal((await call('/api/assignments', { token })).data.assignments.length, 0);
  const sub = await call('/api/submissions', { method: 'POST', token, body: { assignment_id: assignment.id, content_text: 'hi' } });
  assert.equal(sub.status, 403);

  // The academy approves: access opens.
  await store.updateEnrolment(enrol.data.enrolment.id, 'active');
  assert.equal((await call('/api/lessons?course_id=' + course.id, { token })).status, 200);
  assert.equal((await call('/api/lessons', { token })).data.lessons.some(l => l.id === lesson.id), true);
  assert.equal((await call('/api/assignments', { token })).data.assignments.length, 1);
  assert.equal((await call('/api/submissions', { method: 'POST', token, body: { assignment_id: assignment.id, content_text: 'hi' } })).status, 201);

  // Finished courses stay readable; cancelled ones close again.
  await store.updateEnrolment(enrol.data.enrolment.id, 'completed');
  assert.equal((await call('/api/lessons?course_id=' + course.id, { token })).status, 200);
  await store.updateEnrolment(enrol.data.enrolment.id, 'cancelled');
  assert.equal((await call('/api/lessons?course_id=' + course.id, { token })).status, 403);
});
