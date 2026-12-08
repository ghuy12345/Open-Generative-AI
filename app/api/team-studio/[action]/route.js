import { NextResponse } from 'next/server';
import {
  assertConfigured, createUser, passwordHash, passwordMatches, readKey, saveKey, secretMatches,
  sessionUser, signIn, signOut, store, withinLimit,
} from '@/lib/kie-studio/store.mjs';
import { createTask, getCredits, modelInput, ProviderError, uploadReference } from '@/lib/kie-studio/provider.mjs';

import { archiveEnabled, archiveLink, archivedIndexes, archiveWindow } from '@/lib/kie-studio/archive.mjs';
import { ownedJob, pollJob } from '@/lib/kie-studio/jobs.mjs';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const imageLimit = 10 * 1024 * 1024;
const uuid = /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i;
const ratios = ['1:1', '16:9', '9:16'];
const imageTypes = { 'image/jpeg': [255, 216, 255], 'image/png': [137, 80, 78, 71, 13, 10, 26, 10], 'image/webp': [82, 73, 70, 70] };

class StudioError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function json(data, status = 200) {
  return NextResponse.json(data, { status, headers: { 'Cache-Control': 'no-store' } });
}

function requireLimit(bucket, maximum, time) {
  if (!withinLimit(bucket, maximum, time)) throw new StudioError(429, 'Too many requests. Wait a moment and try again.');
}

async function readBody(request, limit, format) {
  const type = request.headers.get('content-type') || '';
  const expected = format === 'json' ? 'application/json' : 'multipart/form-data';
  if (type.split(';')[0].trim().toLowerCase() !== expected || !request.body) {
    throw new StudioError(415, 'Unsupported request format.');
  }
  if (Number(request.headers.get('content-length')) > limit) throw new StudioError(413, 'The request is too large.');
  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel();
        throw new StudioError(413, 'The request is too large.');
      }
      chunks.push(value);
    }
    const body = new Response(new Blob(chunks), { headers: { 'Content-Type': type } });
    return await body[format]();
  } catch (error) {
    if (error instanceof StudioError) throw error;
    throw new StudioError(400, 'Could not read the request.');
  } finally {
    reader.releaseLock();
  }
}

async function authenticate(request, register) {
  // The Coolify reverse proxy appends the connecting address to this header.
  const client = request.headers.get('x-forwarded-for')?.split(',').at(-1)?.trim() || 'local';
  requireLimit(`auth-ip:${client}`, 30, 15 * 60_000);
  requireLimit('auth-all', 180, 15 * 60_000);
  const input = await readBody(request, 4096, 'json');
  const email = typeof input?.email === 'string' ? input.email.trim().toLowerCase() : '';
  const password = input?.password;
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
      typeof password !== 'string' || password.length < 12 || password.length > 256) {
    throw new StudioError(400, 'Enter an email address and a password of 12 to 256 characters.');
  }
  requireLimit(`auth-email:${email}`, 10, 15 * 60_000);
  let user;
  if (register) {
    const invite = process.env.STUDIO_INVITE_CODE;
    if (!invite || typeof input.invite !== 'string' || !secretMatches(input.invite, invite)) {
      throw new StudioError(403, 'A valid studio invitation code is required.');
    }
    user = createUser(email, await passwordHash(password));
    if (!user) throw new StudioError(409, 'An account already exists for this email.');
  } else {
    user = store().prepare('SELECT * FROM users WHERE email = ?').get(email);
    if (!(await passwordMatches(password, user?.password))) throw new StudioError(401, 'Incorrect email or password.');
  }
  const response = json({ email: user.email, hasKey: Boolean(user.api_key) });
  signIn(user, response);
  return response;
}

function requireKey(user) {
  if (!user.api_key) throw new StudioError(409, 'Connect your Kie.ai key before generating.');
  return readKey(user);
}

function present(job, user) {
  const paused = ['queued', 'generating'].includes(job.state) && job.key_id !== user.key_id;
  const stale = job.state === 'submitting' && job.created < Date.now() - 120_000;
  const old = job.created < Date.now() - archiveWindow;
  const expired = ['queued', 'generating'].includes(job.state) && old;
  const providerUrls = JSON.parse(job.outputs);
  const archive = job.state === 'completed' && archiveEnabled() ? archivedIndexes(user.id, job.id) : null;
  const outputs = archive ? providerUrls.flatMap((url, index) => archive.has(index)
    ? [`/api/team-studio/media?id=${job.id}&index=${index}`] : old ? [] : [url]) : providerUrls;
  const archiveState = archive ? archive.size === providerUrls.length ? 'saved' : old ? 'expired' : 'pending' : null;
  return {
    id: job.id, mode: job.mode, prompt: job.prompt, created: job.created,
    state: stale || expired ? 'failed' : paused ? 'paused' : job.state,
    message: stale ? 'Submission could not be confirmed. Check your Kie.ai logs before retrying.'
      : expired ? 'This task is outside the Kie.ai retention window.'
      : paused ? 'Reconnect the Kie.ai key used for this task to resume it.' : job.message,
    outputs, archiveState,
  };
}

