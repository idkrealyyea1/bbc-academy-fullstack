const express = require('express');
const cors = require('cors');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const rateLimit = require('express-rate-limit');
const { createStore, seedDemo } = require('./db');
const { computeOverview } = require('./overview');

const PORT = process.env.PORT || 4000;
const JWT_SECRET = process.env.JWT_SECRET || 'dev-only-change-me';
if (!process.env.JWT_SECRET && process.env.NODE_ENV === 'production') {
  console.error('FATAL: JWT_SECRET must be set in production.'); process.exit(1);
}
const store = createStore();
const app = express();
// Render (and most hosts) put a proxy in front. Without this, every visitor
// shares one rate-limit bucket and the API logs a validation error per request.
if (process.env.NODE_ENV === 'production') app.set('trust proxy', 1);
app.disable('x-powered-by');
// Homework uploads arrive as base64 JSON on this one route, so it gets a larger
// body limit. It must be registered BEFORE the global parser, which would
// otherwise reject the body at 1 MB before this route ever sees it.
app.post('/api/assignments', express.json({ limit: '6mb' }));
app.use(express.json({ limit: '1mb' }));
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  next();
});
const origins = (process.env.CORS_ORIGIN || 'http://localhost:8000,http://localhost:5173').split(',').map(s => s.trim()).filter(Boolean);
app.use(cors({ origin: (o, cb) => (!o || origins.includes(o) ? cb(null, true) : cb(new Error('CORS origin not allowed'))), credentials: true }));
app.use('/api/auth', rateLimit({ windowMs: 15 * 60 * 1000, max: 100, standardHeaders: true }));
// Wrong passwords from one IP are capped much lower than normal traffic.
app.use('/api/auth/login', rateLimit({ windowMs: 15 * 60 * 1000, max: 30, standardHeaders: true, skipSuccessfulRequests: true, message: { error: 'Too many failed attempts. Try again in a few minutes.' } }));

// --- Password rules (new passwords only; existing ones keep working) ---
const COMMON_PASSWORDS = new Set(['password', 'password1', 'password123', '12345678', '123456789', '1234567890', '87654321', '12341234',
  '11111111', '00000000', 'qwerty123', 'qwertyui', 'qwertyuiop', 'iloveyou', 'abc12345', 'abcd1234', '1q2w3e4r', 'admin123', 'admin1234',
  'welcome1', 'welcome123', 'letmein1', 'demo1234', 'demo1234!', 'bbc12345', 'bbcacademy', 'english1', 'english123']);
function passwordProblem(p, label = 'Password') {
  if (typeof p !== 'string' || p.length < 8) return `${label} must be at least 8 characters`;
  if (p.length > 200) return `${label} is too long`;
  if (/^(.)\1+$/.test(p) || COMMON_PASSWORDS.has(p.toLowerCase())) return `${label} is too common, choose a less guessable one`;
  return null;
}

// --- Login protection ---
// Per-account lock: too many wrong passwords for one login name pauses that
// name for a while, whichever IP the guesses come from. Kept in memory (one
// API process), so a restart clears it. A correct login clears the count.
const LOGIN_MAX_FAILS = 10;
const LOGIN_LOCK_MS = 15 * 60 * 1000;
const loginFails = new Map();
function loginKey(email, username) {
  const v = typeof username === 'string' && username.trim() ? username : (typeof email === 'string' ? email : '');
  return v.trim().toLowerCase().slice(0, 254);
}
function loginLocked(key) {
  const f = loginFails.get(key);
  if (!f) return false;
  if (Date.now() - f.first > LOGIN_LOCK_MS) { loginFails.delete(key); return false; }
  return f.count >= LOGIN_MAX_FAILS;
}
function loginFailed(key) {
  if (!key) return;
  const now = Date.now();
  const f = loginFails.get(key);
  if (!f || now - f.first > LOGIN_LOCK_MS) loginFails.set(key, { count: 1, first: now });
  else f.count++;
  if (loginFails.size > 5000) for (const [k, v] of loginFails) if (now - v.first > LOGIN_LOCK_MS) loginFails.delete(k);
}
// A real bcrypt compare runs even when the account does not exist, so the
// response time does not reveal which login names are real.
const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', 10);

const bad = (res, code, msg) => res.status(code).json({ error: msg });
const ok = (res, data, code = 200) => res.status(code).json(data);
const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const isEmail = s => typeof s === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s);
const reqStr = (b, f, max = 500) => typeof b[f] === 'string' && b[f].trim().length > 0 && b[f].length <= max;
const pick = (o, keys) => keys.reduce((r, k) => { if (o[k] !== undefined) r[k] = o[k]; return r; }, {});
// The academy runs on Gaza time. A class at 01:00 local is still "today" for
// the teacher, but the server clock (UTC) says yesterday — so any default date
// is computed in the academy's time zone, never from the server clock.
const ACADEMY_TZ = process.env.ACADEMY_TIMEZONE || 'Asia/Gaza';
const isDate = s => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
// Teachers sign in with a username. Returns null when absent, false when
// present but invalid, otherwise the normalised value.
function normaliseUsername(v) {
  if (v === undefined || v === null || String(v).trim() === '') return null;
  const u = String(v).trim().toLowerCase();
  return /^[a-z0-9_.]{3,30}$/.test(u) ? u : false;
}
function todayInAcademyTz() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: ACADEMY_TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}
// Public sign-up is open by nature (students self-serve); keep the flood cost
// high without blocking a real class intake.
const registerLimiter = rateLimit({ windowMs: 60 * 60 * 1000, max: 20, standardHeaders: true });
function publicUser(u) { if (!u) return null; const { password_hash, ...rest } = u; return rest; }
function sign(u) { return jwt.sign({ id: u.id, email: u.email, role: u.role }, JWT_SECRET, { expiresIn: process.env.JWT_EXPIRES_IN || '7d' }); }
async function auth(req, res, next) {
  const h = req.headers.authorization || '';
  const t = h.startsWith('Bearer ') ? h.slice(7) : null;
  if (!t) return bad(res, 401, 'Missing token');
  try {
    const payload = jwt.verify(t, JWT_SECRET);
    // The JWT role is up to 7 days old: re-read the user so a deleted or
    // demoted account loses access immediately instead of at token expiry.
    const u = await store.getUser(payload.id);
    if (!u) return bad(res, 401, 'Invalid or expired token');
    req.user = { id: u.id, email: u.email, role: u.role };
    next();
  } catch { return bad(res, 401, 'Invalid or expired token'); }
}
function optionalAuth(req, res, next) {
  const h = req.headers.authorization || '';
  const t = h.startsWith('Bearer ') ? h.slice(7) : null;
  if (!t) return next();
  let payload;
  try { payload = jwt.verify(t, JWT_SECRET); } catch { return next(); }
  store.getUser(payload.id).then(u => {
    if (u) req.user = { id: u.id, email: u.email, role: u.role };
    next();
  }).catch(() => next());
}
const roles = (...r) => (req, res, next) => (req.user && r.includes(req.user.role) ? next() : bad(res, 403, 'Forbidden for this role'));
const canManageCourse = (user, course) => !!user && (user.role === 'admin' || (user.role === 'teacher' && course.teacher_id === user.id));
async function canReadCourse(user, course) {
  if (!user) return false;
  if (user.role === 'admin') return true;
  if (user.role === 'teacher') return course.teacher_id === user.id;
  return store.isEnrolled(user.id, course.id);
}

