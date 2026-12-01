'use strict';

import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { bodyLimit } from 'hono/body-limit';
import { Pool } from 'pg';

const app = new Hono();
const pools = new Map();
// Best-effort per-isolate throttling. Cloudflare isolates do not share memory;
// enforce a platform-level limit as a separate deployment step for full coverage.
const rateBuckets = new Map();
const encoder = new TextEncoder();
const USER_RE = /^[a-zA-Z0-9_-]{3,24}$/;
const PBKDF2_ITERATIONS = 100000;
const ALLOWED_TYPES = new Set(['full_time','part_time','freelance','contract','internship','temporary','other']);

function db(env) {
  if (!env.HYPERDRIVE?.connectionString) throw new Error('HYPERDRIVE binding is not configured');
  const key = env.HYPERDRIVE.connectionString;
  if (!pools.has(key)) pools.set(key, new Pool({ connectionString: key, max: 3, idleTimeoutMillis: 5000, connectionTimeoutMillis: 10000 }));
  return pools.get(key);
}
function randomToken(bytes = 32) {
  const data = crypto.getRandomValues(new Uint8Array(bytes));
  return btoa(String.fromCharCode(...data)).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
}
function hex(bytes) { return [...new Uint8Array(bytes)].map(x => x.toString(16).padStart(2,'0')).join(''); }
function fromHex(s) { return new Uint8Array((s.match(/.{2}/g) || []).map(x => parseInt(x,16))); }
async function hashSecret(value) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey('raw', encoder.encode(value), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name:'PBKDF2', salt, iterations:PBKDF2_ITERATIONS, hash:'SHA-256' }, key, 256);
  return 'pbkdf2
const digest = async value => hex(await crypto.subtle.digest('SHA-256', encoder.encode(value)));
const safeUser = row => ({ id: row.id, username: row.username });

app.use('*', async (c, next) => {
  const origin = c.req.header('Origin');
  const allowed = (c.env.FRONTEND_ORIGIN || 'https://farrahhussien02.github.io').replace(/\/$/, '');
  if (origin && origin !== allowed) return c.json({ error:'Origin not allowed' },403);
  await next();
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('X-Frame-Options', 'DENY');
  c.header('Referrer-Policy', 'no-referrer');
  c.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  if (c.req.path.startsWith('/api/')) c.header('Cache-Control', 'no-store');
});

// Reject oversized API payloads before parsing or storing user-supplied job snapshots.
app.use('/api/*', bodyLimit({ maxSize: 20 * 1024 }));

function throttle(limit, windowMs) {
  return async (c, next) => {
    // Browser CORS preflight requests must not consume the user's API quota.
    if (c.req.method === 'OPTIONS') return next();
    const ip = c.req.header('CF-Connecting-IP') || 'unknown';
    // Share a bucket across variable job IDs so callers cannot evade the tracker limit by changing paths.
    const routeGroup = c.req.path.startsWith('/api/auth/') ? '/api/auth/*' : c.req.path.startsWith('/api/tracker/') ? '/api/tracker/*' : c.req.path;
    const key = ip + ':' + routeGroup;
    const now = Date.now();
    let bucket = rateBuckets.get(key);
    if (!bucket || now - bucket.startedAt >= windowMs) bucket = { startedAt: now, count: 0 };
    bucket.count += 1;
    rateBuckets.set(key, bucket);
    if (rateBuckets.size > 5000) {
      for (const [k, v] of rateBuckets) if (now - v.startedAt >= windowMs) rateBuckets.delete(k);
      if (rateBuckets.size > 5000) rateBuckets.clear();
    }
    if (bucket.count > limit) return c.json({ error: 'Too many attempts. Please wait and try again.' }, 429);
    await next();
  };
}

app.use('/api/auth/*', throttle(10, 15 * 60 * 1000));
app.use('/api/tracker/*', throttle(60, 60 * 1000));
app.use('/api/preferences', throttle(60, 60 * 1000));

app.use('/api/*', cors({
  origin: origin => origin,
  allowHeaders: ['Content-Type','Authorization'],
  allowMethods: ['GET','POST','PUT','DELETE','OPTIONS'],
  maxAge: 86400,
}));

app.get('/health', c => c.json({ ok:true, service:'remote-scout-eg-api' }));

// Safe connectivity check: confirms a query can run through Hyperdrive without
// exposing connection details, database metadata, or user records.
app.get('/health/database', async c => {
  try {
    await db(c.env).query('SELECT 1');
    return c.json({ ok:true, service:'remote-scout-eg-api', database:'connected' });
  } catch {
    return c.json({ ok:false, service:'remote-scout-eg-api', database:'unavailable' },503);
  }
});

app.post('/api/auth/register', async c => {
  const body = await c.req.json().catch(() => ({}));
  const { username, password } = body;
  if (typeof username !== 'string' || !USER_RE.test(username)) return c.json({error:'Username must be 3–24 characters: letters, numbers, underscores, or hyphens.'},400);
  if (typeof password !== 'string' || password.length < 10 || password.length > 128) return c.json({error:'Password must be 10–128 characters.'},400);
  const recoveryCode = randomToken(18);
  const [passwordHash,recoveryHash] = await Promise.all([hashSecret(password),hashSecret(recoveryCode)]);
  const client = await db(c.env).connect();
  try {
    await client.query('BEGIN');
    const inserted = await client.query('INSERT INTO users(username,password_hash,recovery_hash) VALUES($1,$2,$3) RETURNING id,username',[username,passwordHash,recoveryHash]);
    const user = inserted.rows[0];
    await client.query('INSERT INTO user_preferences(user_id) VALUES($1)',[user.id]);
    const token = randomToken();
    await client.query("INSERT INTO sessions(token_hash,user_id,expires_at) VALUES($1,$2,NOW()+INTERVAL '30 days')",[await digest(token),user.id]);
    await client.query('COMMIT');
    return c.json({user:safeUser(user),token,recovery_code:recoveryCode,recovery_notice:'Save this recovery code somewhere safe. It is shown only once and cannot be emailed to you.'},201);
  } catch (e) {
    await client.query('ROLLBACK');
    if (e.code === '23505') return c.json({error:'That username is already taken.'},409);
    throw e;
  } finally { client.release(); }
});