function jobs(user, cursor) {
  let rows;
  const db = store();
  if (cursor) {
    const [created, id] = cursor.split(':');
    if (!/^\d{13}$/.test(created) || !uuid.test(id || '') || cursor !== `${created}:${id}`) {
      throw new StudioError(400, 'Invalid history cursor.');
    }
    rows = db.prepare(`
      SELECT * FROM jobs WHERE user_id = ? AND (created, id) < (?, ?)
      ORDER BY created DESC, id DESC LIMIT 51
    `).all(user.id, Number(created), id);
  } else {
    rows = db.prepare('SELECT * FROM jobs WHERE user_id = ? ORDER BY created DESC, id DESC LIMIT 51').all(user.id);
  }
  const last = rows[49];
  return {
    jobs: rows.slice(0, 50).map((job) => present(job, user)),
    nextCursor: rows.length > 50 ? `${last.created}:${last.id}` : null,
  };
}

async function readGeneration(request) {
  const form = await readBody(request, imageLimit + 64 * 1024, 'formData');
  const prompt = String(form.get('prompt') || '').trim();
  const mode = form.get('mode');
  const id = form.get('id');
  const ratio = form.get('ratio');
  const reference = form.get('reference');
  const resolution = form.get('resolution');
  const duration = form.get('duration');
  if (typeof id !== 'string' || !uuid.test(id) || !['image', 'video'].includes(mode) ||
      !prompt || prompt.length > (mode === 'video' ? 1000 : 5000) || !ratios.includes(ratio) ||
      (mode === 'image' && !['1K', '2K', '4K'].includes(resolution)) ||
      (mode === 'video' && !['5', '10'].includes(duration))) {
    throw new StudioError(400, 'Check your prompt and generation settings.');
  }
  if (reference !== null) {
    if (!(reference instanceof File) || !reference.size || reference.size > imageLimit || !Object.hasOwn(imageTypes, reference.type)) {
      throw new StudioError(400, 'Upload a JPEG, PNG or WebP reference image up to 10 MB.');
    }
    const bytes = new Uint8Array(await reference.slice(0, 12).arrayBuffer());
    if (!imageTypes[reference.type].every((byte, index) => bytes[index] === byte) ||
        (reference.type === 'image/webp' && String.fromCharCode(...bytes.slice(8, 12)) !== 'WEBP')) {
      throw new StudioError(400, 'The reference file does not match its image type.');
    }
  }
  return { id, mode, prompt, ratio, resolution, duration, sound: form.get('sound') === 'true', reference };
}

async function submit(request, user) {
  requireLimit(`submit-requests:${user.id}`, 12, 60_000);
  const key = requireKey(user);
  const settings = await readGeneration(request);
  const { id, mode, prompt, reference } = settings;
  const existing = ownedJob(user.id, id);
  if (existing) return json({ job: present(existing, user) });

  const inserted = store().prepare(`
    INSERT OR IGNORE INTO jobs (user_id, id, key_id, mode, prompt, state, created)
    SELECT ?, ?, ?, ?, ?, 'submitting', ?
    WHERE (SELECT COUNT(*) FROM jobs WHERE user_id = ? AND key_id = ? AND
      ((state = 'submitting' AND created > ?) OR (state IN ('queued', 'generating') AND created > ?))) < 5
  `).run(user.id, id, user.key_id, mode, prompt, Date.now(), user.id, user.key_id,
    Date.now() - 120_000, Date.now() - 2 * 60 * 60_000);
  if (!inserted.changes) {
    const concurrent = ownedJob(user.id, id);
    if (concurrent) return json({ job: present(concurrent, user) });
    throw new StudioError(429, 'Wait for a pending generation to finish before starting another.');
  }
  let creating = false;
  try {
    const url = reference ? await uploadReference(key, user.id, id, reference) : null;
    creating = true;
    const providerId = await createTask(key, modelInput(settings, url));
    store().prepare("UPDATE jobs SET provider_id = ?, state = 'queued', next_poll = ? WHERE user_id = ? AND id = ?")
      .run(providerId, Date.now() + 4000, user.id, id);
  } catch (error) {
    const uncertain = creating && (!(error instanceof ProviderError) || error.code >= 500);
    const detail = uncertain ? 'Kie.ai submission could not be confirmed. Check your Kie.ai logs before trying again.'
      : error instanceof ProviderError ? error.message : 'The reference upload could not be completed.';
    store().prepare("UPDATE jobs SET state = 'failed', message = ? WHERE user_id = ? AND id = ?")
      .run(detail, user.id, id);
  }
  return json({ job: present(ownedJob(user.id, id), user) });
}