app.get('/api/health', (req, res) => ok(res, { status: 'ok', store: store.kind, time: new Date().toISOString() }));
app.get('/', (req, res) => res.json({ name: 'BBC English Academy API', health: '/api/health', docs: 'docs/API.md' }));

// --- Auth ---
app.post('/api/auth/register', registerLimiter, wrap(async (req, res) => {
  // Booking-only policy: students apply via booking and an admin creates the
  // account, so public registration is closed unless the caller holds the
  // admin setup key (the same key that bootstraps the first admin).
  const setupKey = process.env.ADMIN_SETUP_KEY;
  if (!setupKey || req.headers['x-admin-setup-key'] !== setupKey) return bad(res, 403, 'Registration is closed: accounts are created by an admin');
  const { email, password, full_name, role } = req.body || {};
  if (!isEmail(email)) return bad(res, 400, 'Valid email required');
  { const pw = passwordProblem(password); if (pw) return bad(res, 400, pw); }
  if (!reqStr(req.body, 'full_name', 200)) return bad(res, 400, 'full_name required');
  const wanted = role || 'student';
  if (wanted === 'admin') {
    const key = process.env.ADMIN_SETUP_KEY;
    if (!key || req.headers['x-admin-setup-key'] !== key) return bad(res, 403, 'Admin registration requires ADMIN_SETUP_KEY');
  } else if (wanted !== 'student') {
    return bad(res, 403, 'Teachers and staff are created by an admin');
  }
  const username = normaliseUsername(req.body && req.body.username);
  if (username === false) return bad(res, 400, 'username must be 3-30 characters: letters, digits, underscore or dot only');
  if (await store.findUserByEmail(email)) return bad(res, 409, 'Email already registered');
  if (username && await store.findUserByUsername(username)) return bad(res, 409, 'Username already taken');
  const user = await store.createUser({ email, username, full_name: full_name.trim(), role: wanted, password_hash: await bcrypt.hash(password, 10) });
  return ok(res, { user: publicUser(user), token: sign(user) }, 201);
}));
app.post('/api/auth/login', wrap(async (req, res) => {
  const { email, username, password } = req.body || {};
  if (typeof password !== 'string') return bad(res, 400, 'Email and password required');
  // One identifier, two forms: an explicit username, an email value that has
  // an '@', or (from the single login field) a bare string that is a username.
  let user = null;
  if (username) user = await store.findUserByUsername(String(username).trim());
  else if (typeof email === 'string' && email.includes('@')) { if (!isEmail(email)) return bad(res, 400, 'Email and password required'); user = await store.findUserByEmail(email); }
  else if (typeof email === 'string' && email.trim()) user = await store.findUserByUsername(email.trim());
  else return bad(res, 400, 'Email and password required');
  const key = loginKey(email, username);
  if (loginLocked(key)) return bad(res, 429, 'Too many failed attempts. Try again in a few minutes.');
  const passwordOk = await bcrypt.compare(password, (user && user.password_hash) || DUMMY_HASH);
  if (!user || !passwordOk) { loginFailed(key); return bad(res, 401, 'Invalid email or password'); }
  loginFails.delete(key);
  return ok(res, { user: publicUser(user), token: sign(user) });
}));
app.get('/api/auth/me', auth, wrap(async (req, res) => ok(res, { user: publicUser(await store.getUser(req.user.id)) })));
app.get('/api/profile/me', auth, wrap(async (req, res) => ok(res, { user: publicUser(await store.getUser(req.user.id)) })));
app.put('/api/profile/me', auth, wrap(async (req, res) => {
  const p = {};
  if (req.body.full_name !== undefined) { if (!reqStr(req.body, 'full_name', 200)) return bad(res, 400, 'Invalid full_name'); p.full_name = req.body.full_name.trim(); }
  if (req.body.phone !== undefined) p.phone = String(req.body.phone).slice(0, 50);
  const u = await store.updateUser(req.user.id, p);
  return ok(res, { user: publicUser(u) });
}));
app.post('/api/profile/password', auth, wrap(async (req, res) => {
  const { current_password, new_password } = req.body || {};
  { const pw = passwordProblem(new_password, 'New password'); if (pw) return bad(res, 400, pw); }
  const u = await store.getUser(req.user.id);
  if (!u || !(await bcrypt.compare(String(current_password || ''), u.password_hash || ''))) return bad(res, 401, 'Current password is incorrect');
  await store.updateUser(u.id, { password_hash: await bcrypt.hash(new_password, 10) });
  // Existing JWTs stay valid until they expire (7 days by default); the new
  // password applies to the next sign-in.
  return ok(res, { updated: true });
}));

// --- Levels & courses ---
app.get('/api/levels', wrap(async (req, res) => ok(res, { levels: await store.listLevels() })));
app.get('/api/courses', optionalAuth, wrap(async (req, res) => {
  const all = await store.listCourses();
  const wantsAll = req.query.all === '1' && req.user && ['admin', 'teacher'].includes(req.user.role);
  const list = wantsAll
    ? all.filter(c => req.user.role === 'admin' || c.is_published || c.teacher_id === req.user.id)
    : all.filter(c => c.is_published);
  return ok(res, { courses: list });
}));
app.get('/api/courses/:id', optionalAuth, wrap(async (req, res) => {
  const c = await store.getCourse(req.params.id);
  if (!c) return bad(res, 404, 'Course not found');
  const canSee = c.is_published || (req.user && (req.user.role === 'admin' || (req.user.role === 'teacher' && c.teacher_id === req.user.id)));
  return canSee ? ok(res, { course: c }) : bad(res, 404, 'Course not found');
}));
app.post('/api/courses', auth, roles('admin', 'teacher'), wrap(async (req, res) => {
  const b = req.body || {};
  if (!reqStr(b, 'slug', 100) || !reqStr(b, 'title_en', 200)) return bad(res, 400, 'slug and title_en required');
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(b.slug.trim())) return bad(res, 400, 'slug must be lowercase letters, digits and hyphens only');
  if ((await store.listCourses()).some(c => c.slug === b.slug.trim())) return bad(res, 409, 'Slug already exists');
  // Mirror the PUT /api/courses/:id rule: an admin assigning a course must
  // name a real teacher, not a student, a missing id, or an admin. (A
  // teacher creating a course is forced to themselves below, so this check
  // is admin-only and cannot be used to take over another teacher's course.)
  if (req.user.role === 'admin' && b.teacher_id) {
    const t = await store.getUser(b.teacher_id);
    if (!t || t.role !== 'teacher') return bad(res, 400, 'teacher_id must be an existing teacher');
  }
  const c = await store.createCourse({
    slug: b.slug.trim(), level_id: b.level_id || null, title_en: b.title_en.trim(), title_ar: b.title_ar || null,
    description_en: b.description_en || null, description_ar: b.description_ar || null, duration_weeks: b.duration_weeks || null,
    price_amount: null, price_currency: 'ILS', is_published: b.is_published !== false,
    teacher_id: req.user.role === 'teacher' ? req.user.id : (b.teacher_id || null),
  });
  return ok(res, { course: c }, 201);
}));
app.put('/api/courses/:id', auth, roles('admin', 'teacher'), wrap(async (req, res) => {
  const c = await store.getCourse(req.params.id);
  if (!c) return bad(res, 404, 'Course not found');
  if (!canManageCourse(req.user, c)) return bad(res, 403, 'You can only edit your own courses');
  const patch = pick(req.body || {}, ['slug', 'level_id', 'title_en', 'title_ar', 'description_en', 'description_ar', 'duration_weeks', 'is_published']);
  // Only an admin may move a course to another teacher (a teacher must not be
  // able to hand their course to someone else, or take one over).
  if (req.body && req.body.teacher_id !== undefined && req.user.role !== 'admin') {
    return bad(res, 403, 'Only an admin can change the teacher of a course');
  }
  if (req.user.role === 'admin' && req.body && req.body.teacher_id !== undefined) {
    const next = req.body.teacher_id || null;
    if (next) {
      const t = await store.getUser(next);
      if (!t || t.role !== 'teacher') return bad(res, 400, 'teacher_id must be an existing teacher');
    }
    patch.teacher_id = next;
  }
  if (patch.slug !== undefined) {
    if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(patch.slug)) return bad(res, 400, 'slug must be lowercase letters, digits and hyphens only');
    if ((await store.listCourses()).some(x => x.slug === patch.slug && x.id !== c.id)) return bad(res, 409, 'Slug already exists');
  }
  const updated = await store.updateCourse(c.id, patch);
  return ok(res, { course: updated });
}));
app.delete('/api/courses/:id', auth, roles('admin'), wrap(async (req, res) => {
  const c = await store.getCourse(req.params.id);
  if (!c) return bad(res, 404, 'Course not found');
  return (await store.deleteCourse(c.id) ? ok(res, { deleted: true }) : bad(res, 404, 'Course not found'));
}));

