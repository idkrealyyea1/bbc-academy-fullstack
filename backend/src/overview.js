// Admin overview numbers. Pure function over rows the store already returns,
// so it works the same on MemoryStore and PgStore and needs no new store method.
const DAY = 86400000;
const toMs = v => { const t = new Date(v).getTime(); return Number.isFinite(t) ? t : null; };
const pct = (n, d) => (d > 0 ? Math.round((n / d) * 1000) / 10 : null);

function computeOverview({ users, courses, levels, enrolments, bookings, assignments, submissions, attendance }, nowMs = Date.now()) {
  const students = users.filter(u => u.role === 'student');
  const teachers = users.filter(u => u.role === 'teacher');
  const active = enrolments.filter(e => e.status === 'active');
  const activeStudentIds = new Set(active.map(e => e.student_id));
  const since = d => nowMs - d * DAY;

  // Bookings: totals, status split and a 14-day series (oldest first, UTC days).
  const byStatus = { pending: 0, confirmed: 0, rejected: 0 };
  bookings.forEach(b => { if (byStatus[b.status] !== undefined) byStatus[b.status]++; });
  const series = [];
  for (let i = 13; i >= 0; i--) {
    const day = new Date(nowMs - i * DAY).toISOString().slice(0, 10);
    series.push({ date: day, count: bookings.filter(b => { const t = toMs(b.created_at); return t !== null && new Date(t).toISOString().slice(0, 10) === day; }).length });
  }
  const inLast = (rows, d) => rows.filter(r => { const t = toMs(r.created_at); return t !== null && t >= since(d); }).length;

  // Per-course rows.
  const courseRows = courses.map(c => {
    const act = active.filter(e => e.course_id === c.id);
    const actIds = new Set(act.map(e => e.student_id));
    const att = attendance.filter(a => a.course_id === c.id);
    const present = att.filter(a => a.status === 'present').length;
    const late = att.filter(a => a.status === 'late').length;
    const absent = att.filter(a => a.status === 'absent').length;
    // Excused absences are not counted for or against attendance.
    const attRate = pct(present + late, present + late + absent);
    const asg = assignments.filter(a => a.course_id === c.id);
    const asgIds = new Set(asg.map(a => a.id));
    const expected = asg.length * actIds.size;
    const done = new Set();
    let graded = 0;
    submissions.forEach(s => {
      if (!asgIds.has(s.assignment_id) || !actIds.has(s.student_id)) return;
      const k = s.assignment_id + '|' + s.student_id;
      if (done.has(k)) return;
      done.add(k);
      if (s.grade !== null && s.grade !== undefined) graded++;
    });
    const submitted = Math.min(done.size, expected);
    return {
      course_id: c.id, title_en: c.title_en, title_ar: c.title_ar || null, level_id: c.level_id || null,
      active_students: actIds.size, attendance_records: att.length, attendance_rate: attRate,
      assignments: asg.length, homework_expected: expected, homework_submitted: submitted, homework_graded: graded,
      homework_rate: pct(submitted, expected),
    };
  });

  // Level distribution: active enrolments grouped by the level of the course.
  const courseLevel = Object.fromEntries(courses.map(c => [c.id, c.level_id]));
  const levelRows = levels.map(l => ({
    level_id: l.id, code: l.code, name_en: l.name_en, name_ar: l.name_ar,
    enrolments: active.filter(e => courseLevel[e.course_id] === l.id).length,
  }));
  const noLevel = active.filter(e => !courseLevel[e.course_id] || !levels.some(l => l.id === courseLevel[e.course_id])).length;

  const totAtt = courseRows.reduce((a, r) => a + r.attendance_records, 0);
  const allAtt = attendance;
  const p = allAtt.filter(a => a.status === 'present').length + allAtt.filter(a => a.status === 'late').length;
  const ab = allAtt.filter(a => a.status === 'absent').length;
  const hwExp = courseRows.reduce((a, r) => a + r.homework_expected, 0);
  const hwSub = courseRows.reduce((a, r) => a + r.homework_submitted, 0);

  return {
    generated_at: new Date(nowMs).toISOString(),
    totals: {
      students: students.length, active_students: activeStudentIds.size, teachers: teachers.length,
      courses: courses.length, published_courses: courses.filter(c => c.is_published).length,
      new_students_30d: inLast(students, 30),
      pending_enrolments: enrolments.filter(e => e.status === 'pending').length,
    },
    bookings: {
      total: bookings.length, ...byStatus, last_7d: inLast(bookings, 7), last_30d: inLast(bookings, 30), series_14d: series,
    },
    attendance: { records: totAtt, rate: pct(p, p + ab) },
    homework: { expected: hwExp, submitted: hwSub, rate: pct(hwSub, hwExp) },
    courses: courseRows,
    levels: { rows: levelRows, no_level: noLevel },
  };
}

module.exports = { computeOverview };
