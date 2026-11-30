'use strict';

const crypto = require('node:crypto');
const { promisify } = require('node:util');
const express = require('express');
const helmet = require('helmet');
const { rateLimit } = require('express-rate-limit');
const { Pool } = require('pg');

const scrypt = promisify(crypto.scrypt);
const app = express();
const port = Number(process.env.PORT || 3000);
const frontendOrigin = (process.env.FRONTEND_ORIGIN || 'https://farrahhussien02.github.io').replace(/\/$/, '');
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 10 });

app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));
app.use(express.json({ limit: '20kb' }));
app.use((req, res, next) => {
  const origin = req.get('origin');
  if (origin && origin !== frontendOrigin) return res.status(403).json({ error: 'Origin not allowed' });
  if (origin) {
    res.set('Access-Control-Allow-Origin', origin);
    res.set('Vary', 'Origin');
    res.set('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    res.set('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  }
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

const authLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 10, standardHeaders: 'draft-7', legacyHeaders: false });
const writeLimiter = rateLimit({ windowMs: 60 * 1000, limit: 60, standardHeaders: 'draft-7', legacyHeaders: false });

const schema = `
CREATE TABLE IF NOT EXISTS users (
  id BIGSERIAL PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  recovery_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS sessions_user_id_idx ON sessions(user_id);
CREATE TABLE IF NOT EXISTS user_preferences (
  user_id BIGINT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  categories TEXT[] NOT NULL DEFAULT '{}',
  employment_types TEXT[] NOT NULL DEFAULT '{}',
  experience_level TEXT NOT NULL DEFAULT 'any'
    CHECK (experience_level IN ('any','entry','mid','senior')),
  work_arrangement TEXT NOT NULL DEFAULT 'fully_remote'
    CHECK (work_arrangement = 'fully_remote'),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS saved_jobs (
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  job_id TEXT NOT NULL,
  job_snapshot JSONB NOT NULL,
  saved_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, job_id)
);
CREATE TABLE IF NOT EXISTS applied_jobs (
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  job_id TEXT NOT NULL,
  job_snapshot JSONB NOT NULL,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, job_id)
);
CREATE INDEX IF NOT EXISTS saved_jobs_user_saved_idx ON saved_jobs(user_id, saved_at DESC);
CREATE INDEX IF NOT EXISTS applied_jobs_user_applied_idx ON applied_jobs(user_id, applied_at DESC);
`;

const randomToken = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url');
const digest = value => crypto.createHash('sha256').update(value).digest('hex');
const usernameOk = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{3,24}$/.test(value);
const passwordOk = value => typeof value === 'string' && value.length >= 10 && value.length <= 128;
const allowedTypes = new Set(['full_time', 'part_time', 'freelance', 'contract', 'internship', 'temporary', 'other']);
const safeUser = row => ({ id: row.id, username: row.username });

async function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const key = await scrypt(password, salt, 64);
  return salt + ':' + key.toString('hex');
}
async function verifyPassword(password, stored) {
  const [salt, keyHex] = String(stored).split(':');
  if (!salt || !keyHex) return false;
  const actual = await scrypt(password, salt, 64);
  const expected = Buffer.from(keyHex, 'hex');
  return expected.length === actual.length && crypto.timingSafeEqual(actual, expected);
}
async function authenticate(req, res, next) {
  try {
    const match = /^Bearer\s+([A-Za-z0-9_-]{30,})$/.exec(req.get('authorization') || '');
    if (!match) return res.status(401).json({ error: 'Please sign in to continue.' });
    const result = await pool.query(
      'SELECT u.id, u.username, s.token_hash FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=$1 AND s.expires_at>NOW()',
      [digest(match[1])]
    );
    if (!result.rowCount) return res.status(401).json({ error: 'Your session has expired. Please sign in again.' });
    req.user = safeUser(result.rows[0]);
    req.sessionHash = result.rows[0].token_hash;
    next();
  } catch (error) { next(error); }
}
function validateJob(job) {
  if (!job || typeof job !== 'object' || Array.isArray(job)) return false;
  const fields = ['id', 'title', 'url', 'company_name'];
  if (fields.some(key => typeof job[key] !== 'string' || !job[key].trim() || job[key].length > 2000)) return false;
  try { return new URL(job.url).protocol === 'https:'; } catch { return false; }
}
function cleanPreferences(body) {
  const categories = Array.isArray(body.categories) ? [...new Set(body.categories.filter(x => typeof x === 'string').map(x => x.trim()).filter(x => x && x.length <= 80))].slice(0, 30) : [];
  const employmentTypes = Array.isArray(body.employment_types) ? [...new Set(body.employment_types.filter(x => allowedTypes.has(x)))].slice(0, 7) : [];
  const experience = ['any','entry','mid','senior'].includes(body.experience_level) ? body.experience_level : 'any';
  return { categories, employmentTypes, experience };
}