// --- Lessons (auth: only enrolled students, the owning teacher, or admin) ---
app.get('/api/lessons', auth, wrap(async (req, res) => {
  const courseId = req.query.course_id || null;
  if (courseId) {
    const course = await store.getCourse(courseId);
    if (!course) return bad(res, 404, 'Course not found');
    if (!(await canReadCourse(req.user, course))) return bad(res, 403, 'Forbidden');
    return ok(res, { lessons: await store.listLessons(course.id) });
  }
  if (req.user.role === 'student') return ok(res, { lessons: await store.listLessonsForStudent(req.user.id) });
  if (req.user.role === 'teacher') return ok(res, { lessons: await store.listLessonsForTeacher(req.user.id) });
  return ok(res, { lessons: await store.listLessons() });
}));
app.post('/api/lessons', auth, roles('admin', 'teacher'), wrap(async (req, res) => {
  const b = req.body || {};
  if (!reqStr(b, 'course_id') || !reqStr(b, 'title_en', 200)) return bad(res, 400, 'course_id and title_en required');
  const course = await store.getCourse(b.course_id);
  if (!course) return bad(res, 404, 'Course not found');
  if (!canManageCourse(req.user, course)) return bad(res, 403, 'You can only add lessons to your own courses');
  return ok(res, { lesson: await store.createLesson({ course_id: course.id, title_en: b.title_en.trim(), title_ar: b.title_ar || null, content_url: b.content_url || null, material_url: b.material_url || null, live_class_url: b.live_class_url || null, order_no: b.order_no || 1 }) }, 201);
}));

// --- Booking requests (anonymous: students apply BEFORE having an account) ---
app.use('/api/booking-requests', rateLimit({ windowMs: 15 * 60 * 1000, max: 50, standardHeaders: true }));
app.post('/api/booking-requests', wrap(async (req, res) => {
  if (!reqStr(req.body, 'full_name', 200)) return bad(res, 400, 'full_name required');
  const b = req.body || {};
  const email = typeof b.email === 'string' && b.email.trim() ? b.email.trim().slice(0, 200) : null;
  if (email && !isEmail(email)) return bad(res, 400, 'Invalid email');
  const r = await store.createBookingRequest({
    full_name: b.full_name.trim(), email,
    phone: typeof b.phone === 'string' ? b.phone.slice(0, 50) : null,
    course: typeof b.course === 'string' ? b.course.slice(0, 200) : null,
    source: typeof b.source === 'string' ? b.source.slice(0, 50) : null,
    message: typeof b.message === 'string' ? b.message.slice(0, 2000) : null,
  });
  return ok(res, { booking_request: r }, 201);
}));
app.get('/api/admin/booking-requests', auth, roles('admin'), wrap(async (req, res) => ok(res, { booking_requests: await store.listBookingRequests() })));
app.put('/api/admin/booking-requests/:id', auth, roles('admin'), wrap(async (req, res) => {
  if (!['pending', 'confirmed', 'rejected'].includes(req.body?.status)) return bad(res, 400, 'status must be pending, confirmed or rejected');
  const r = await store.updateBookingRequest(req.params.id, req.body.status);
  return r ? ok(res, { booking_request: r }) : bad(res, 404, 'Booking request not found');
}));
app.delete('/api/admin/booking-requests/:id', auth, roles('admin'), wrap(async (req, res) => (await store.deleteBookingRequest(req.params.id) ? ok(res, { deleted: true }) : bad(res, 404, 'Booking request not found'))));

// --- Enrolments ---
app.post('/api/enrolments', auth, roles('student', 'admin'), wrap(async (req, res) => {
  if (!reqStr(req.body, 'course_id')) return bad(res, 400, 'course_id required');
  const course = await store.getCourse(req.body.course_id);
  if (!course) return bad(res, 404, 'Course not found');
  if (req.user.role !== 'admin' && req.body.student_id && req.body.student_id !== req.user.id) return bad(res, 403, 'Students may only enrol themselves');
  const studentId = req.user.role === 'admin' && req.body.student_id ? req.body.student_id : req.user.id;
  const student = await store.getUser(studentId);
  if (!student || student.role !== 'student') return bad(res, 404, 'Student not found');
  if (req.user.role !== 'admin' && !course.is_published) return bad(res, 404, 'Course not found');
  // A student enrolling themselves waits for the academy ('pending'); an admin
  // enrolling someone is the academy acting, so it is 'active' immediately.
  const status = req.user.role === 'admin' && req.body.student_id ? 'active' : 'pending';
  return ok(res, { enrolment: await store.createEnrolment({ student_id: student.id, course_id: course.id, status }) }, 201);
}));
app.get('/api/enrolments/me', auth, wrap(async (req, res) => ok(res, { enrolments: await store.listEnrolmentsForUser(req.user.id) })));
app.put('/api/enrolments/:id', auth, roles('admin'), wrap(async (req, res) => {
  const status = req.body?.status;
  if (!['pending', 'active', 'completed', 'cancelled'].includes(status)) return bad(res, 400, 'status must be pending, active, completed or cancelled');
  const updated = await store.updateEnrolment(req.params.id, status);
  return updated ? ok(res, { enrolment: updated }) : bad(res, 404, 'Enrolment not found');
}));
app.get('/api/enrolments', auth, roles('admin', 'teacher'), wrap(async (req, res) => ok(res, { enrolments: await store.listEnrolmentsAll(req.user.role === 'teacher' ? req.user.id : null) })));
app.delete('/api/enrolments/:id', auth, roles('admin'), wrap(async (req, res) => (await store.deleteEnrolment(req.params.id) ? ok(res, { deleted: true }) : bad(res, 404, 'Enrolment not found'))));

