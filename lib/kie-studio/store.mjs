import { DatabaseSync } from 'node:sqlite';
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { promisify } from 'node:util';

const derivePassword = promisify(scrypt);
const sessionLifetime = 7 * 24 * 60 * 60;
const cookieName = 'kie_studio_session';
let database;

export function store() {
  if (database) return database;
  const directory = resolve(process.env.STUDIO_DATA_DIR || '.studio-data');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(resolve(directory, 'studio.sqlite'));
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, password TEXT NOT NULL,
      api_key TEXT, key_id TEXT
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS limits (
      bucket TEXT PRIMARY KEY, hits INTEGER NOT NULL, expires INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS jobs (
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, id TEXT NOT NULL,
      provider_id TEXT, key_id TEXT NOT NULL, mode TEXT NOT NULL, prompt TEXT NOT NULL,
      state TEXT NOT NULL, created INTEGER NOT NULL, next_poll INTEGER NOT NULL DEFAULT 0,
      message TEXT, outputs TEXT NOT NULL DEFAULT '[]',
      PRIMARY KEY (user_id, id)
    );
    CREATE TABLE IF NOT EXISTS job_assets (
      user_id TEXT NOT NULL, job_id TEXT NOT NULL, asset_index INTEGER NOT NULL, source TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0, next_attempt INTEGER NOT NULL DEFAULT 0, archived_at INTEGER,
      PRIMARY KEY (user_id, job_id, asset_index),
      FOREIGN KEY (user_id, job_id) REFERENCES jobs(user_id, id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS archive_due ON job_assets(next_attempt) WHERE archived_at IS NULL;
    CREATE INDEX IF NOT EXISTS jobs_status ON jobs(state, created DESC);
    CREATE INDEX IF NOT EXISTS jobs_recent ON jobs(user_id, created DESC);
    CREATE INDEX IF NOT EXISTS sessions_expiry ON sessions(expires);
    CREATE INDEX IF NOT EXISTS limits_expiry ON limits(expires);
  `);
  database = db;
  return db;
}

const hash = (value) => createHash('sha256').update(value).digest('hex');
export const secretMatches = (left, right) =>
  timingSafeEqual(Buffer.from(hash(left)), Buffer.from(hash(right)));

export async function passwordHash(password, salt = randomBytes(16).toString('hex')) {
  const digest = await derivePassword(password, salt, 64);
  return `${salt}:${digest.toString('hex')}`;
}

export async function passwordMatches(password, saved) {
  // Account lookup and unknown-account rejection both do the same password work.
  const candidate = await passwordHash(password, saved?.split(':')[0] || '00000000000000000000000000000000');
  return Boolean(saved && secretMatches(candidate, saved));
}

export function createUser(email, password) {
  const id = randomUUID();
  const result = store().prepare('INSERT OR IGNORE INTO users (id, email, password) VALUES (?, ?, ?)')
    .run(id, email, password);
  return result.changes ? { id, email } : null;
}

export function sessionUser(request) {
  const token = request.cookies.get(cookieName)?.value;
  if (!token) return null;
  return store().prepare(`
    SELECT users.* FROM sessions JOIN users ON users.id = sessions.user_id
    WHERE sessions.token = ? AND sessions.expires > ?
  `).get(hash(token), Date.now()) || null;
}

function sessionCookie(response, token, age) {
  response.cookies.set(cookieName, token, {
    httpOnly: true, sameSite: 'lax', secure: process.env.STUDIO_ORIGIN?.startsWith('https://') ?? true,
    path: '/', maxAge: age,
  });
}

export function signIn(user, response) {
  const token = randomBytes(32).toString('base64url');
  const now = Date.now();
  store().prepare('DELETE FROM sessions WHERE expires <= ?').run(now);
  store().prepare('INSERT INTO sessions VALUES (?, ?, ?)').run(hash(token), user.id, now + sessionLifetime * 1000);
  sessionCookie(response, token, sessionLifetime);
}

export function signOut(request, response) {
  const token = request.cookies.get(cookieName)?.value;
  if (token) store().prepare('DELETE FROM sessions WHERE token = ?').run(hash(token));
  sessionCookie(response, '', 0);
}

export function withinLimit(bucket, max, windowMs) {
  const now = Date.now();
  const db = store();
  db.prepare('DELETE FROM limits WHERE expires <= ?').run(now);
  const result = db.prepare(`
    INSERT INTO limits (bucket, hits, expires) VALUES (?, 1, ?)
    ON CONFLICT(bucket) DO UPDATE SET hits = hits + 1 WHERE hits < ?
  `).run(hash(bucket), now + windowMs, max);
  return result.changes > 0;
}

function encryptionKey() {
  const value = process.env.STUDIO_ENCRYPTION_KEY;
  if (!/^[a-f\d]{64}$/i.test(value || '')) throw new Error('STUDIO_ENCRYPTION_KEY must be 32 hex-encoded bytes.');
  return Buffer.from(value, 'hex');
}

export function saveKey(user, key) {
  const secret = encryptionKey();
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', secret, iv);
  cipher.setAAD(Buffer.from(user.id));
  const ciphertext = Buffer.concat([cipher.update(key, 'utf8'), cipher.final()]);
  const encrypted = Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64url');
  const keyId = createHmac('sha256', secret).update(user.id).update(':').update(key).digest('hex');
  store().prepare('UPDATE users SET api_key = ?, key_id = ? WHERE id = ?').run(encrypted, keyId, user.id);
}

export function readKey(user) {
  const blob = Buffer.from(user.api_key, 'base64url');
  const cipher = createDecipheriv('aes-256-gcm', encryptionKey(), blob.subarray(0, 12));
  cipher.setAAD(Buffer.from(user.id));
  cipher.setAuthTag(blob.subarray(12, 28));
  return Buffer.concat([cipher.update(blob.subarray(28)), cipher.final()]).toString('utf8');
}

export function assertConfigured() {
  const origin = new URL(process.env.STUDIO_ORIGIN || '');
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname);
  if (origin.origin !== process.env.STUDIO_ORIGIN || (origin.protocol !== 'https:' && !(local && origin.protocol === 'http:'))) {
    throw new Error('STUDIO_ORIGIN must be the public HTTPS origin, without a trailing slash.');
  }
  if (process.env.STUDIO_INVITE_CODE && process.env.STUDIO_INVITE_CODE.length < 16) {
    throw new Error('STUDIO_INVITE_CODE must be at least 16 characters when enabled.');
  }
  encryptionKey();
  store();
}
