import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { archiveConfig, archiveKey, archiveLink, archiveNext, archivedIndexes, archiveWindow, mediaType, sourceUrl } from '../lib/kie-studio/archive.mjs';
import { createUser, store } from '../lib/kie-studio/store.mjs';

test('R2 requires complete credentials when the archive is enabled', () => {
  assert.equal(archiveConfig({}), null);
  assert.throws(() => archiveConfig({ STUDIO_R2_REQUIRED: '1' }));
  const config = archiveConfig({
    STUDIO_R2_ACCOUNT_ID: 'a'.repeat(32), STUDIO_R2_BUCKET: 'team-studio', STUDIO_R2_JURISDICTION: 'eu',
    STUDIO_R2_ACCESS_KEY_ID: 'key', STUDIO_R2_SECRET_ACCESS_KEY: 'secret',
  });
  assert.equal(config.endpoint, `https://${'a'.repeat(32)}.eu.r2.cloudflarestorage.com`);
});

test('archival accepts only configured HTTPS media hosts and expected file signatures', () => {
  assert.equal(sourceUrl('https://tempfile.aiquickdraw.com/p/image.png').hostname, 'tempfile.aiquickdraw.com');
  assert.throws(() => sourceUrl('https://tempfile.aiquickdraw.com.attacker.example/image.png'));
  assert.throws(() => sourceUrl('https://tempfile.aiquickdraw.com:444/image.png'));
  assert.throws(() => sourceUrl('http://tempfile.aiquickdraw.com/image.png'));
  assert.equal(mediaType(Buffer.from('89504e470d0a1a0a', 'hex'), 'image'), 'image/png');
  assert.equal(mediaType(Buffer.from('0000001866747970', 'hex'), 'video'), 'video/mp4');
  assert.throws(() => mediaType(Buffer.from('<svg></svg>'), 'image'));
});

test('archive records are durable, account scoped, retryable and produce short-lived links', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'kie-r2-test-'));
  Object.assign(process.env, {
    STUDIO_DATA_DIR: directory, STUDIO_R2_ACCOUNT_ID: '1'.repeat(32), STUDIO_R2_BUCKET: 'team-studio',
    STUDIO_R2_ACCESS_KEY_ID: 'test-r2-key', STUDIO_R2_SECRET_ACCESS_KEY: 'test-r2-secret',
  });
  t.after(() => {
    store().close();
    rmSync(directory, { recursive: true, force: true });
  });

  const alice = createUser('alice@example.com', 'unused');
  const bob = createUser('bob@example.com', 'unused');
  const insert = store().prepare(`
    INSERT INTO jobs (user_id, id, key_id, mode, prompt, state, created, outputs)
    VALUES (?, ?, 'key', 'image', 'Test', 'completed', ?, ?)
  `);
  const urls = JSON.stringify(['https://tempfile.aiquickdraw.com/p/photo.png']);
  insert.run(alice.id, 'job-1', Date.now(), urls);
  insert.run(bob.id, 'job-1', Date.now() - archiveWindow - 1000, urls);

  t.mock.method(console, 'warn', () => {});
  await archiveNext(async () => { throw new Error('Temporary R2 failure'); });
  const pending = store().prepare('SELECT * FROM job_assets').all();
  assert.equal(pending.length, 1);
  assert.ok(pending[0].next_attempt > Date.now());
  assert.equal(pending[0].archived_at, null);

  store().prepare('UPDATE job_assets SET next_attempt = 0').run();
  const transfer = t.mock.fn(async (asset) => {
    assert.equal(asset.user_id, alice.id);
    assert.equal(asset.mode, 'image');
  });
  await archiveNext(transfer);
  await archiveNext(transfer);
  assert.equal(transfer.mock.callCount(), 1);
  assert.deepEqual([...archivedIndexes(alice.id, 'job-1')], [0]);
  assert.deepEqual([...archivedIndexes(bob.id, 'job-1')], []);

  const url = new URL(await archiveLink(alice.id, 'job-1', 0));
  assert.equal(url.hostname, `${'1'.repeat(32)}.r2.cloudflarestorage.com`);
  assert.equal(url.pathname, `/team-studio/${archiveKey(alice.id, 'job-1', 0)}`);
  assert.equal(url.searchParams.get('X-Amz-Expires'), '300');
  assert.ok(!url.href.includes('test-r2-secret'));
});
