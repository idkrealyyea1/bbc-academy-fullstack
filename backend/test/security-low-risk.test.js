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

test('staff get no lesson list, malformed homework/course/grade fields are rejected, normal edits still work', async () => {
  const teacher = await makeUser('teacher', 'low-teacher@test.local');
  await makeUser('staff', 'low-staff@test.local');
  const student = await makeUser('student', 'low-student@test.local');
  const course = await store.createCourse({ slug: 'low-course', title_en: 'Low course', is_published: true, teacher_id: teacher.id });
  await store.createLesson({ course_id: course.id, title_en: 'Lesson one' });
  const staff = await login('low-staff@test.local');
  assert.deepEqual((await call('/api/lessons', { token: staff })).data.lessons, []);
  const token = await login('low-teacher@test.local');
  assert.equal((await call('/api/lessons', { token })).data.lessons.length, 1);

  const hw = body => call('/api/assignments', { method: 'POST', token, body: { course_id: course.id, title: 'HW', ...body } });
  assert.equal((await hw({ due_date: 'not-a-date' })).status, 400);
  assert.equal((await hw({ description: { x: 1 } })).status, 400);
  const good = await hw({ due_date: '2030-01-31', description: 'Read chapter 1' });
  assert.equal(good.status, 201);

  await store.createEnrolment({ student_id: student.id, course_id: course.id, status: 'active' });
  const stoken = await login('low-student@test.local');
  const sub = await call('/api/submissions', { method: 'POST', token: stoken, body: { assignment_id: good.data.assignment.id, content_text: 'done' } });
  assert.equal(sub.status, 201);
  const grade = body => call('/api/submissions/' + sub.data.submission.id + '/grade', { method: 'POST', token, body });
  assert.equal((await grade({ grade: 80, feedback: { a: 1 } })).status, 400);
  assert.equal((await grade({ grade: 80, feedback: 'Well done' })).status, 200);

  const put = body => call('/api/courses/' + course.id, { method: 'PUT', token, body });
  assert.equal((await put({ title_en: { x: 1 } })).status, 400);
  assert.equal((await put({ duration_weeks: 'abc' })).status, 400);
  assert.equal((await put({ is_published: 'yes' })).status, 400);
  assert.equal((await put({ title_en: 'Renamed', duration_weeks: 8, is_published: false })).status, 200);
});

test('admin setup key still opens registration and a wrong or missing key does not', async () => {
  process.env.ADMIN_SETUP_KEY = 'unit-test-setup-key';
  try {
    const body = { email: 'key-user@test.local', password: 'Blue-River-42', full_name: 'Key User' };
    assert.equal((await call('/api/auth/register', { method: 'POST', body })).status, 403);
    assert.equal((await call('/api/auth/register', { method: 'POST', body, headers: { 'x-admin-setup-key': 'unit-test-setup-kez' } })).status, 403);
    assert.equal((await call('/api/auth/register', { method: 'POST', body, headers: { 'x-admin-setup-key': 'unit-test-setup-key' } })).status, 201);
  } finally { delete process.env.ADMIN_SETUP_KEY; }
});