app.get('/health', (_req, res) => res.json({ ok: true, service: 'remote-scout-eg-api' }));
app.post('/api/auth/register', authLimiter, async (req, res, next) => {
  try {
    const { username, password } = req.body || {};
    if (!usernameOk(username)) return res.status(400).json({ error: 'Username must be 3–24 characters: letters, numbers, underscores, or hyphens.' });
    if (!passwordOk(password)) return res.status(400).json({ error: 'Password must be 10–128 characters.' });
    const recoveryCode = randomToken(18);
    const [passwordHash, recoveryHash] = await Promise.all([hashPassword(password), hashPassword(recoveryCode)]);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const inserted = await client.query(
        'INSERT INTO users(username,password_hash,recovery_hash) VALUES($1,$2,$3) RETURNING id,username',
        [username, passwordHash, recoveryHash]
      );
      const user = inserted.rows[0];
      await client.query('INSERT INTO user_preferences(user_id) VALUES($1)', [user.id]);
      const token = randomToken();
      await client.query('INSERT INTO sessions(token_hash,user_id,expires_at) VALUES($1,$2,NOW()+INTERVAL \'30 days\')', [digest(token), user.id]);
      await client.query('COMMIT');
      return res.status(201).json({ user: safeUser(user), token, recovery_code: recoveryCode, recovery_notice: 'Save this recovery code somewhere safe. It is shown only once and cannot be emailed to you.' });
    } catch (error) { await client.query('ROLLBACK'); if (error.code === '23505') return res.status(409).json({ error: 'That username is already taken.' }); throw error; }
    finally { client.release(); }
  } catch (error) { next(error); }
});
app.post('/api/auth/login', authLimiter, async (req, res, next) => {
  try {
    const { username, password } = req.body || {};
    if (typeof username !== 'string' || typeof password !== 'string') return res.status(400).json({ error: 'Enter your username and password.' });
    const result = await pool.query('SELECT id,username,password_hash FROM users WHERE username=$1', [username]);
    const user = result.rows[0];
    if (!user || !(await verifyPassword(password, user.password_hash))) return res.status(401).json({ error: 'Incorrect username or password.' });
    const token = randomToken();
    await pool.query('INSERT INTO sessions(token_hash,user_id,expires_at) VALUES($1,$2,NOW()+INTERVAL \'30 days\')', [digest(token), user.id]);
    res.json({ user: safeUser(user), token });
  } catch (error) { next(error); }
});
app.post('/api/auth/recover', authLimiter, async (req, res, next) => {
  try {
    const { username, recovery_code, new_password } = req.body || {};
    if (typeof username !== 'string' || typeof recovery_code !== 'string' || !passwordOk(new_password)) return res.status(400).json({ error: 'Enter your username, recovery code, and a new password of at least 10 characters.' });
    const result = await pool.query('SELECT id,recovery_hash FROM users WHERE username=$1', [username]);
    const user = result.rows[0];
    if (!user || !(await verifyPassword(recovery_code, user.recovery_hash))) return res.status(400).json({ error: 'The username or recovery code is incorrect.' });
    const nextCode = randomToken(18);
    const [passwordHash, recoveryHash] = await Promise.all([hashPassword(new_password), hashPassword(nextCode)]);
    await pool.query('UPDATE users SET password_hash=$1,recovery_hash=$2 WHERE id=$3', [passwordHash, recoveryHash, user.id]);
    await pool.query('DELETE FROM sessions WHERE user_id=$1', [user.id]);
    res.json({ recovery_code: nextCode, message: 'Password updated. Save your new recovery code; the previous one no longer works.' });
  } catch (error) { next(error); }
});
app.post('/api/auth/logout', authenticate, async (req, res, next) => {
  try { await pool.query('DELETE FROM sessions WHERE token_hash=$1', [req.sessionHash]); res.json({ ok: true }); }
  catch (error) { next(error); }
});
app.get('/api/me', authenticate, (req, res) => res.json({ user: req.user }));
app.get('/api/preferences', authenticate, async (req, res, next) => {
  try {
    const result = await pool.query('SELECT categories,employment_types,experience_level,work_arrangement FROM user_preferences WHERE user_id=$1', [req.user.id]);
    res.json({ preferences: result.rows[0] });
  } catch (error) { next(error); }
});
app.put('/api/preferences', authenticate, writeLimiter, async (req, res, next) => {
  try {
    const p = cleanPreferences(req.body || {});
    const result = await pool.query(
      `INSERT INTO user_preferences(user_id,categories,employment_types,experience_level,work_arrangement,updated_at)
       VALUES($1,$2,$3,$4,'fully_remote',NOW())
       ON CONFLICT(user_id) DO UPDATE SET categories=EXCLUDED.categories,employment_types=EXCLUDED.employment_types,
       experience_level=EXCLUDED.experience_level,work_arrangement='fully_remote',updated_at=NOW()
       RETURNING categories,employment_types,experience_level,work_arrangement`,
      [req.user.id, p.categories, p.employmentTypes, p.experience]
    );
    res.json({ preferences: result.rows[0] });
  } catch (error) { next(error); }
});
app.get('/api/tracker', authenticate, async (req, res, next) => {
  try {
    const [saved, applied] = await Promise.all([
      pool.query('SELECT job_snapshot,saved_at FROM saved_jobs WHERE user_id=$1 ORDER BY saved_at DESC', [req.user.id]),
      pool.query('SELECT job_snapshot,applied_at FROM applied_jobs WHERE user_id=$1 ORDER BY applied_at DESC', [req.user.id])
    ]);
    res.json({ saved: saved.rows, applied: applied.rows, privacy: 'Only your account can access these records.' });
  } catch (error) { next(error); }
});
app.post('/api/tracker/saved', authenticate, writeLimiter, async (req, res, next) => {
  try {
    const job = req.body && req.body.job;
    if (!validateJob(job)) return res.status(400).json({ error: 'A valid job with an HTTPS application link is required.' });
    await pool.query(
      'INSERT INTO saved_jobs(user_id,job_id,job_snapshot) VALUES($1,$2,$3) ON CONFLICT(user_id,job_id) DO UPDATE SET job_snapshot=EXCLUDED.job_snapshot',
      [req.user.id, job.id, job]
    );
    res.status(201).json({ ok: true });
  } catch (error) { next(error); }
});
app.delete('/api/tracker/saved/:jobId', authenticate, writeLimiter, async (req, res, next) => {
  try { await pool.query('DELETE FROM saved_jobs WHERE user_id=$1 AND job_id=$2', [req.user.id, req.params.jobId]); res.json({ ok: true }); }
  catch (error) { next(error); }
});
app.post('/api/tracker/applied', authenticate, writeLimiter, async (req, res, next) => {
  try {
    const job = req.body && req.body.job;
    if (!validateJob(job)) return res.status(400).json({ error: 'A valid job with an HTTPS application link is required.' });
    await pool.query(
      'INSERT INTO applied_jobs(user_id,job_id,job_snapshot) VALUES($1,$2,$3) ON CONFLICT(user_id,job_id) DO UPDATE SET job_snapshot=EXCLUDED.job_snapshot',
      [req.user.id, job.id, job]
    );
    res.status(201).json({ ok: true, note: 'This is your manual tracker; the employer does not send us application updates.' });
  } catch (error) { next(error); }
});
app.delete('/api/tracker/applied/:jobId', authenticate, writeLimiter, async (req, res, next) => {
  try { await pool.query('DELETE FROM applied_jobs WHERE user_id=$1 AND job_id=$2', [req.user.id, req.params.jobId]); res.json({ ok: true }); }
  catch (error) { next(error); }
});

app.use((error, _req, res, _next) => {
  console.error('API error:', error.message);
  res.status(500).json({ error: 'Something went wrong. Please try again.' });
});
async function start() {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required.');
  await pool.query(schema);
  app.listen(port, () => console.log('Remote Scout EG API listening on port ' + port));
}
start().catch(error => { console.error(error); process.exit(1); });