async function refresh(request, user) {
  requireLimit(`refresh:${user.id}`, 30, 60_000);
  const { id } = await readBody(request, 1024, 'json') || {};
  if (typeof id !== 'string' || !uuid.test(id)) throw new StudioError(400, 'Invalid job ID.');
  const job = ownedJob(user.id, id);
  if (!job) throw new StudioError(404, 'Job not found.');
  if (!['queued', 'generating'].includes(present(job, user).state)) return json({ job: present(job, user) });
  await pollJob(user.id, id, job.provider_id, requireKey(user));
  return json({ job: present(ownedJob(user.id, id), user) });
}

async function handle(request, context, write) {
  try {
    if (process.env.KIE_STUDIO_ONLY !== '1') return json({ error: 'Not found.' }, 404);
    assertConfigured();
    const archiving = archiveEnabled();
    const { action } = await context.params;
    if (!write && action === 'health') return json({ status: 'ok' });
    if (write && request.headers.get('origin') !== process.env.STUDIO_ORIGIN) {
      throw new StudioError(403, 'Request origin is not allowed.');
    }
    if (write && ['register', 'login'].includes(action)) return await authenticate(request, action === 'register');
    if (write && action === 'logout') {
      const response = json({ ok: true });
      signOut(request, response);
      return response;
    }
    const user = sessionUser(request);
    if (action === 'session' && !write) {
      return json({ user: user ? { email: user.email, hasKey: Boolean(user.api_key) } : null,
        registrationOpen: Boolean(process.env.STUDIO_INVITE_CODE), archiving });
    }
    if (!user) throw new StudioError(401, 'Sign in to continue.');
    if (!write && action === 'jobs') return json(jobs(user, request.nextUrl.searchParams.get('before')));
    if (!write && action === 'media') {
      const id = request.nextUrl.searchParams.get('id') || '';
      const index = request.nextUrl.searchParams.get('index') || '';
      if (!archiving || !uuid.test(id) || !/^\d{1,4}$/.test(index) || !archivedIndexes(user.id, id).has(Number(index))) {
        throw new StudioError(404, 'Archived media not found.');
      }
      return new NextResponse(null, { status: 302, headers: {
        Location: await archiveLink(user.id, id, Number(index)),
        'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer',
      } });
    }
    if (!write && action === 'balance') {
      requireLimit(`balance:${user.id}`, 10, 60_000);
      return json({ credits: await getCredits(requireKey(user)) });
    }
    if (write && action === 'submit') return await submit(request, user);
    if (write && action === 'refresh') return await refresh(request, user);
    if (write && action === 'key') {
      requireLimit(`key:${user.id}`, 6, 60_000);
      const input = await readBody(request, 4096, 'json');
      if (input?.key === null) {
        store().prepare('UPDATE users SET api_key = NULL, key_id = NULL WHERE id = ?').run(user.id);
        return json({ hasKey: false });
      }
      const key = typeof input?.key === 'string' ? input.key.trim() : '';
      if (!/^[\x21-\x7e]{8,512}$/.test(key)) throw new StudioError(400, 'Enter a valid Kie.ai API key.');
      const credits = await getCredits(key);
      saveKey(user, key);
      return json({ hasKey: true, credits });
    }
    return json({ error: 'Not found.' }, 404);
  } catch (error) {
    if (error instanceof StudioError) return json({ error: error.message }, error.status);
    if (error instanceof ProviderError) return json({ error: error.message }, error.code);
    console.error('Kie.ai Studio request failed', error?.code || error?.name || 'Error');
    return json({ error: 'The studio is temporarily unavailable.' }, 503);
  }
}

export const GET = (request, context) => handle(request, context, false);
export const POST = (request, context) => handle(request, context, true);