// --- Placement test: 20 questions, scored server-side ---
// Must match the 20 questions in frontend/app.js (QUIZ_ANSWERS), in order.
const PLACEMENT_ANSWERS = [1, 0, 1, 1, 1, 0, 1, 1, 0, 1, 0, 0, 0, 2, 1, 1, 1, 0, 1, 1];
function levelFor(score, total) {
  const r = score / total;
  if (r < 0.25) return 'A1'; if (r < 0.45) return 'A2'; if (r < 0.65) return 'B1';
  if (r < 0.85) return 'B2'; if (r < 0.95) return 'C1'; return 'C2';
}
app.post('/api/placement-tests', auth, wrap(async (req, res) => {
  const answers = req.body?.answers;
  if (!Array.isArray(answers) || answers.length !== 20 || answers.some(a => ![0, 1, 2].includes(a))) return bad(res, 400, 'answers must be an array of 20 option indexes (0-2)');
  let score = 0; answers.forEach((a, i) => { if (a === PLACEMENT_ANSWERS[i]) score++; });
  const result = await store.createPlacement({ student_id: req.user.id, score, total: 20, recommended_level: levelFor(score, 20), answers });
  return ok(res, { result }, 201);
}));
app.get('/api/placement-tests/me', auth, wrap(async (req, res) => ok(res, { results: await store.listPlacementsForUser(req.user.id) })));

// --- Homework: attachments and questions ---
// Files are accepted as base64 JSON (no multipart), sniffed by magic bytes,
// size-capped and served only through the authenticated endpoint below.
const MAX_HOMEWORK_FILE_BYTES = 2 * 1024 * 1024;
const HOMEWORK_FILE_SIGNATURES = [
  { mime: 'application/pdf', ext: 'pdf', magic: [0x25, 0x50, 0x44, 0x46] },
  { mime: 'image/png', ext: 'png', magic: [0x89, 0x50, 0x4e, 0x47] },
  { mime: 'image/jpeg', ext: 'jpg', magic: [0xff, 0xd8, 0xff] },
  { mime: 'image/webp', ext: 'webp', magic: [0x52, 0x49, 0x46, 0x46], check: b => b.toString('latin1', 8, 12) === 'WEBP' },
];
const HOMEWORK_QUESTION_TYPES = ['multiple_choice', 'fill_blank', 'translate', 'short_answer'];
const MAX_HOMEWORK_QUESTIONS = 30;

