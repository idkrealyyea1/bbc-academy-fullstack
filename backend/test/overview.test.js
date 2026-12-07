const test = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcryptjs');
const { computeOverview } = require('../src/overview');
const { app, store } = require('../src/server');

const NOW = Date.parse('2026-12-07T12:00:00Z');
const iso = d => new Date(NOW - d * 86400000).toISOString();

function fixture() {
  return {
    users: [
      { id: 's1', role: 'student', created_at: iso(3) }, { id: 's2', role: 'student', created_at: iso(60) },
      { id: 's3', role: 'student', created_at: iso(1) }, { id: 't1', role: 'teacher', created_at: iso(90) },
    ],
    courses: [
      { id: 'c1', title_en: 'A1', level_id: 'L1', is_published: true },
      { id: 'c2', title_en: 'B1', level_id: null, is_published: false },
    ],
    levels: [{ id: 'L1', code: 'A1', name_en: 'Beginner' }, { id: 'L2', code: 'A2', name_en: 'Elementary' }],
    enrolments: [
      { student_id: 's1', course_id: 'c1', status: 'active' }, { student_id: 's2', course_id: 'c1', status: 'active' },
      { student_id: 's3', course_id: 'c1', status: 'pending' }, { student_id: 's1', course_id: 'c2', status: 'active' },
    ],
    bookings: [
      { status: 'pending', created_at: iso(0.1) }, { status: 'confirmed', created_at: iso(10) },
      { status: 'rejected', created_at: iso(40) }, { status: 'pending', created_at: new Date(NOW - 2 * 86400000) },
    ],
    assignments: [{ id: 'a1', course_id: 'c1' }, { id: 'a2', course_id: 'c1' }],
    submissions: [
      { assignment_id: 'a1', student_id: 's1', grade: 90 }, { assignment_id: 'a1', student_id: 's2', grade: null },
      { assignment_id: 'a1', student_id: 's3', grade: 50 }, // pending student: not counted
    ],
    attendance: [
      { course_id: 'c1', status: 'present' }, { course_id: 'c1', status: 'late' }, { course_id: 'c1', status: 'absent' },
      { course_id: 'c1', status: 'absent' }, { course_id: 'c1', status: 'excused' },
    ],
  };
}

test('computeOverview: counts, rates and level split', () => {
  const o = computeOverview(fixture(), NOW);
  assert.equal(o.totals.students, 3);
  assert.equal(o.totals.active_students, 2);
  assert.equal(o.totals.new_students_30d, 2);
  assert.equal(o.totals.pending_enrolments, 1);
  assert.equal(o.totals.published_courses, 1);
  assert.equal(o.bookings.total, 4);
  assert.equal(o.bookings.pending, 2);
  assert.equal(o.bookings.last_7d, 2);
  assert.equal(o.bookings.last_30d, 3);
  assert.equal(o.bookings.series_14d.length, 14);
  assert.equal(o.bookings.series_14d.reduce((a, d) => a + d.count, 0), 3);
  const c1 = o.courses.find(c => c.course_id === 'c1');
  assert.equal(c1.attendance_rate, 50); // (present+late)/(present+late+absent), excused ignored
  assert.equal(c1.homework_expected, 4);
  assert.equal(c1.homework_submitted, 2);
  assert.equal(c1.homework_graded, 1);
  assert.equal(c1.homework_rate, 50);
  assert.equal(o.courses.find(c => c.course_id === 'c2').attendance_rate, null);
  assert.equal(o.levels.rows.find(l => l.code === 'A1').enrolments, 2);
  assert.equal(o.levels.rows.find(l => l.code === 'A2').enrolments, 0);
  assert.equal(o.levels.no_level, 1);
  assert.equal(o.homework.rate, 50);
});

test('computeOverview: empty academy gives zeros and null rates, not NaN', () => {
  const o = computeOverview({ users: [], courses: [], levels: [], enrolments: [], bookings: [], assignments: [], submissions: [], attendance: [] }, NOW);
  assert.equal(o.totals.students, 0);
  assert.equal(o.attendance.rate, null);
  assert.equal(o.homework.rate, null);
  assert.equal(o.bookings.series_14d.length, 14);
});

test('GET /api/admin/overview: admin only, real data through the memory store', async () => {
  const server = app.listen(0);
  await new Promise(r => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (token) => {
    const res = await fetch(base + '/api/admin/overview', { headers: token ? { Authorization: `Bearer ${token}` } : {} });
    return { status: res.status, data: await res.json().catch(() => ({})) };
  };
  const tok = async (role, email) => {
    await store.createUser({ email, full_name: role, role, password_hash: await bcrypt.hash('Password1!', 10) });
    const r = await fetch(base + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password: 'Password1!' }) });
    return (await r.json()).token;
  };
  try {
    assert.equal((await call(null)).status, 401);
    for (const role of ['student', 'teacher', 'staff']) assert.equal((await call(await tok(role, `ov-${role}@test.local`))).status, 403);
    await store.createBookingRequest({ full_name: 'Overview Lead' });
    const r = await call(await tok('admin', 'ov-admin@test.local'));
    assert.equal(r.status, 200);
    const o = r.data.overview;
    assert.ok(o.bookings.pending >= 1);
    assert.equal(o.levels.rows.length, 6);
    assert.ok(o.courses.length >= 1);
    assert.ok(!JSON.stringify(o).includes('password'));
  } finally { server.close(); }
});