async function auth(c, next) {
  const match = /^Bearer\s+([A-Za-z0-9_-]{30,})$/.exec(c.req.header('Authorization') || '');
  if (!match) return c.json({error:'Please sign in to continue.'},401);
  const result = await db(c.env).query('SELECT u.id,u.username,s.token_hash FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=$1 AND s.expires_at>NOW()',[await digest(match[1])]);
  if (!result.rowCount) return c.json({error:'Your session has expired. Please sign in again.'},401);
  c.set('user',safeUser(result.rows[0])); c.set('sessionHash',result.rows[0].token_hash);
  await next();
}
app.post('/api/auth/login', async c => {
  const {username,password} = await c.req.json().catch(()=>({}));
  if (typeof username !== 'string' || !USER_RE.test(username) || typeof password !== 'string' || password.length < 10 || password.length > 128) return c.json({error:'Enter a valid username and a password of 10–128 characters.'},400);
  const result = await db(c.env).query('SELECT id,username,password_hash FROM users WHERE username=$1',[username]);
  const user = result.rows[0];
  if (!user || !(await verifySecret(password,user.password_hash))) return c.json({error:'Incorrect username or password.'},401);
  const token = randomToken();
  await db(c.env).query("INSERT INTO sessions(token_hash,user_id,expires_at) VALUES($1,$2,NOW()+INTERVAL '30 days')",[await digest(token),user.id]);
  return c.json({user:safeUser(user),token});
});
app.post('/api/auth/recover', async c => {
  const {username,recovery_code,new_password} = await c.req.json().catch(()=>({}));
  if (typeof username !== 'string' || !USER_RE.test(username) || typeof recovery_code !== 'string' || recovery_code.length < 16 || recovery_code.length > 64 || typeof new_password !== 'string' || new_password.length < 10 || new_password.length > 128) return c.json({error:'Enter a valid username, recovery code, and a new password of 10–128 characters.'},400);

  // Lock the account row so simultaneous recovery attempts cannot both consume
  // the same recovery code. Password/code rotation and session revocation commit
  // together, or none of them do.
  const client = await db(c.env).connect();
  try {
    await client.query('BEGIN');
    const result = await client.query('SELECT id,recovery_hash FROM users WHERE username=$1 FOR UPDATE',[username]);
    const user = result.rows[0];
    if (!user || !(await verifySecret(recovery_code,user.recovery_hash))) {
      await client.query('ROLLBACK');
      return c.json({error:'The username or recovery code is incorrect.'},400);
    }
    const nextCode = randomToken(18);
    const [passwordHash,recoveryHash] = await Promise.all([hashSecret(new_password),hashSecret(nextCode)]);
    await client.query('UPDATE users SET password_hash=$1,recovery_hash=$2 WHERE id=$3',[passwordHash,recoveryHash,user.id]);
    await client.query('DELETE FROM sessions WHERE user_id=$1',[user.id]);
    await client.query('COMMIT');
    return c.json({recovery_code:nextCode,message:'Password updated. Save your new recovery code; the previous one no longer works.'});
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
});
app.post('/api/auth/logout', auth, async c => {
  await db(c.env).query('DELETE FROM sessions WHERE token_hash=$1',[c.get('sessionHash')]);
  return c.json({ok:true});
});
app.get('/api/me', auth, c => c.json({user:c.get('user')}));
app.get('/api/preferences', auth, async c => {
  const result = await db(c.env).query('SELECT categories,employment_types,experience_level,work_arrangement FROM user_preferences WHERE user_id=$1',[c.get('user').id]);
  return c.json({preferences:result.rows[0]});
});
app.put('/api/preferences', auth, async c => {
  const body = await c.req.json().catch(()=>({}));
  const categories = Array.isArray(body.categories) ? [...new Set(body.categories.filter(x=>typeof x==='string').map(x=>x.trim()).filter(x=>x&&x.length<=80))].slice(0,30) : [];
  const employmentTypes = Array.isArray(body.employment_types) ? [...new Set(body.employment_types.filter(x=>ALLOWED_TYPES.has(x)))].slice(0,7) : [];
  const experience = ['any','entry','mid','senior'].includes(body.experience_level) ? body.experience_level : 'any';
  const result = await db(c.env).query(`INSERT INTO user_preferences(user_id,categories,employment_types,experience_level,work_arrangement,updated_at)
    VALUES($1,$2,$3,$4,'fully_remote',NOW()) ON CONFLICT(user_id) DO UPDATE SET categories=EXCLUDED.categories,employment_types=EXCLUDED.employment_types,experience_level=EXCLUDED.experience_level,work_arrangement='fully_remote',updated_at=NOW()
    RETURNING categories,employment_types,experience_level,work_arrangement`,[c.get('user').id,categories,employmentTypes,experience]);
  return c.json({preferences:result.rows[0]});
});
app.get('/api/tracker', auth, async c => {
  const id = c.get('user').id;
  const [saved,applied] = await Promise.all([
    db(c.env).query('SELECT job_snapshot,saved_at FROM saved_jobs WHERE user_id=$1 ORDER BY saved_at DESC',[id]),
    db(c.env).query('SELECT job_snapshot,applied_at FROM applied_jobs WHERE user_id=$1 ORDER BY applied_at DESC',[id])
  ]);
  return c.json({saved:saved.rows,applied:applied.rows,privacy:'Only your account can access these records.'});
});
function validJob(job) {
  if (!job || typeof job !== 'object' || Array.isArray(job)) return false;
  if (['id','title','url','company_name'].some(k=>typeof job[k]!=='string'||!job[k].trim()||job[k].length>2000)) return false;
  try { return new URL(job.url).protocol === 'https:'; } catch { return false; }
}
app.post('/api/tracker/saved', auth, async c => {
  const {job} = await c.req.json().catch(()=>({}));
  if (!validJob(job)) return c.json({error:'A valid job with an HTTPS application link is required.'},400);
  await db(c.env).query('INSERT INTO saved_jobs(user_id,job_id,job_snapshot) VALUES($1,$2,$3) ON CONFLICT(user_id,job_id) DO UPDATE SET job_snapshot=EXCLUDED.job_snapshot',[c.get('user').id,job.id,job]);
  return c.json({ok:true},201);
});
app.delete('/api/tracker/saved/:jobId', auth, async c => {
  await db(c.env).query('DELETE FROM saved_jobs WHERE user_id=$1 AND job_id=$2',[c.get('user').id,c.req.param('jobId')]);
  return c.json({ok:true});
});
app.post('/api/tracker/applied', auth, async c => {
  const {job} = await c.req.json().catch(()=>({}));
  if (!validJob(job)) return c.json({error:'A valid job with an HTTPS application link is required.'},400);
  await db(c.env).query('INSERT INTO applied_jobs(user_id,job_id,job_snapshot) VALUES($1,$2,$3) ON CONFLICT(user_id,job_id) DO UPDATE SET job_snapshot=EXCLUDED.job_snapshot',[c.get('user').id,job.id,job]);
  return c.json({ok:true,note:'This is your manual tracker; the employer does not send us application updates.'},201);
});
app.delete('/api/tracker/applied/:jobId', auth, async c => {
  await db(c.env).query('DELETE FROM applied_jobs WHERE user_id=$1 AND job_id=$2',[c.get('user').id,c.req.param('jobId')]);
  return c.json({ok:true});
});

app.onError((err,c) => {
  console.error('Remote Scout API error:',err.message);
  return c.json({error:'Something went wrong. Please try again.'},500);
});
export default { fetch: app.fetch };
 + PBKDF2_ITERATIONS + '
const digest = async value => hex(await crypto.subtle.digest('SHA-256', encoder.encode(value)));
const safeUser = row => ({ id: row.id, username: row.username });

app.use('*', async (c, next) => {
  const origin = c.req.header('Origin');
  const allowed = (c.env.FRONTEND_ORIGIN || 'https://farrahhussien02.github.io').replace(/\/$/, '');
  if (origin && origin !== allowed) return c.json({ error:'Origin not allowed' },403);
  await next();
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('X-Frame-Options', 'DENY');
  c.header('Referrer-Policy', 'no-referrer');
  c.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  if (c.req.path.startsWith('/api/')) c.header('Cache-Control', 'no-store');
});

// Reject oversized API payloads before parsing or storing user-supplied job snapshots.
app.use('/api/*', bodyLimit({ maxSize: 20 * 1024 }));

function throttle(limit, windowMs) {
  return async (c, next) => {
    // Browser CORS preflight requests must not consume the user's API quota.
    if (c.req.method === 'OPTIONS') return next();
    const ip = c.req.header('CF-Connecting-IP') || 'unknown';
    // Share a bucket across variable job IDs so callers cannot evade the tracker limit by changing paths.
    const routeGroup = c.req.path.startsWith('/api/auth/') ? '/api/auth/*' : c.req.path.startsWith('/api/tracker/') ? '/api/tracker/*' : c.req.path;
    const key = ip + ':' + routeGroup;
    const now = Date.now();
    let bucket = rateBuckets.get(key);
    if (!bucket || now - bucket.startedAt >= windowMs) bucket = { startedAt: now, count: 0 };
    bucket.count += 1;
    rateBuckets.set(key, bucket);
    if (rateBuckets.size > 5000) {
      for (const [k, v] of rateBuckets) if (now - v.startedAt >= windowMs) rateBuckets.delete(k);
      if (rateBuckets.size > 5000) rateBuckets.clear();
    }
    if (bucket.count > limit) return c.json({ error: 'Too many attempts. Please wait and try again.' }, 429);
    await next();
  };
}

app.use('/api/auth/*', throttle(10, 15 * 60 * 1000));
app.use('/api/tracker/*', throttle(60, 60 * 1000));
app.use('/api/preferences', throttle(60, 60 * 1000));

app.use('/api/*', cors({
  origin: origin => origin,
  allowHeaders: ['Content-Type','Authorization'],
  allowMethods: ['GET','POST','PUT','DELETE','OPTIONS'],
  maxAge: 86400,
}));

app.get('/health', c => c.json({ ok:true, service:'remote-scout-eg-api' }));

// Safe connectivity check: confirms a query can run through Hyperdrive without
// exposing connection details, database metadata, or user records.
app.get('/health/database', async c => {
  try {
    await db(c.env).query('SELECT 1');
    return c.json({ ok:true, service:'remote-scout-eg-api', database:'connected' });
  } catch {
    return c.json({ ok:false, service:'remote-scout-eg-api', database:'unavailable' },503);
  }
});

app.post('/api/auth/register', async c => {
  const body = await c.req.json().catch(() => ({}));
  const { username, password } = body;
  if (typeof username !== 'string' || !USER_RE.test(username)) return c.json({error:'Username must be 3–24 characters: letters, numbers, underscores, or hyphens.'},400);
  if (typeof password !== 'string' || password.length < 10 || password.length > 128) return c.json({error:'Password must be 10–128 characters.'},400);
  const recoveryCode = randomToken(18);
  const [passwordHash,recoveryHash] = await Promise.all([hashSecret(password),hashSecret(recoveryCode)]);
  const client = await db(c.env).connect();
  try {
    await client.query('BEGIN');
    const inserted = await client.query('INSERT INTO users(username,password_hash,recovery_hash) VALUES($1,$2,$3) RETURNING id,username',[username,passwordHash,recoveryHash]);
    const user = inserted.rows[0];
    await client.query('INSERT INTO user_preferences(user_id) VALUES($1)',[user.id]);
    const token = randomToken();
    await client.query("INSERT INTO sessions(token_hash,user_id,expires_at) VALUES($1,$2,NOW()+INTERVAL '30 days')",[await digest(token),user.id]);
    await client.query('COMMIT');
    return c.json({user:safeUser(user),token,recovery_code:recoveryCode,recovery_notice:'Save this recovery code somewhere safe. It is shown only once and cannot be emailed to you.'},201);
  } catch (e) {
    await client.query('ROLLBACK');
    if (e.code === '23505') return c.json({error:'That username is already taken.'},409);
    throw e;
  } finally { client.release(); }
});

async function auth(c, next) {
  const match = /^Bearer\s+([A-Za-z0-9_-]{30,})$/.exec(c.req.header('Authorization') || '');
  if (!match) return c.json({error:'Please sign in to continue.'},401);
  const result = await db(c.env).query('SELECT u.id,u.username,s.token_hash FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=$1 AND s.expires_at>NOW()',[await digest(match[1])]);
  if (!result.rowCount) return c.json({error:'Your session has expired. Please sign in again.'},401);
  c.set('user',safeUser(result.rows[0])); c.set('sessionHash',result.rows[0].token_hash);
  await next();
}
app.post('/api/auth/login', async c => {
  const {username,password} = await c.req.json().catch(()=>({}));
  if (typeof username !== 'string' || !USER_RE.test(username) || typeof password !== 'string' || password.length < 10 || password.length > 128) return c.json({error:'Enter a valid username and a password of 10–128 characters.'},400);
  const result = await db(c.env).query('SELECT id,username,password_hash FROM users WHERE username=$1',[username]);
  const user = result.rows[0];
  if (!user || !(await verifySecret(password,user.password_hash))) return c.json({error:'Incorrect username or password.'},401);
  const token = randomToken();
  await db(c.env).query("INSERT INTO sessions(token_hash,user_id,expires_at) VALUES($1,$2,NOW()+INTERVAL '30 days')",[await digest(token),user.id]);
  return c.json({user:safeUser(user),token});
});
app.post('/api/auth/recover', async c => {
  const {username,recovery_code,new_password} = await c.req.json().catch(()=>({}));
  if (typeof username !== 'string' || !USER_RE.test(username) || typeof recovery_code !== 'string' || recovery_code.length < 16 || recovery_code.length > 64 || typeof new_password !== 'string' || new_password.length < 10 || new_password.length > 128) return c.json({error:'Enter a valid username, recovery code, and a new password of 10–128 characters.'},400);

  // Lock the account row so simultaneous recovery attempts cannot both consume
  // the same recovery code. Password/code rotation and session revocation commit
  // together, or none of them do.
  const client = await db(c.env).connect();
  try {
    await client.query('BEGIN');
    const result = await client.query('SELECT id,recovery_hash FROM users WHERE username=$1 FOR UPDATE',[username]);
    const user = result.rows[0];
    if (!user || !(await verifySecret(recovery_code,user.recovery_hash))) {
      await client.query('ROLLBACK');
      return c.json({error:'The username or recovery code is incorrect.'},400);
    }
    const nextCode = randomToken(18);
    const [passwordHash,recoveryHash] = await Promise.all([hashSecret(new_password),hashSecret(nextCode)]);
    await client.query('UPDATE users SET password_hash=$1,recovery_hash=$2 WHERE id=$3',[passwordHash,recoveryHash,user.id]);
    await client.query('DELETE FROM sessions WHERE user_id=$1',[user.id]);
    await client.query('COMMIT');
    return c.json({recovery_code:nextCode,message:'Password updated. Save your new recovery code; the previous one no longer works.'});
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
});
app.post('/api/auth/logout', auth, async c => {
  await db(c.env).query('DELETE FROM sessions WHERE token_hash=$1',[c.get('sessionHash')]);
  return c.json({ok:true});
});
app.get('/api/me', auth, c => c.json({user:c.get('user')}));
app.get('/api/preferences', auth, async c => {
  const result = await db(c.env).query('SELECT categories,employment_types,experience_level,work_arrangement FROM user_preferences WHERE user_id=$1',[c.get('user').id]);
  return c.json({preferences:result.rows[0]});
});
app.put('/api/preferences', auth, async c => {
  const body = await c.req.json().catch(()=>({}));
  const categories = Array.isArray(body.categories) ? [...new Set(body.categories.filter(x=>typeof x==='string').map(x=>x.trim()).filter(x=>x&&x.length<=80))].slice(0,30) : [];
  const employmentTypes = Array.isArray(body.employment_types) ? [...new Set(body.employment_types.filter(x=>ALLOWED_TYPES.has(x)))].slice(0,7) : [];
  const experience = ['any','entry','mid','senior'].includes(body.experience_level) ? body.experience_level : 'any';
  const result = await db(c.env).query(`INSERT INTO user_preferences(user_id,categories,employment_types,experience_level,work_arrangement,updated_at)
    VALUES($1,$2,$3,$4,'fully_remote',NOW()) ON CONFLICT(user_id) DO UPDATE SET categories=EXCLUDED.categories,employment_types=EXCLUDED.employment_types,experience_level=EXCLUDED.experience_level,work_arrangement='fully_remote',updated_at=NOW()
    RETURNING categories,employment_types,experience_level,work_arrangement`,[c.get('user').id,categories,employmentTypes,experience]);
  return c.json({preferences:result.rows[0]});
});
app.get('/api/tracker', auth, async c => {
  const id = c.get('user').id;
  const [saved,applied] = await Promise.all([
    db(c.env).query('SELECT job_snapshot,saved_at FROM saved_jobs WHERE user_id=$1 ORDER BY saved_at DESC',[id]),
    db(c.env).query('SELECT job_snapshot,applied_at FROM applied_jobs WHERE user_id=$1 ORDER BY applied_at DESC',[id])
  ]);
  return c.json({saved:saved.rows,applied:applied.rows,privacy:'Only your account can access these records.'});
});
function validJob(job) {
  if (!job || typeof job !== 'object' || Array.isArray(job)) return false;
  if (['id','title','url','company_name'].some(k=>typeof job[k]!=='string'||!job[k].trim()||job[k].length>2000)) return false;
  try { return new URL(job.url).protocol === 'https:'; } catch { return false; }
}
app.post('/api/tracker/saved', auth, async c => {
  const {job} = await c.req.json().catch(()=>({}));
  if (!validJob(job)) return c.json({error:'A valid job with an HTTPS application link is required.'},400);
  await db(c.env).query('INSERT INTO saved_jobs(user_id,job_id,job_snapshot) VALUES($1,$2,$3) ON CONFLICT(user_id,job_id) DO UPDATE SET job_snapshot=EXCLUDED.job_snapshot',[c.get('user').id,job.id,job]);
  return c.json({ok:true},201);
});
app.delete('/api/tracker/saved/:jobId', auth, async c => {
  await db(c.env).query('DELETE FROM saved_jobs WHERE user_id=$1 AND job_id=$2',[c.get('user').id,c.req.param('jobId')]);
  return c.json({ok:true});
});
app.post('/api/tracker/applied', auth, async c => {
  const {job} = await c.req.json().catch(()=>({}));
  if (!validJob(job)) return c.json({error:'A valid job with an HTTPS application link is required.'},400);
  await db(c.env).query('INSERT INTO applied_jobs(user_id,job_id,job_snapshot) VALUES($1,$2,$3) ON CONFLICT(user_id,job_id) DO UPDATE SET job_snapshot=EXCLUDED.job_snapshot',[c.get('user').id,job.id,job]);
  return c.json({ok:true,note:'This is your manual tracker; the employer does not send us application updates.'},201);
});
app.delete('/api/tracker/applied/:jobId', auth, async c => {
  await db(c.env).query('DELETE FROM applied_jobs WHERE user_id=$1 AND job_id=$2',[c.get('user').id,c.req.param('jobId')]);
  return c.json({ok:true});
});

app.onError((err,c) => {
  console.error('Remote Scout API error:',err.message);
  return c.json({error:'Something went wrong. Please try again.'},500);
});
export default { fetch: app.fetch };
 + hex(salt) + '
const digest = async value => hex(await crypto.subtle.digest('SHA-256', encoder.encode(value)));
const safeUser = row => ({ id: row.id, username: row.username });

app.use('*', async (c, next) => {
  const origin = c.req.header('Origin');
  const allowed = (c.env.FRONTEND_ORIGIN || 'https://farrahhussien02.github.io').replace(/\/$/, '');
  if (origin && origin !== allowed) return c.json({ error:'Origin not allowed' },403);
  await next();
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('X-Frame-Options', 'DENY');
  c.header('Referrer-Policy', 'no-referrer');
  c.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  if (c.req.path.startsWith('/api/')) c.header('Cache-Control', 'no-store');
});

// Reject oversized API payloads before parsing or storing user-supplied job snapshots.
app.use('/api/*', bodyLimit({ maxSize: 20 * 1024 }));

function throttle(limit, windowMs) {
  return async (c, next) => {
    // Browser CORS preflight requests must not consume the user's API quota.
    if (c.req.method === 'OPTIONS') return next();
    const ip = c.req.header('CF-Connecting-IP') || 'unknown';
    // Share a bucket across variable job IDs so callers cannot evade the tracker limit by changing paths.
    const routeGroup = c.req.path.startsWith('/api/auth/') ? '/api/auth/*' : c.req.path.startsWith('/api/tracker/') ? '/api/tracker/*' : c.req.path;
    const key = ip + ':' + routeGroup;
    const now = Date.now();
    let bucket = rateBuckets.get(key);
    if (!bucket || now - bucket.startedAt >= windowMs) bucket = { startedAt: now, count: 0 };
    bucket.count += 1;
    rateBuckets.set(key, bucket);
    if (rateBuckets.size > 5000) {
      for (const [k, v] of rateBuckets) if (now - v.startedAt >= windowMs) rateBuckets.delete(k);
      if (rateBuckets.size > 5000) rateBuckets.clear();
    }
    if (bucket.count > limit) return c.json({ error: 'Too many attempts. Please wait and try again.' }, 429);
    await next();
  };
}

app.use('/api/auth/*', throttle(10, 15 * 60 * 1000));
app.use('/api/tracker/*', throttle(60, 60 * 1000));
app.use('/api/preferences', throttle(60, 60 * 1000));

app.use('/api/*', cors({
  origin: origin => origin,
  allowHeaders: ['Content-Type','Authorization'],
  allowMethods: ['GET','POST','PUT','DELETE','OPTIONS'],
  maxAge: 86400,
}));

app.get('/health', c => c.json({ ok:true, service:'remote-scout-eg-api' }));

// Safe connectivity check: confirms a query can run through Hyperdrive without
// exposing connection details, database metadata, or user records.
app.get('/health/database', async c => {
  try {
    await db(c.env).query('SELECT 1');
    return c.json({ ok:true, service:'remote-scout-eg-api', database:'connected' });
  } catch {
    return c.json({ ok:false, service:'remote-scout-eg-api', database:'unavailable' },503);
  }
});

app.post('/api/auth/register', async c => {
  const body = await c.req.json().catch(() => ({}));
  const { username, password } = body;
  if (typeof username !== 'string' || !USER_RE.test(username)) return c.json({error:'Username must be 3–24 characters: letters, numbers, underscores, or hyphens.'},400);
  if (typeof password !== 'string' || password.length < 10 || password.length > 128) return c.json({error:'Password must be 10–128 characters.'},400);
  const recoveryCode = randomToken(18);
  const [passwordHash,recoveryHash] = await Promise.all([hashSecret(password),hashSecret(recoveryCode)]);
  const client = await db(c.env).connect();
  try {
    await client.query('BEGIN');
    const inserted = await client.query('INSERT INTO users(username,password_hash,recovery_hash) VALUES($1,$2,$3) RETURNING id,username',[username,passwordHash,recoveryHash]);
    const user = inserted.rows[0];
    await client.query('INSERT INTO user_preferences(user_id) VALUES($1)',[user.id]);
    const token = randomToken();
    await client.query("INSERT INTO sessions(token_hash,user_id,expires_at) VALUES($1,$2,NOW()+INTERVAL '30 days')",[await digest(token),user.id]);
    await client.query('COMMIT');
    return c.json({user:safeUser(user),token,recovery_code:recoveryCode,recovery_notice:'Save this recovery code somewhere safe. It is shown only once and cannot be emailed to you.'},201);
  } catch (e) {
    await client.query('ROLLBACK');
    if (e.code === '23505') return c.json({error:'That username is already taken.'},409);
    throw e;
  } finally { client.release(); }
});

async function auth(c, next) {
  const match = /^Bearer\s+([A-Za-z0-9_-]{30,})$/.exec(c.req.header('Authorization') || '');
  if (!match) return c.json({error:'Please sign in to continue.'},401);
  const result = await db(c.env).query('SELECT u.id,u.username,s.token_hash FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=$1 AND s.expires_at>NOW()',[await digest(match[1])]);
  if (!result.rowCount) return c.json({error:'Your session has expired. Please sign in again.'},401);
  c.set('user',safeUser(result.rows[0])); c.set('sessionHash',result.rows[0].token_hash);
  await next();
}
app.post('/api/auth/login', async c => {
  const {username,password} = await c.req.json().catch(()=>({}));
  if (typeof username !== 'string' || !USER_RE.test(username) || typeof password !== 'string' || password.length < 10 || password.length > 128) return c.json({error:'Enter a valid username and a password of 10–128 characters.'},400);
  const result = await db(c.env).query('SELECT id,username,password_hash FROM users WHERE username=$1',[username]);
  const user = result.rows[0];
  if (!user || !(await verifySecret(password,user.password_hash))) return c.json({error:'Incorrect username or password.'},401);
  const token = randomToken();
  await db(c.env).query("INSERT INTO sessions(token_hash,user_id,expires_at) VALUES($1,$2,NOW()+INTERVAL '30 days')",[await digest(token),user.id]);
  return c.json({user:safeUser(user),token});
});
app.post('/api/auth/recover', async c => {
  const {username,recovery_code,new_password} = await c.req.json().catch(()=>({}));
  if (typeof username !== 'string' || !USER_RE.test(username) || typeof recovery_code !== 'string' || recovery_code.length < 16 || recovery_code.length > 64 || typeof new_password !== 'string' || new_password.length < 10 || new_password.length > 128) return c.json({error:'Enter a valid username, recovery code, and a new password of 10–128 characters.'},400);

  // Lock the account row so simultaneous recovery attempts cannot both consume
  // the same recovery code. Password/code rotation and session revocation commit
  // together, or none of them do.
  const client = await db(c.env).connect();
  try {
    await client.query('BEGIN');
    const result = await client.query('SELECT id,recovery_hash FROM users WHERE username=$1 FOR UPDATE',[username]);
    const user = result.rows[0];
    if (!user || !(await verifySecret(recovery_code,user.recovery_hash))) {
      await client.query('ROLLBACK');
      return c.json({error:'The username or recovery code is incorrect.'},400);
    }
    const nextCode = randomToken(18);
    const [passwordHash,recoveryHash] = await Promise.all([hashSecret(new_password),hashSecret(nextCode)]);
    await client.query('UPDATE users SET password_hash=$1,recovery_hash=$2 WHERE id=$3',[passwordHash,recoveryHash,user.id]);
    await client.query('DELETE FROM sessions WHERE user_id=$1',[user.id]);
    await client.query('COMMIT');
    return c.json({recovery_code:nextCode,message:'Password updated. Save your new recovery code; the previous one no longer works.'});
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
});
app.post('/api/auth/logout', auth, async c => {
  await db(c.env).query('DELETE FROM sessions WHERE token_hash=$1',[c.get('sessionHash')]);
  return c.json({ok:true});
});
app.get('/api/me', auth, c => c.json({user:c.get('user')}));
app.get('/api/preferences', auth, async c => {
  const result = await db(c.env).query('SELECT categories,employment_types,experience_level,work_arrangement FROM user_preferences WHERE user_id=$1',[c.get('user').id]);
  return c.json({preferences:result.rows[0]});
});
app.put('/api/preferences', auth, async c => {
  const body = await c.req.json().catch(()=>({}));
  const categories = Array.isArray(body.categories) ? [...new Set(body.categories.filter(x=>typeof x==='string').map(x=>x.trim()).filter(x=>x&&x.length<=80))].slice(0,30) : [];
  const employmentTypes = Array.isArray(body.employment_types) ? [...new Set(body.employment_types.filter(x=>ALLOWED_TYPES.has(x)))].slice(0,7) : [];
  const experience = ['any','entry','mid','senior'].includes(body.experience_level) ? body.experience_level : 'any';
  const result = await db(c.env).query(`INSERT INTO user_preferences(user_id,categories,employment_types,experience_level,work_arrangement,updated_at)
    VALUES($1,$2,$3,$4,'fully_remote',NOW()) ON CONFLICT(user_id) DO UPDATE SET categories=EXCLUDED.categories,employment_types=EXCLUDED.employment_types,experience_level=EXCLUDED.experience_level,work_arrangement='fully_remote',updated_at=NOW()
    RETURNING categories,employment_types,experience_level,work_arrangement`,[c.get('user').id,categories,employmentTypes,experience]);
  return c.json({preferences:result.rows[0]});
});
app.get('/api/tracker', auth, async c => {
  const id = c.get('user').id;
  const [saved,applied] = await Promise.all([
    db(c.env).query('SELECT job_snapshot,saved_at FROM saved_jobs WHERE user_id=$1 ORDER BY saved_at DESC',[id]),
    db(c.env).query('SELECT job_snapshot,applied_at FROM applied_jobs WHERE user_id=$1 ORDER BY applied_at DESC',[id])
  ]);
  return c.json({saved:saved.rows,applied:applied.rows,privacy:'Only your account can access these records.'});
});
function validJob(job) {
  if (!job || typeof job !== 'object' || Array.isArray(job)) return false;
  if (['id','title','url','company_name'].some(k=>typeof job[k]!=='string'||!job[k].trim()||job[k].length>2000)) return false;
  try { return new URL(job.url).protocol === 'https:'; } catch { return false; }
}
app.post('/api/tracker/saved', auth, async c => {
  const {job} = await c.req.json().catch(()=>({}));
  if (!validJob(job)) return c.json({error:'A valid job with an HTTPS application link is required.'},400);
  await db(c.env).query('INSERT INTO saved_jobs(user_id,job_id,job_snapshot) VALUES($1,$2,$3) ON CONFLICT(user_id,job_id) DO UPDATE SET job_snapshot=EXCLUDED.job_snapshot',[c.get('user').id,job.id,job]);
  return c.json({ok:true},201);
});
app.delete('/api/tracker/saved/:jobId', auth, async c => {
  await db(c.env).query('DELETE FROM saved_jobs WHERE user_id=$1 AND job_id=$2',[c.get('user').id,c.req.param('jobId')]);
  return c.json({ok:true});
});
app.post('/api/tracker/applied', auth, async c => {
  const {job} = await c.req.json().catch(()=>({}));
  if (!validJob(job)) return c.json({error:'A valid job with an HTTPS application link is required.'},400);
  await db(c.env).query('INSERT INTO applied_jobs(user_id,job_id,job_snapshot) VALUES($1,$2,$3) ON CONFLICT(user_id,job_id) DO UPDATE SET job_snapshot=EXCLUDED.job_snapshot',[c.get('user').id,job.id,job]);
  return c.json({ok:true,note:'This is your manual tracker; the employer does not send us application updates.'},201);
});
app.delete('/api/tracker/applied/:jobId', auth, async c => {
  await db(c.env).query('DELETE FROM applied_jobs WHERE user_id=$1 AND job_id=$2',[c.get('user').id,c.req.param('jobId')]);
  return c.json({ok:true});
});

app.onError((err,c) => {
  console.error('Remote Scout API error:',err.message);
  return c.json({error:'Something went wrong. Please try again.'},500);
});
export default { fetch: app.fetch };
 + hex(bits);
}
async function verifySecret(value, stored) {
  const [kind, rounds, saltHex, hashHex] = String(stored).split('
const digest = async value => hex(await crypto.subtle.digest('SHA-256', encoder.encode(value)));
const safeUser = row => ({ id: row.id, username: row.username });

app.use('*', async (c, next) => {
  const origin = c.req.header('Origin');
  const allowed = (c.env.FRONTEND_ORIGIN || 'https://farrahhussien02.github.io').replace(/\/$/, '');
  if (origin && origin !== allowed) return c.json({ error:'Origin not allowed' },403);
  await next();
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('X-Frame-Options', 'DENY');
  c.header('Referrer-Policy', 'no-referrer');
  c.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  if (c.req.path.startsWith('/api/')) c.header('Cache-Control', 'no-store');
});

// Reject oversized API payloads before parsing or storing user-supplied job snapshots.
app.use('/api/*', bodyLimit({ maxSize: 20 * 1024 }));

function throttle(limit, windowMs) {
  return async (c, next) => {
    // Browser CORS preflight requests must not consume the user's API quota.
    if (c.req.method === 'OPTIONS') return next();
    const ip = c.req.header('CF-Connecting-IP') || 'unknown';
    // Share a bucket across variable job IDs so callers cannot evade the tracker limit by changing paths.
    const routeGroup = c.req.path.startsWith('/api/auth/') ? '/api/auth/*' : c.req.path.startsWith('/api/tracker/') ? '/api/tracker/*' : c.req.path;
    const key = ip + ':' + routeGroup;
    const now = Date.now();
    let bucket = rateBuckets.get(key);
    if (!bucket || now - bucket.startedAt >= windowMs) bucket = { startedAt: now, count: 0 };
    bucket.count += 1;
    rateBuckets.set(key, bucket);
    if (rateBuckets.size > 5000) {
      for (const [k, v] of rateBuckets) if (now - v.startedAt >= windowMs) rateBuckets.delete(k);
      if (rateBuckets.size > 5000) rateBuckets.clear();
    }
    if (bucket.count > limit) return c.json({ error: 'Too many attempts. Please wait and try again.' }, 429);
    await next();
  };
}

app.use('/api/auth/*', throttle(10, 15 * 60 * 1000));
app.use('/api/tracker/*', throttle(60, 60 * 1000));
app.use('/api/preferences', throttle(60, 60 * 1000));

app.use('/api/*', cors({
  origin: origin => origin,
  allowHeaders: ['Content-Type','Authorization'],
  allowMethods: ['GET','POST','PUT','DELETE','OPTIONS'],
  maxAge: 86400,
}));

app.get('/health', c => c.json({ ok:true, service:'remote-scout-eg-api' }));

// Safe connectivity check: confirms a query can run through Hyperdrive without
// exposing connection details, database metadata, or user records.
app.get('/health/database', async c => {
  try {
    await db(c.env).query('SELECT 1');
    return c.json({ ok:true, service:'remote-scout-eg-api', database:'connected' });
  } catch {
    return c.json({ ok:false, service:'remote-scout-eg-api', database:'unavailable' },503);
  }
});

app.post('/api/auth/register', async c => {
  const body = await c.req.json().catch(() => ({}));
  const { username, password } = body;
  if (typeof username !== 'string' || !USER_RE.test(username)) return c.json({error:'Username must be 3–24 characters: letters, numbers, underscores, or hyphens.'},400);
  if (typeof password !== 'string' || password.length < 10 || password.length > 128) return c.json({error:'Password must be 10–128 characters.'},400);
  const recoveryCode = randomToken(18);
  const [passwordHash,recoveryHash] = await Promise.all([hashSecret(password),hashSecret(recoveryCode)]);
  const client = await db(c.env).connect();
  try {
    await client.query('BEGIN');
    const inserted = await client.query('INSERT INTO users(username,password_hash,recovery_hash) VALUES($1,$2,$3) RETURNING id,username',[username,passwordHash,recoveryHash]);
    const user = inserted.rows[0];
    await client.query('INSERT INTO user_preferences(user_id) VALUES($1)',[user.id]);
    const token = randomToken();
    await client.query("INSERT INTO sessions(token_hash,user_id,expires_at) VALUES($1,$2,NOW()+INTERVAL '30 days')",[await digest(token),user.id]);
    await client.query('COMMIT');
    return c.json({user:safeUser(user),token,recovery_code:recoveryCode,recovery_notice:'Save this recovery code somewhere safe. It is shown only once and cannot be emailed to you.'},201);
  } catch (e) {
    await client.query('ROLLBACK');
    if (e.code === '23505') return c.json({error:'That username is already taken.'},409);
    throw e;
  } finally { client.release(); }
});

async function auth(c, next) {
  const match = /^Bearer\s+([A-Za-z0-9_-]{30,})$/.exec(c.req.header('Authorization') || '');
  if (!match) return c.json({error:'Please sign in to continue.'},401);
  const result = await db(c.env).query('SELECT u.id,u.username,s.token_hash FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=$1 AND s.expires_at>NOW()',[await digest(match[1])]);
  if (!result.rowCount) return c.json({error:'Your session has expired. Please sign in again.'},401);
  c.set('user',safeUser(result.rows[0])); c.set('sessionHash',result.rows[0].token_hash);
  await next();
}
app.post('/api/auth/login', async c => {
  const {username,password} = await c.req.json().catch(()=>({}));
  if (typeof username !== 'string' || !USER_RE.test(username) || typeof password !== 'string' || password.length < 10 || password.length > 128) return c.json({error:'Enter a valid username and a password of 10–128 characters.'},400);
  const result = await db(c.env).query('SELECT id,username,password_hash FROM users WHERE username=$1',[username]);
  const user = result.rows[0];
  if (!user || !(await verifySecret(password,user.password_hash))) return c.json({error:'Incorrect username or password.'},401);
  const token = randomToken();
  await db(c.env).query("INSERT INTO sessions(token_hash,user_id,expires_at) VALUES($1,$2,NOW()+INTERVAL '30 days')",[await digest(token),user.id]);
  return c.json({user:safeUser(user),token});
});
app.post('/api/auth/recover', async c => {
  const {username,recovery_code,new_password} = await c.req.json().catch(()=>({}));
  if (typeof username !== 'string' || !USER_RE.test(username) || typeof recovery_code !== 'string' || recovery_code.length < 16 || recovery_code.length > 64 || typeof new_password !== 'string' || new_password.length < 10 || new_password.length > 128) return c.json({error:'Enter a valid username, recovery code, and a new password of 10–128 characters.'},400);

  // Lock the account row so simultaneous recovery attempts cannot both consume
  // the same recovery code. Password/code rotation and session revocation commit
  // together, or none of them do.
  const client = await db(c.env).connect();
  try {
    await client.query('BEGIN');
    const result = await client.query('SELECT id,recovery_hash FROM users WHERE username=$1 FOR UPDATE',[username]);
    const user = result.rows[0];
    if (!user || !(await verifySecret(recovery_code,user.recovery_hash))) {
      await client.query('ROLLBACK');
      return c.json({error:'The username or recovery code is incorrect.'},400);
    }
    const nextCode = randomToken(18);
    const [passwordHash,recoveryHash] = await Promise.all([hashSecret(new_password),hashSecret(nextCode)]);
    await client.query('UPDATE users SET password_hash=$1,recovery_hash=$2 WHERE id=$3',[passwordHash,recoveryHash,user.id]);
    await client.query('DELETE FROM sessions WHERE user_id=$1',[user.id]);
    await client.query('COMMIT');
    return c.json({recovery_code:nextCode,message:'Password updated. Save your new recovery code; the previous one no longer works.'});
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
});
app.post('/api/auth/logout', auth, async c => {
  await db(c.env).query('DELETE FROM sessions WHERE token_hash=$1',[c.get('sessionHash')]);
  return c.json({ok:true});
});
app.get('/api/me', auth, c => c.json({user:c.get('user')}));
app.get('/api/preferences', auth, async c => {
  const result = await db(c.env).query('SELECT categories,employment_types,experience_level,work_arrangement FROM user_preferences WHERE user_id=$1',[c.get('user').id]);
  return c.json({preferences:result.rows[0]});
});
app.put('/api/preferences', auth, async c => {
  const body = await c.req.json().catch(()=>({}));
  const categories = Array.isArray(body.categories) ? [...new Set(body.categories.filter(x=>typeof x==='string').map(x=>x.trim()).filter(x=>x&&x.length<=80))].slice(0,30) : [];
  const employmentTypes = Array.isArray(body.employment_types) ? [...new Set(body.employment_types.filter(x=>ALLOWED_TYPES.has(x)))].slice(0,7) : [];
  const experience = ['any','entry','mid','senior'].includes(body.experience_level) ? body.experience_level : 'any';
  const result = await db(c.env).query(`INSERT INTO user_preferences(user_id,categories,employment_types,experience_level,work_arrangement,updated_at)
    VALUES($1,$2,$3,$4,'fully_remote',NOW()) ON CONFLICT(user_id) DO UPDATE SET categories=EXCLUDED.categories,employment_types=EXCLUDED.employment_types,experience_level=EXCLUDED.experience_level,work_arrangement='fully_remote',updated_at=NOW()
    RETURNING categories,employment_types,experience_level,work_arrangement`,[c.get('user').id,categories,employmentTypes,experience]);
  return c.json({preferences:result.rows[0]});
});
app.get('/api/tracker', auth, async c => {
  const id = c.get('user').id;
  const [saved,applied] = await Promise.all([
    db(c.env).query('SELECT job_snapshot,saved_at FROM saved_jobs WHERE user_id=$1 ORDER BY saved_at DESC',[id]),
    db(c.env).query('SELECT job_snapshot,applied_at FROM applied_jobs WHERE user_id=$1 ORDER BY applied_at DESC',[id])
  ]);
  return c.json({saved:saved.rows,applied:applied.rows,privacy:'Only your account can access these records.'});
});
function validJob(job) {
  if (!job || typeof job !== 'object' || Array.isArray(job)) return false;
  if (['id','title','url','company_name'].some(k=>typeof job[k]!=='string'||!job[k].trim()||job[k].length>2000)) return false;
  try { return new URL(job.url).protocol === 'https:'; } catch { return false; }
}
app.post('/api/tracker/saved', auth, async c => {
  const {job} = await c.req.json().catch(()=>({}));
  if (!validJob(job)) return c.json({error:'A valid job with an HTTPS application link is required.'},400);
  await db(c.env).query('INSERT INTO saved_jobs(user_id,job_id,job_snapshot) VALUES($1,$2,$3) ON CONFLICT(user_id,job_id) DO UPDATE SET job_snapshot=EXCLUDED.job_snapshot',[c.get('user').id,job.id,job]);
  return c.json({ok:true},201);
});
app.delete('/api/tracker/saved/:jobId', auth, async c => {
  await db(c.env).query('DELETE FROM saved_jobs WHERE user_id=$1 AND job_id=$2',[c.get('user').id,c.req.param('jobId')]);
  return c.json({ok:true});
});
app.post('/api/tracker/applied', auth, async c => {
  const {job} = await c.req.json().catch(()=>({}));
  if (!validJob(job)) return c.json({error:'A valid job with an HTTPS application link is required.'},400);
  await db(c.env).query('INSERT INTO applied_jobs(user_id,job_id,job_snapshot) VALUES($1,$2,$3) ON CONFLICT(user_id,job_id) DO UPDATE SET job_snapshot=EXCLUDED.job_snapshot',[c.get('user').id,job.id,job]);
  return c.json({ok:true,note:'This is your manual tracker; the employer does not send us application updates.'},201);
});
app.delete('/api/tracker/applied/:jobId', auth, async c => {
  await db(c.env).query('DELETE FROM applied_jobs WHERE user_id=$1 AND job_id=$2',[c.get('user').id,c.req.param('jobId')]);
  return c.json({ok:true});
});

app.onError((err,c) => {
  console.error('Remote Scout API error:',err.message);
  return c.json({error:'Something went wrong. Please try again.'},500);
});
export default { fetch: app.fetch };
);
  // Accept only the iteration count supported by this Worker runtime.
  if (kind !== 'pbkdf2' || rounds !== String(PBKDF2_ITERATIONS) || !/^[0-9a-f]{32}$/i.test(saltHex || '') || !/^[0-9a-f]{64}$/i.test(hashHex || '')) return false;
  const key = await crypto.subtle.importKey('raw', encoder.encode(value), 'PBKDF2', false, ['deriveBits']);
  const bits = new Uint8Array(await crypto.subtle.deriveBits({ name:'PBKDF2', salt:fromHex(saltHex), iterations:PBKDF2_ITERATIONS, hash:'SHA-256' }, key, 256));
  const expected = fromHex(hashHex);
  if (bits.length !== expected.length) return false;
  let diff = 0; for (let i=0;i<bits.length;i++) diff |= bits[i] ^ expected[i];
  return diff === 0;
}
const digest = async value => hex(await crypto.subtle.digest('SHA-256', encoder.encode(value)));
const safeUser = row => ({ id: row.id, username: row.username });

app.use('*', async (c, next) => {
  const origin = c.req.header('Origin');
  const allowed = (c.env.FRONTEND_ORIGIN || 'https://farrahhussien02.github.io').replace(/\/$/, '');
  if (origin && origin !== allowed) return c.json({ error:'Origin not allowed' },403);
  await next();
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('X-Frame-Options', 'DENY');
  c.header('Referrer-Policy', 'no-referrer');
  c.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  if (c.req.path.startsWith('/api/')) c.header('Cache-Control', 'no-store');
});

// Reject oversized API payloads before parsing or storing user-supplied job snapshots.
app.use('/api/*', bodyLimit({ maxSize: 20 * 1024 }));

function throttle(limit, windowMs) {
  return async (c, next) => {
    // Browser CORS preflight requests must not consume the user's API quota.
    if (c.req.method === 'OPTIONS') return next();
    const ip = c.req.header('CF-Connecting-IP') || 'unknown';
    // Share a bucket across variable job IDs so callers cannot evade the tracker limit by changing paths.
    const routeGroup = c.req.path.startsWith('/api/auth/') ? '/api/auth/*' : c.req.path.startsWith('/api/tracker/') ? '/api/tracker/*' : c.req.path;
    const key = ip + ':' + routeGroup;
    const now = Date.now();
    let bucket = rateBuckets.get(key);
    if (!bucket || now - bucket.startedAt >= windowMs) bucket = { startedAt: now, count: 0 };
    bucket.count += 1;
    rateBuckets.set(key, bucket);
    if (rateBuckets.size > 5000) {
      for (const [k, v] of rateBuckets) if (now - v.startedAt >= windowMs) rateBuckets.delete(k);
      if (rateBuckets.size > 5000) rateBuckets.clear();
    }
    if (bucket.count > limit) return c.json({ error: 'Too many attempts. Please wait and try again.' }, 429);
    await next();
  };
}

app.use('/api/auth/*', throttle(10, 15 * 60 * 1000));
app.use('/api/tracker/*', throttle(60, 60 * 1000));
app.use('/api/preferences', throttle(60, 60 * 1000));

app.use('/api/*', cors({
  origin: origin => origin,
  allowHeaders: ['Content-Type','Authorization'],
  allowMethods: ['GET','POST','PUT','DELETE','OPTIONS'],
  maxAge: 86400,
}));

app.get('/health', c => c.json({ ok:true, service:'remote-scout-eg-api' }));

// Safe connectivity check: confirms a query can run through Hyperdrive without
// exposing connection details, database metadata, or user records.
app.get('/health/database', async c => {
  try {
    await db(c.env).query('SELECT 1');
    return c.json({ ok:true, service:'remote-scout-eg-api', database:'connected' });
  } catch {
    return c.json({ ok:false, service:'remote-scout-eg-api', database:'unavailable' },503);
  }
});

app.post('/api/auth/register', async c => {
  const body = await c.req.json().catch(() => ({}));
  const { username, password } = body;
  if (typeof username !== 'string' || !USER_RE.test(username)) return c.json({error:'Username must be 3–24 characters: letters, numbers, underscores, or hyphens.'},400);
  if (typeof password !== 'string' || password.length < 10 || password.length > 128) return c.json({error:'Password must be 10–128 characters.'},400);
  const recoveryCode = randomToken(18);
  const [passwordHash,recoveryHash] = await Promise.all([hashSecret(password),hashSecret(recoveryCode)]);
  const client = await db(c.env).connect();
  try {
    await client.query('BEGIN');
    const inserted = await client.query('INSERT INTO users(username,password_hash,recovery_hash) VALUES($1,$2,$3) RETURNING id,username',[username,passwordHash,recoveryHash]);
    const user = inserted.rows[0];
    await client.query('INSERT INTO user_preferences(user_id) VALUES($1)',[user.id]);
    const token = randomToken();
    await client.query("INSERT INTO sessions(token_hash,user_id,expires_at) VALUES($1,$2,NOW()+INTERVAL '30 days')",[await digest(token),user.id]);
    await client.query('COMMIT');
    return c.json({user:safeUser(user),token,recovery_code:recoveryCode,recovery_notice:'Save this recovery code somewhere safe. It is shown only once and cannot be emailed to you.'},201);
  } catch (e) {
    await client.query('ROLLBACK');
    if (e.code === '23505') return c.json({error:'That username is already taken.'},409);
    throw e;
  } finally { client.release(); }
});

async function auth(c, next) {
  const match = /^Bearer\s+([A-Za-z0-9_-]{30,})$/.exec(c.req.header('Authorization') || '');
  if (!match) return c.json({error:'Please sign in to continue.'},401);
  const result = await db(c.env).query('SELECT u.id,u.username,s.token_hash FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=$1 AND s.expires_at>NOW()',[await digest(match[1])]);
  if (!result.rowCount) return c.json({error:'Your session has expired. Please sign in again.'},401);
  c.set('user',safeUser(result.rows[0])); c.set('sessionHash',result.rows[0].token_hash);
  await next();
}
app.post('/api/auth/login', async c => {
  const {username,password} = await c.req.json().catch(()=>({}));
  if (typeof username !== 'string' || !USER_RE.test(username) || typeof password !== 'string' || password.length < 10 || password.length > 128) return c.json({error:'Enter a valid username and a password of 10–128 characters.'},400);
  const result = await db(c.env).query('SELECT id,username,password_hash FROM users WHERE username=$1',[username]);
  const user = result.rows[0];
  if (!user || !(await verifySecret(password,user.password_hash))) return c.json({error:'Incorrect username or password.'},401);
  const token = randomToken();
  await db(c.env).query("INSERT INTO sessions(token_hash,user_id,expires_at) VALUES($1,$2,NOW()+INTERVAL '30 days')",[await digest(token),user.id]);
  return c.json({user:safeUser(user),token});
});
app.post('/api/auth/recover', async c => {
  const {username,recovery_code,new_password} = await c.req.json().catch(()=>({}));
  if (typeof username !== 'string' || !USER_RE.test(username) || typeof recovery_code !== 'string' || recovery_code.length < 16 || recovery_code.length > 64 || typeof new_password !== 'string' || new_password.length < 10 || new_password.length > 128) return c.json({error:'Enter a valid username, recovery code, and a new password of 10–128 characters.'},400);

  // Lock the account row so simultaneous recovery attempts cannot both consume
  // the same recovery code. Password/code rotation and session revocation commit
  // together, or none of them do.
  const client = await db(c.env).connect();
  try {
    await client.query('BEGIN');
    const result = await client.query('SELECT id,recovery_hash FROM users WHERE username=$1 FOR UPDATE',[username]);
    const user = result.rows[0];
    if (!user || !(await verifySecret(recovery_code,user.recovery_hash))) {
      await client.query('ROLLBACK');
      return c.json({error:'The username or recovery code is incorrect.'},400);
    }
    const nextCode = randomToken(18);
    const [passwordHash,recoveryHash] = await Promise.all([hashSecret(new_password),hashSecret(nextCode)]);
    await client.query('UPDATE users SET password_hash=$1,recovery_hash=$2 WHERE id=$3',[passwordHash,recoveryHash,user.id]);
    await client.query('DELETE FROM sessions WHERE user_id=$1',[user.id]);
    await client.query('COMMIT');
    return c.json({recovery_code:nextCode,message:'Password updated. Save your new recovery code; the previous one no longer works.'});
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
});
app.post('/api/auth/logout', auth, async c => {
  await db(c.env).query('DELETE FROM sessions WHERE token_hash=$1',[c.get('sessionHash')]);
  return c.json({ok:true});
});
app.get('/api/me', auth, c => c.json({user:c.get('user')}));
app.get('/api/preferences', auth, async c => {
  const result = await db(c.env).query('SELECT categories,employment_types,experience_level,work_arrangement FROM user_preferences WHERE user_id=$1',[c.get('user').id]);
  return c.json({preferences:result.rows[0]});
});
app.put('/api/preferences', auth, async c => {
  const body = await c.req.json().catch(()=>({}));
  const categories = Array.isArray(body.categories) ? [...new Set(body.categories.filter(x=>typeof x==='string').map(x=>x.trim()).filter(x=>x&&x.length<=80))].slice(0,30) : [];
  const employmentTypes = Array.isArray(body.employment_types) ? [...new Set(body.employment_types.filter(x=>ALLOWED_TYPES.has(x)))].slice(0,7) : [];
  const experience = ['any','entry','mid','senior'].includes(body.experience_level) ? body.experience_level : 'any';
  const result = await db(c.env).query(`INSERT INTO user_preferences(user_id,categories,employment_types,experience_level,work_arrangement,updated_at)
    VALUES($1,$2,$3,$4,'fully_remote',NOW()) ON CONFLICT(user_id) DO UPDATE SET categories=EXCLUDED.categories,employment_types=EXCLUDED.employment_types,experience_level=EXCLUDED.experience_level,work_arrangement='fully_remote',updated_at=NOW()
    RETURNING categories,employment_types,experience_level,work_arrangement`,[c.get('user').id,categories,employmentTypes,experience]);
  return c.json({preferences:result.rows[0]});
});
app.get('/api/tracker', auth, async c => {
  const id = c.get('user').id;
  const [saved,applied] = await Promise.all([
    db(c.env).query('SELECT job_snapshot,saved_at FROM saved_jobs WHERE user_id=$1 ORDER BY saved_at DESC',[id]),
    db(c.env).query('SELECT job_snapshot,applied_at FROM applied_jobs WHERE user_id=$1 ORDER BY applied_at DESC',[id])
  ]);
  return c.json({saved:saved.rows,applied:applied.rows,privacy:'Only your account can access these records.'});
});
function validJob(job) {
  if (!job || typeof job !== 'object' || Array.isArray(job)) return false;
  if (['id','title','url','company_name'].some(k=>typeof job[k]!=='string'||!job[k].trim()||job[k].length>2000)) return false;
  try { return new URL(job.url).protocol === 'https:'; } catch { return false; }
}
app.post('/api/tracker/saved', auth, async c => {
  const {job} = await c.req.json().catch(()=>({}));
  if (!validJob(job)) return c.json({error:'A valid job with an HTTPS application link is required.'},400);
  await db(c.env).query('INSERT INTO saved_jobs(user_id,job_id,job_snapshot) VALUES($1,$2,$3) ON CONFLICT(user_id,job_id) DO UPDATE SET job_snapshot=EXCLUDED.job_snapshot',[c.get('user').id,job.id,job]);
  return c.json({ok:true},201);
});
app.delete('/api/tracker/saved/:jobId', auth, async c => {
  await db(c.env).query('DELETE FROM saved_jobs WHERE user_id=$1 AND job_id=$2',[c.get('user').id,c.req.param('jobId')]);
  return c.json({ok:true});
});
app.post('/api/tracker/applied', auth, async c => {
  const {job} = await c.req.json().catch(()=>({}));
  if (!validJob(job)) return c.json({error:'A valid job with an HTTPS application link is required.'},400);
  await db(c.env).query('INSERT INTO applied_jobs(user_id,job_id,job_snapshot) VALUES($1,$2,$3) ON CONFLICT(user_id,job_id) DO UPDATE SET job_snapshot=EXCLUDED.job_snapshot',[c.get('user').id,job.id,job]);
  return c.json({ok:true,note:'This is your manual tracker; the employer does not send us application updates.'},201);
});
app.delete('/api/tracker/applied/:jobId', auth, async c => {
  await db(c.env).query('DELETE FROM applied_jobs WHERE user_id=$1 AND job_id=$2',[c.get('user').id,c.req.param('jobId')]);
  return c.json({ok:true});
});

app.onError((err,c) => {
  console.error('Remote Scout API error:',err.message);
  return c.json({error:'Something went wrong. Please try again.'},500);
});
export default { fetch: app.fetch };
