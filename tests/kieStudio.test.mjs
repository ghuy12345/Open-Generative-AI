import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createUser, passwordHash, passwordMatches, readKey, saveKey, store, withinLimit } from '../lib/kie-studio/store.mjs';
import { createTask, getCredits, modelInput, taskStatus } from '../lib/kie-studio/provider.mjs';

test('Kie.ai payloads distinguish text, image reference, and video reference modes', () => {
  const settings = { mode: 'image', prompt: 'A blue vase', ratio: '1:1', resolution: '1K', duration: '5', sound: false };
  const reference = 'https://cdn.example.com/vase.png';
  assert.deepEqual(modelInput(settings, null), {
    model: 'nano-banana-2',
    input: { prompt: 'A blue vase', image_input: [], aspect_ratio: '1:1', resolution: '1K', output_format: 'png' },
  });
  assert.deepEqual(modelInput(settings, reference).input.image_input, [reference]);
  assert.deepEqual(modelInput({ ...settings, mode: 'video' }, reference), {
    model: 'kling-2.6/image-to-video',
    input: { prompt: 'A blue vase', image_urls: [reference], duration: '5', sound: false },
  });
  assert.equal(modelInput({ ...settings, mode: 'video' }, null).model, 'kling-2.6/text-to-video');
});

test('Kie.ai transport handles app-level errors and filters result URLs', async (t) => {
  const mock = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(options.headers.Authorization, 'Bearer test-key');
    if (url.endsWith('/chat/credit')) return Response.json({ code: 401 });
    if (url.endsWith('/jobs/createTask')) return Response.json({ code: 200, data: { taskId: 'job' } });
    return Response.json({ code: 200, data: {
      taskId: 'job', state: 'success',
      resultJson: JSON.stringify({ resultUrls: ['javascript:alert(1)', 'https://cdn.example.com/result.png'] }),
    } });
  });
  await assert.rejects(getCredits('test-key'), { code: 401 });
  assert.equal(await createTask('test-key', {}), 'job');
  assert.deepEqual(await taskStatus('test-key', 'job'), {
    state: 'completed', outputs: ['https://cdn.example.com/result.png'], message: null,
  });
  assert.equal(mock.mock.callCount(), 3);
});

test('accounts encrypt keys per user and enforce atomic rate limits', async (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'kie-studio-test-'));
  process.env.STUDIO_DATA_DIR = folder;
  process.env.STUDIO_ENCRYPTION_KEY = randomBytes(32).toString('hex');
  t.after(() => {
    store().close();
    rmSync(folder, { recursive: true, force: true });
  });
  const password = 'Test password 12345';
  const digest = await passwordHash(password);
  assert.notEqual(digest, password);
  assert.equal(await passwordMatches(password, digest), true);
  assert.equal(await passwordMatches('A different password', digest), false);
  const alice = createUser('alice@example.com', digest);
  const bob = createUser('bob@example.com', digest);
  assert.equal(createUser('alice@example.com', digest), null);
  saveKey(alice, 'test-key-for-alice');
  saveKey(bob, 'test-key-for-bob');
  const lookup = store().prepare('SELECT * FROM users WHERE id = ?');
  const a = lookup.get(alice.id);
  const b = lookup.get(bob.id);
  assert.notEqual(a.api_key, 'test-key-for-alice');
  assert.equal(readKey(a), 'test-key-for-alice');
  assert.equal(readKey(b), 'test-key-for-bob');
  assert.throws(() => readKey({ ...a, id: bob.id }));
  assert.equal(withinLimit('alice', 1, 60_000), true);
  assert.equal(withinLimit('alice', 1, 60_000), false);
  assert.equal(withinLimit('bob', 1, 60_000), true);
});