function safeFileName(name, ext) {
  const base = String(name || '').split(/[\\/]/).pop()
    .replace(/[\u0000-\u001f\u007f"'<>]/g, '')
    .replace(/\s+/g, ' ').trim().slice(0, 120);
  if (!base) return `homework.${ext}`;
  return new RegExp(`\\.${ext}$`, 'i').test(base) ? base : `${base}.${ext}`;
}

// Returns { file } , { file: null } or { error }. Trust nothing from the client:
// the extension, the declared MIME type and the size are all decided here.
function decodeHomeworkFile(input) {
  if (input === undefined || input === null) return { file: null };
  if (typeof input !== 'object' || typeof input.data !== 'string') return { error: 'file.data must be a base64 string' };
  const b64 = input.data.replace(/\s+/g, '');
  if (!b64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) return { error: 'file.data must be valid base64' };
  const buf = Buffer.from(b64, 'base64');
  if (!buf.length) return { error: 'file is empty' };
  if (buf.length > MAX_HOMEWORK_FILE_BYTES) return { error: 'file must be 2 MB or smaller' };
  const sig = HOMEWORK_FILE_SIGNATURES.find(t => t.magic.every((b, i) => buf[i] === b) && (!t.check || t.check(buf)));
  if (!sig) return { error: 'only PDF, PNG, JPEG or WebP files are allowed' };
  return { file: { filename: safeFileName(input.name, sig.ext), mime_type: sig.mime, byte_size: buf.length, data: buf } };
}

// Questions are stored whole (with answers) and stripped before a student sees
// them. Returns null when the payload is not a valid question list.
function normaliseQuestions(raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > MAX_HOMEWORK_QUESTIONS) return null;
  const out = [];
  for (let i = 0; i < raw.length; i++) {
    const q = raw[i];
    if (!q || typeof q !== 'object') return null;
    const type = q.type;
    const prompt = typeof q.prompt === 'string' ? q.prompt.trim() : '';
    if (!HOMEWORK_QUESTION_TYPES.includes(type) || !prompt || prompt.length > 1000) return null;
    const base = { id: `q${i + 1}`, type, prompt };
    if (type === 'multiple_choice') {
      const options = Array.isArray(q.options) ? q.options.map(o => (typeof o === 'string' ? o.trim() : '')) : [];
      if (options.length < 2 || options.length > 6 || options.some(o => !o || o.length > 300)) return null;
      const correct = Number(q.correct);
      if (!Number.isInteger(correct) || correct < 0 || correct >= options.length) return null;
      out.push({ ...base, options, correct });
    } else if (type === 'fill_blank' || type === 'translate') {
      const answers = (Array.isArray(q.answers) ? q.answers : [])
        .map(a => (typeof a === 'string' ? a.trim() : ''))
        .filter(a => a && a.length <= 500);
      const unique = answers.filter((a, idx) => answers.findIndex(b => b.toLowerCase() === a.toLowerCase()) === idx);
      if (!unique.length || unique.length > 6) return null;
      out.push({ ...base, answers: unique });
    } else {
      out.push(base);
    }
  }
  return out;
}

function studentQuestions(questions) {
  return (questions || []).map(q => {
    if (q.type === 'multiple_choice') return { id: q.id, type: q.type, prompt: q.prompt, options: q.options };
    return { id: q.id, type: q.type, prompt: q.prompt };
  });
}

// Marking is forgiving on case, spacing and punctuation, strict on wording.
function normaliseAnswerText(v) {
  return String(v == null ? '' : v).toLowerCase()
    .replace(/[’‘]/g, "'").replace(/[“”]/g, '"')
    .replace(/[.,!?;:]/g, ' ').replace(/\s+/g, ' ').trim();
}

// Auto-marks the objective question types (choose / complete / translate).
// Short answers are left for the teacher; the total only counts marked ones.
function markHomeworkAnswers(questions, answers) {
  const given = new Map();
  (answers || []).forEach(a => { if (a && typeof a.question_id === 'string') given.set(a.question_id, typeof a.answer === 'string' ? a.answer.trim() : ''); });
  let score = 0, total = 0;
  const lines = [];
  const stored = [];
  questions.forEach((q, i) => {
    const raw = given.get(q.id) || '';
    stored.push({ question_id: q.id, answer: raw });
    const label = `Q${i + 1}. ${q.prompt}`;
    if (q.type === 'multiple_choice') {
      total++;
      const idx = Number(raw);
      if (Number.isInteger(idx) && idx === q.correct) score++;
      lines.push(`${label} → ${Number.isInteger(idx) && q.options[idx] ? q.options[idx] : '(no answer)'}`);
    } else if (q.type === 'fill_blank' || q.type === 'translate') {
      total++;
      const got = normaliseAnswerText(raw);
      if (got && q.answers.some(a => normaliseAnswerText(a) === got)) score++;
      lines.push(`${label} → ${raw || '(no answer)'}`);
    } else {
      lines.push(`${label} → ${raw || '(no answer)'}`);
    }
  });
  return { answers: stored, score, total, summary: lines.join('\n') };
}

// --- Assignments / submissions / grades ---
app.post('/api/assignments', auth, roles('admin', 'teacher'), wrap(async (req, res) => {
  if (!reqStr(req.body, 'course_id') || !reqStr(req.body, 'title', 300)) return bad(res, 400, 'course_id and title required');
  const course = await store.getCourse(req.body.course_id);
  if (!course) return bad(res, 404, 'Course not found');
  if (!canManageCourse(req.user, course)) return bad(res, 403, 'You can only add assignments to your own courses');
  // Optional: homework can belong to one of this course's lessons.
  if (req.body.lesson_id) {
    const lessons = await store.listLessons(course.id);
    if (!lessons.some(l => l.id === req.body.lesson_id)) return bad(res, 400, 'lesson_id must be a lesson of this course');
  }
  const questions = normaliseQuestions(req.body.questions);
  if (questions === null) return bad(res, 400, 'questions must be a valid list (max 30) of choose, complete, translate or short-answer questions');
  const decoded = decodeHomeworkFile(req.body.file);
  if (decoded.error) return bad(res, 400, decoded.error);
  const assignment = await store.createAssignment({
    course_id: course.id, teacher_id: req.user.id, title: req.body.title.trim(),
    description: req.body.description || null, due_date: req.body.due_date || null, questions,
    lesson_id: req.body.lesson_id || null,
  });
  if (decoded.file) {
    try {
      await store.attachAssignmentFile({ assignment_id: assignment.id, ...decoded.file });
    } catch (err) {
      // Never leave an assignment behind that claims homework the student cannot open.
      await store.deleteAssignment(assignment.id);
      throw err;
    }
    assignment.has_file = true;
  }
  return ok(res, { assignment }, 201);
}));
app.get('/api/assignments', auth, wrap(async (req, res) => {
  const courseId = req.query.course_id || null;
  let list;
  if (req.user.role === 'admin') list = await store.listAssignments(courseId);
  else if (req.user.role === 'teacher') list = await store.listAssignmentsForTeacher(req.user.id);
  else list = await store.listAssignmentsForStudent(req.user.id);
  if (courseId && req.user.role !== 'admin') list = list.filter(a => a.course_id === courseId);
  // Answers must never reach a student's browser.
  if (req.user.role === 'student') list = list.map(a => ({ ...a, questions: studentQuestions(a.questions) }));
  return ok(res, { assignments: list });
}));
// Editing is limited to the owner of the course: title, description, due date,
// lesson, and the course itself while no student has handed anything in.
app.put('/api/assignments/:id', auth, roles('admin', 'teacher'), wrap(async (req, res) => {
  const assignment = await store.getAssignment(req.params.id);
  if (!assignment) return bad(res, 404, 'Assignment not found');
  const course = await store.getCourse(assignment.course_id);
  if (!course || !canManageCourse(req.user, course)) return bad(res, 403, 'You can only edit your own homework');
  const b = req.body || {};
  const patch = {};
  if (b.title !== undefined) { if (!reqStr(b, 'title', 300)) return bad(res, 400, 'Invalid title'); patch.title = b.title.trim(); }
  if (b.description !== undefined) patch.description = b.description ? String(b.description).slice(0, 5000) : null;
  if (b.due_date !== undefined) {
    if (b.due_date && !isDate(b.due_date)) return bad(res, 400, 'due_date must be YYYY-MM-DD');
    patch.due_date = b.due_date || null;
  }
  if (b.lesson_id !== undefined) {
    const targetCourse = b.course_id && b.course_id !== assignment.course_id ? b.course_id : assignment.course_id;
    if (b.lesson_id) {
      const lessons = await store.listLessons(targetCourse);
      if (!lessons.some(l => l.id === b.lesson_id)) return bad(res, 400, 'lesson_id must be a lesson of the homework course');
    }
    patch.lesson_id = b.lesson_id || null;
  }
  if (b.course_id !== undefined && b.course_id !== assignment.course_id) {
    const next = await store.getCourse(b.course_id);
    if (!next) return bad(res, 404, 'Course not found');
    if (!canManageCourse(req.user, next)) return bad(res, 403, 'You can only move homework between your own courses');
    const existing = await store.listSubmissions(assignment.id, null);
    if (existing.length) return bad(res, 409, 'Homework that already has submissions cannot change course');
    patch.course_id = next.id;
    if (patch.lesson_id === undefined) patch.lesson_id = null;
  }
  if (!Object.keys(patch).length) return bad(res, 400, 'Nothing to update');
  return ok(res, { assignment: await store.updateAssignment(assignment.id, patch) });
}));
app.delete('/api/assignments/:id', auth, roles('admin', 'teacher'), wrap(async (req, res) => {
  const assignment = await store.getAssignment(req.params.id);
  if (!assignment) return bad(res, 404, 'Assignment not found');
  const course = await store.getCourse(assignment.course_id);
  if (!course || !canManageCourse(req.user, course)) return bad(res, 403, 'You can only delete your own homework');
  await store.deleteAssignment(assignment.id);
  return ok(res, { deleted: true });
}));
// The only way to read an uploaded homework file: role and enrolment checked.
app.get('/api/assignment-files/:assignmentId', auth, wrap(async (req, res) => {
  const assignment = await store.getAssignment(req.params.assignmentId);
  if (!assignment) return bad(res, 404, 'Assignment not found');
  const allowed = req.user.role === 'admin'
    || (req.user.role === 'teacher' && assignment.teacher_id === req.user.id)
    || (req.user.role === 'student' && await store.isEnrolled(req.user.id, assignment.course_id));
  if (!allowed) return bad(res, 403, 'You do not have access to this homework');
  const file = await store.getAssignmentFile(assignment.id);
  if (!file) return bad(res, 404, 'No file attached to this assignment');
  res.setHeader('Content-Type', file.mime_type);
  res.setHeader('Content-Length', String(file.byte_size));
  res.setHeader('Content-Disposition', `inline; filename="${String(file.filename).replace(/"/g, '')}"`);
  res.setHeader('Cache-Control', 'private, no-store');
  return res.send(file.data);
}));
app.post('/api/submissions', auth, roles('student'), wrap(async (req, res) => {
  if (!reqStr(req.body, 'assignment_id')) return bad(res, 400, 'assignment_id required');
  const assignment = await store.getAssignment(req.body.assignment_id);
  if (!assignment) return bad(res, 404, 'Assignment not found');
  if (!(await store.isEnrolled(req.user.id, assignment.course_id))) return bad(res, 403, 'You are not enrolled in this course');
  const questions = Array.isArray(assignment.questions) ? assignment.questions : [];
  let payload;
  if (questions.length) {
    if (!Array.isArray(req.body.answers)) return bad(res, 400, 'answers must be an array');
    const known = new Set(questions.map(q => q.id));
    for (const a of req.body.answers) {
      if (!a || typeof a.question_id !== 'string' || !known.has(a.question_id)) return bad(res, 400, 'answers must reference the questions of this assignment');
      if (a.answer != null && (typeof a.answer !== 'string' || a.answer.length > 5000)) return bad(res, 400, 'each answer must be text (max 5000 characters)');
    }
    const marked = markHomeworkAnswers(questions, req.body.answers);
    if (!marked.answers.some(a => a.answer)) return bad(res, 400, 'Answer at least one question before submitting');
    payload = { content_text: marked.summary, content_url: null, answers: marked.answers, auto_score: marked.score, auto_total: marked.total };
  } else {
    if (!reqStr(req.body, 'content_text', 5000) && !reqStr(req.body, 'content_url', 1000)) return bad(res, 400, 'content_text or content_url required');
    payload = { content_text: req.body.content_text || null, content_url: req.body.content_url || null };
  }
  // Late is decided when the work arrives: a due date moved later must not
  // rewrite history. Dates are compared in the academy's timezone.
  payload.submitted_late = assignment.due_date ? todayInAcademyTz() > assignment.due_date : false;
  // 201 the first time, 200 when the student revises an existing answer.
  const submission = await store.createSubmission({ assignment_id: assignment.id, student_id: req.user.id, ...payload });
  const created = submission.created !== false;
  delete submission.created;
  return ok(res, { submission }, created ? 201 : 200);
}));
app.get('/api/submissions', auth, roles('admin', 'teacher'), wrap(async (req, res) => ok(res, { submissions: await store.listSubmissions(req.query.assignment_id || null, req.user.role === 'teacher' ? req.user.id : null) })));
app.post('/api/submissions/:id/grade', auth, roles('admin', 'teacher'), wrap(async (req, res) => {
  const grade = Number(req.body?.grade);
  if (!Number.isFinite(grade) || grade < 0 || grade > 100) return bad(res, 400, 'grade must be a number 0-100');
  const submission = await store.getSubmission(req.params.id);
  if (!submission) return bad(res, 404, 'Submission not found');
  const assignment = await store.getAssignment(submission.assignment_id);
  if (!assignment || !canManageCourse(req.user, { teacher_id: assignment.teacher_id })) return bad(res, 403, 'You can only grade your own courses');
  const s = await store.gradeSubmission(submission.id, grade, req.body?.feedback || null);
  return ok(res, { submission: s });
}));

// --- Attendance / announcements ---
app.post('/api/attendance', auth, roles('admin', 'teacher'), wrap(async (req, res) => {
  if (!reqStr(req.body, 'course_id') || !reqStr(req.body, 'student_id')) return bad(res, 400, 'course_id and student_id required');
  if (!['present', 'absent', 'late', 'excused'].includes(req.body.status || 'present')) return bad(res, 400, 'Invalid status');
  const course = await store.getCourse(req.body.course_id);
  if (!course) return bad(res, 404, 'Course not found');
  if (!canManageCourse(req.user, course)) return bad(res, 403, 'You can only mark attendance for your own courses');
  const student = await store.getUser(req.body.student_id);
  if (!student || student.role !== 'student') return bad(res, 404, 'Student not found');
  // Attendance is only for current class members. 'active' is the sole status
  // that means "currently enrolled": 'pending' has not been approved by the
  // academy yet, 'completed' means the course is finished, and 'cancelled'
  // means withdrawn. No schema change: status already exists on enrolments
  // (001_init.sql enrolment_status enum), and this check applies to admins
  // as well as teachers — an admin marking a non-member present would be
  // just as wrong a record. Ownership is checked before this, so a teacher
  // marking another teacher's course still gets 403 above, not here.
  const enrolment = await store.getEnrolment(student.id, course.id);
  if (!enrolment || enrolment.status !== 'active') return bad(res, 403, 'Student is not actively enrolled in this course');
  const attendedOn = req.body.attended_on || todayInAcademyTz();
  if (!isDate(attendedOn)) return bad(res, 400, 'attended_on must be YYYY-MM-DD');
  return ok(res, { attendance: await store.createAttendance({ course_id: course.id, student_id: student.id, lesson_id: req.body.lesson_id || null, status: req.body.status || 'present', attended_on: attendedOn }) }, 201);
}));
app.get('/api/attendance', auth, roles('admin', 'teacher'), wrap(async (req, res) => ok(res, { attendance: await store.listAttendance(req.query.course_id || null, req.user.role === 'teacher' ? req.user.id : null) })));
app.get('/api/me/attendance', auth, wrap(async (req, res) => ok(res, { attendance: await store.listAttendanceForUser(req.user.id) })));
app.post('/api/announcements', auth, roles('admin', 'teacher'), wrap(async (req, res) => {
  if (!reqStr(req.body, 'title', 300) || !reqStr(req.body, 'body', 5000)) return bad(res, 400, 'title and body required');
  const audience = req.body.audience || 'all';
  if (!['all', 'students', 'teachers'].includes(audience)) return bad(res, 400, 'audience must be all, students or teachers');
  return ok(res, { announcement: await store.createAnnouncement({ author_id: req.user.id, title: req.body.title.trim(), body: req.body.body, audience }) }, 201);
}));
app.get('/api/announcements', optionalAuth, wrap(async (req, res) => {
  const all = await store.listAnnouncements();
  const role = req.user?.role;
  const list = role === 'admin' ? all : all.filter(a => a.audience === 'all' || a.audience === (role === 'teacher' ? 'teachers' : role === 'student' ? 'students' : 'never'));
  return ok(res, { announcements: list });
}));

// --- Payments: PLACEHOLDER ONLY — records an intent/status, no provider, no money ---
app.post('/api/payments', auth, roles('admin'), wrap(async (req, res) => {
  if (req.body.amount !== undefined && req.body.amount !== null && (typeof req.body.amount !== 'number' || req.body.amount < 0)) return bad(res, 400, 'Invalid amount');
  return ok(res, { payment: await store.createPayment({ student_id: req.body.student_id || req.user.id, course_id: req.body.course_id || null, amount: req.body.amount ?? null, currency: req.body.currency || 'ILS', status: 'pending', provider_ref: null }), note: 'PLACEHOLDER: no payment provider is connected and no money moves. The owner must choose a provider before launch.' }, 201);
}));
app.get('/api/payments/me', auth, wrap(async (req, res) => ok(res, { payments: await store.listPaymentsForUser(req.user.id) })));
app.get('/api/payments', auth, roles('admin'), wrap(async (req, res) => ok(res, { payments: await store.listPaymentsAll() })));

// --- Admin ---
// Admin overview: read-only numbers for the dashboard home. Computed from
// rows the store already exposes, so MemoryStore and PgStore behave the same.
app.get('/api/admin/overview', auth, roles('admin'), wrap(async (req, res) => {
  const [users, courses, levels, enrolments, bookings, assignments, submissions, attendance] = await Promise.all([
    store.listUsers(), store.listCourses(), store.listLevels(), store.listEnrolmentsAll(null),
    store.listBookingRequests(), store.listAssignments(null), store.listSubmissions(null, null), store.listAttendance(null, null),
  ]);
  return ok(res, { overview: computeOverview({ users, courses, levels, enrolments, bookings, assignments, submissions, attendance }) });
}));
app.get('/api/admin/users', auth, roles('admin'), wrap(async (req, res) => ok(res, { users: (await store.listUsers()).map(publicUser) })));
app.post('/api/admin/users', auth, roles('admin'), wrap(async (req, res) => {
  const { email, password, full_name, role } = req.body || {};
  if (!isEmail(email)) return bad(res, 400, 'Valid email required');
  { const pw = passwordProblem(password); if (pw) return bad(res, 400, pw); }
  if (!reqStr(req.body, 'full_name', 200)) return bad(res, 400, 'full_name required');
  const wanted = role || 'student';
  if (!['student', 'teacher', 'staff', 'admin'].includes(wanted)) return bad(res, 400, 'role must be student, teacher, staff or admin');
  const username = normaliseUsername(req.body && req.body.username);
  if (username === false) return bad(res, 400, 'username must be 3-30 characters: letters, digits, underscore or dot only');
  if (await store.findUserByEmail(email)) return bad(res, 409, 'Email already registered');
  if (username && await store.findUserByUsername(username)) return bad(res, 409, 'Username already taken');
  const user = await store.createUser({ email, username, full_name: full_name.trim(), role: wanted, password_hash: await bcrypt.hash(password, 10) });
  return ok(res, { user: publicUser(user) }, 201);
}));
app.put('/api/admin/users/:id', auth, roles('admin'), wrap(async (req, res) => {
  const u = await store.getUser(req.params.id);
  if (!u) return bad(res, 404, 'User not found');
  const b = req.body || {};
  const patch = {};
  if (b.full_name !== undefined) { if (!reqStr(b, 'full_name', 200)) return bad(res, 400, 'Invalid full_name'); patch.full_name = b.full_name.trim(); }
  if (b.phone !== undefined) patch.phone = String(b.phone).slice(0, 50);
  if (b.role !== undefined) {
    if (!['student', 'teacher', 'staff', 'admin'].includes(b.role)) return bad(res, 400, 'Invalid role');
    if (u.id === req.user.id && b.role !== 'admin') return bad(res, 400, 'You cannot remove your own admin role');
    patch.role = b.role;
  }
  if (b.password !== undefined) {
    { const pw = passwordProblem(b.password); if (pw) return bad(res, 400, pw); }
    patch.password_hash = await bcrypt.hash(b.password, 10);
  }
  if (b.username !== undefined) {
    const next = normaliseUsername(b.username);
    if (next === false) return bad(res, 400, 'username must be 3-30 characters: letters, digits, underscore or dot only');
    const taken = next ? await store.findUserByUsername(next) : null;
    if (taken && taken.id !== u.id) return bad(res, 409, 'Username already taken');
    patch.username = next;
  }
  if (!Object.keys(patch).length) return bad(res, 400, 'Nothing to update');
  return ok(res, { user: publicUser(await store.updateUser(u.id, patch)) });
}));
app.delete('/api/admin/users/:id', auth, roles('admin'), wrap(async (req, res) => {
  if (req.params.id === req.user.id) return bad(res, 400, 'You cannot delete your own account');
  return (await store.deleteUser(req.params.id) ? ok(res, { deleted: true }) : bad(res, 404, 'User not found'));
}));
app.post('/api/admin/enrolments', auth, roles('admin'), wrap(async (req, res) => {
  if (!reqStr(req.body, 'student_id') || !reqStr(req.body, 'course_id')) return bad(res, 400, 'student_id and course_id required');
  const student = await store.getUser(req.body.student_id);
  if (!student || student.role !== 'student') return bad(res, 404, 'Student not found');
  const course = await store.getCourse(req.body.course_id);
  if (!course) return bad(res, 404, 'Course not found');
  const status = req.body.status || 'active';
  if (!['pending', 'active', 'completed', 'cancelled'].includes(status)) return bad(res, 400, 'Invalid status');
  return ok(res, { enrolment: await store.createEnrolment({ student_id: student.id, course_id: course.id, status }) }, 201);
}));

// --- Staff: student records ---
// A staff account manages students only: their account, username, password
// and course enrolments, plus a read-only view of their attendance and work.
// Teachers, courses, bookings and other staff stay with the admin.
const staffOnly = roles('staff', 'admin');
const ENROLMENT_STATUSES = ['pending', 'active', 'completed', 'cancelled'];
async function staffFindStudent(req, res) {
  const student = await store.getUser(req.params.id);
  if (!student || student.role !== 'student') { bad(res, 404, 'Student not found'); return null; }
  return student;
}
app.get('/api/staff/students', auth, staffOnly, wrap(async (req, res) => {
  const [users, enrolments, courses, submissions] = await Promise.all([
    store.listUsers(), store.listEnrolmentsAll(), store.listCourses(), store.listSubmissions(null, null)
  ]);
  const students = users.filter(u => u.role === 'student').map(u => {
    const mine = submissions.filter(s => s.student_id === u.id);
    return {
      ...publicUser(u),
      enrolments: enrolments.filter(e => e.student_id === u.id).map(e => ({
        id: e.id, course_id: e.course_id, status: e.status,
        course_title: (courses.find(c => c.id === e.course_id) || {}).title_en || null
      })),
      submissions_total: mine.length,
      submissions_ungraded: mine.filter(s => s.grade == null).length
    };
  });
  res.setHeader('Cache-Control', 'private, no-store');
  return ok(res, { students, courses: courses.map(c => ({ id: c.id, title_en: c.title_en, title_ar: c.title_ar })) });
}));
app.get('/api/staff/students/:id', auth, staffOnly, wrap(async (req, res) => {
  const student = await staffFindStudent(req, res);
  if (!student) return;
  const [enrolments, courses, attendance, submissions] = await Promise.all([
    store.listEnrolmentsForUser(student.id), store.listCourses(),
    store.listAttendanceForUser(student.id), store.listSubmissionsForStudent(student.id)
  ]);
  const title = id => (courses.find(c => c.id === id) || {}).title_en || null;
  res.setHeader('Cache-Control', 'private, no-store');
  return ok(res, {
    student: publicUser(student),
    courses: courses.map(c => ({ id: c.id, title_en: c.title_en, title_ar: c.title_ar })),
    enrolments: enrolments.map(e => ({ ...e, course_title: title(e.course_id) })),
    attendance: attendance.map(a => ({ ...a, course_title: title(a.course_id) })),
    submissions: submissions.map(s => ({ ...s, course_title: title(s.course_id) }))
  });
}));
app.post('/api/staff/students', auth, staffOnly, wrap(async (req, res) => {
  const b = req.body || {};
  if (!isEmail(b.email)) return bad(res, 400, 'Valid email required');
  { const pw = passwordProblem(b.password); if (pw) return bad(res, 400, pw); }
  if (!reqStr(b, 'full_name', 200)) return bad(res, 400, 'full_name required');
  const username = normaliseUsername(b.username);
  if (username === false) return bad(res, 400, 'username must be 3-30 characters: letters, digits, underscore or dot only');
  if (await store.findUserByEmail(b.email)) return bad(res, 409, 'Email already registered');
  if (username && await store.findUserByUsername(username)) return bad(res, 409, 'Username already taken');
  // Look the course up before creating anyone: a bad course_id must fail
  // without leaving a student behind.
  let course = null;
  if (reqStr(b, 'course_id')) {
    course = await store.getCourse(b.course_id);
    if (!course) return bad(res, 404, 'Course not found');
  }
  const student = await store.createUser({
    email: b.email, username, full_name: b.full_name.trim(),
    phone: b.phone ? String(b.phone).slice(0, 50) : null,
    role: 'student', password_hash: await bcrypt.hash(b.password, 10)
  });
  let enrolment = null;
  if (course) {
    const status = ENROLMENT_STATUSES.includes(b.status) ? b.status : 'active';
    enrolment = await store.createEnrolment({ student_id: student.id, course_id: course.id, status });
  }
  return ok(res, { student: publicUser(student), enrolment }, 201);
}));
app.put('/api/staff/students/:id', auth, staffOnly, wrap(async (req, res) => {
  const student = await staffFindStudent(req, res);
  if (!student) return;
  const b = req.body || {};
  const patch = {};
  if (b.full_name !== undefined) { if (!reqStr(b, 'full_name', 200)) return bad(res, 400, 'Invalid full_name'); patch.full_name = b.full_name.trim(); }
  if (b.phone !== undefined) patch.phone = b.phone ? String(b.phone).slice(0, 50) : null;
  if (b.email !== undefined) {
    if (!isEmail(b.email)) return bad(res, 400, 'Valid email required');
    const taken = await store.findUserByEmail(b.email);
    if (taken && taken.id !== student.id) return bad(res, 409, 'Email already registered');
    patch.email = String(b.email).toLowerCase();
  }
  if (b.username !== undefined) {
    const next = normaliseUsername(b.username);
    if (next === false) return bad(res, 400, 'username must be 3-30 characters: letters, digits, underscore or dot only');
    const taken = next ? await store.findUserByUsername(next) : null;
    if (taken && taken.id !== student.id) return bad(res, 409, 'Username already taken');
    patch.username = next;
  }
  if (!Object.keys(patch).length) return bad(res, 400, 'Nothing to update');
  return ok(res, { student: publicUser(await store.updateUser(student.id, patch)) });
}));
app.post('/api/staff/students/:id/password', auth, staffOnly, wrap(async (req, res) => {
  const student = await staffFindStudent(req, res);
  if (!student) return;
  const password = req.body && req.body.password;
  { const pw = passwordProblem(password); if (pw) return bad(res, 400, pw); }
  await store.updateUser(student.id, { password_hash: await bcrypt.hash(password, 10) });
  return ok(res, { updated: true });
}));
app.post('/api/staff/students/:id/enrolments', auth, staffOnly, wrap(async (req, res) => {
  const student = await staffFindStudent(req, res);
  if (!student) return;
  if (!reqStr(req.body, 'course_id')) return bad(res, 400, 'course_id required');
  const course = await store.getCourse(req.body.course_id);
  if (!course) return bad(res, 404, 'Course not found');
  const status = req.body.status || 'active';
  if (!ENROLMENT_STATUSES.includes(status)) return bad(res, 400, 'Invalid status');
  const existing = await store.getEnrolment(student.id, course.id);
  if (existing) return ok(res, { enrolment: await store.updateEnrolment(existing.id, status) });
  return ok(res, { enrolment: await store.createEnrolment({ student_id: student.id, course_id: course.id, status }) }, 201);
}));
app.put('/api/staff/students/:id/enrolments/:enrolmentId', auth, staffOnly, wrap(async (req, res) => {
  const student = await staffFindStudent(req, res);
  if (!student) return;
  const status = req.body && req.body.status;
  if (!ENROLMENT_STATUSES.includes(status)) return bad(res, 400, 'Invalid status');
  const mine = await store.listEnrolmentsForUser(student.id);
  if (!mine.some(e => e.id === req.params.enrolmentId)) return bad(res, 404, 'Enrolment not found');
  return ok(res, { enrolment: await store.updateEnrolment(req.params.enrolmentId, status) });
}));
app.delete('/api/staff/students/:id/enrolments/:enrolmentId', auth, staffOnly, wrap(async (req, res) => {
  const student = await staffFindStudent(req, res);
  if (!student) return;
  const mine = await store.listEnrolmentsForUser(student.id);
  if (!mine.some(e => e.id === req.params.enrolmentId)) return bad(res, 404, 'Enrolment not found');
  return ok(res, { deleted: await store.deleteEnrolment(req.params.enrolmentId) });
}));
app.post('/api/staff/students/:id/attendance', auth, staffOnly, wrap(async (req, res) => {
  const student = await staffFindStudent(req, res);
  if (!student) return;
  if (!reqStr(req.body, 'course_id')) return bad(res, 400, 'course_id required');
  const status = req.body.status || 'present';
  if (!['present', 'absent', 'late', 'excused'].includes(status)) return bad(res, 400, 'Invalid status');
  const course = await store.getCourse(req.body.course_id);
  if (!course) return bad(res, 404, 'Course not found');
  // Same rule as teachers: only a current class member can be marked.
  const enrolment = await store.getEnrolment(student.id, course.id);
  if (!enrolment || enrolment.status !== 'active') return bad(res, 403, 'Student is not actively enrolled in this course');
  const attendedOn = req.body.attended_on || todayInAcademyTz();
  if (!isDate(attendedOn)) return bad(res, 400, 'attended_on must be YYYY-MM-DD');
  return ok(res, { attendance: await store.createAttendance({ course_id: course.id, student_id: student.id, lesson_id: req.body.lesson_id || null, status, attended_on: attendedOn }) }, 201);
}));
app.delete('/api/staff/students/:id', auth, staffOnly, wrap(async (req, res) => {
  const student = await staffFindStudent(req, res);
  if (!student) return;
  return ok(res, { deleted: await store.deleteUser(student.id) });
}));

app.use((req, res) => bad(res, 404, 'Not found'));
app.use((err, req, res, next) => {
  // Log only unhandled server errors. Expected application errors (409/400)
  // are already mapped to their responses above.
  if (res.statusCode === 500) console.error('ERR', err.message);
  if (err.message === 'CORS origin not allowed') return bad(res, 403, 'Origin not allowed');
  if (err.type === 'entity.parse.failed' || (err instanceof SyntaxError && 'body' in err)) return bad(res, 400, 'Invalid JSON body');
  if (err.type === 'entity.too.large') return bad(res, 413, 'Request body is too large (homework files must be 2 MB or smaller)');
  if (err.code === '23505') return bad(res, 409, 'Already exists');
  if (err.code === '23503') return bad(res, 400, 'Related record not found');
  if (err.code === '22P02') return bad(res, 400, 'Invalid id');
  return bad(res, 500, 'Server error');
});

async function main() {
  await seedDemo(store, bcrypt);
  app.listen(PORT, () => console.log(`BBC Academy API listening on http://localhost:${PORT} (store=${store.kind})`));
}
if (require.main === module) main();
module.exports = { app, store, levelFor };
