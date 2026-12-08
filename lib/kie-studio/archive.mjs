import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { Readable } from 'node:stream';
import { store } from './store.mjs';

export const archiveWindow = 14 * 86_400_000;
const partSize = 5 * 1024 * 1024;
const byteLimit = 200 * 1024 * 1024;
const allowedHosts = new Set([
  'tempfile.aiquickdraw.com', 'static.aiquickdraw.com', 'file.aiquickdraw.com',
  'tempfile.redpandaai.co', 'cdn.kie.ai', 'files.kie.ai',
]);
let connection;

export function archiveConfig(env = process.env) {
  const { STUDIO_R2_ACCOUNT_ID: accountId, STUDIO_R2_BUCKET: bucket,
    STUDIO_R2_ACCESS_KEY_ID: accessKeyId, STUDIO_R2_SECRET_ACCESS_KEY: secretAccessKey,
    STUDIO_R2_JURISDICTION: jurisdiction, STUDIO_R2_REQUIRED: required } = env;
  if (![accountId, bucket, accessKeyId, secretAccessKey, jurisdiction].some(Boolean) && required !== '1') return null;
  if (!/^[a-f0-9]{32}$/i.test(accountId || '') ||
      !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket || '') ||
      !accessKeyId || !secretAccessKey || ![undefined, '', 'eu', 'us', 'fedramp'].includes(jurisdiction)) {
    throw new Error('R2 archive configuration is incomplete or invalid.');
  }
  const scope = jurisdiction ? `.${jurisdiction}` : '';
  return { bucket, endpoint: `https://${accountId}${scope}.r2.cloudflarestorage.com`, credentials: { accessKeyId, secretAccessKey } };
}

export function archiveEnabled() {
  return Boolean(archiveConfig());
}

function r2() {
  if (connection) return connection;
  const config = archiveConfig();
  if (!config) throw new Error('R2 archiving is unavailable.');
  const { bucket, endpoint, credentials } = config;
  const client = new S3Client({
    endpoint, credentials, region: 'auto', forcePathStyle: true,
    requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED',
    maxAttempts: 2,
  });
  connection = { client, bucket };
  return connection;
}

export function sourceUrl(raw, extraHosts = process.env.STUDIO_R2_SOURCE_HOSTS || '') {
  const url = new URL(raw);
  if (url.protocol !== 'https:' || url.port || url.username || url.password || url.hash ||
      !(allowedHosts.has(url.hostname) || extraHosts.split(',').map((host) => host.trim()).includes(url.hostname))) {
    throw new Error('Kie.ai returned an unrecognized media host.');
  }
  return url;
}

async function mediaResponse(raw, signal) {
  let current = sourceUrl(raw);
  for (let count = 0; count < 4; count++) {
    const response = await fetch(current, { redirect: 'manual', cache: 'no-store', signal });
    if (response.ok && response.body && response.status === 200) {
      if (Number(response.headers.get('content-length')) <= byteLimit) return response;
      await response.body.cancel();
      throw new Error('Generated file exceeds the archive size limit.');
    }
    await response.body?.cancel();
    const target = response.headers.get('location');
    if ([301, 302, 303, 307, 308].includes(response.status) && target) {
      current = sourceUrl(new URL(target, current).href);
      continue;
    }
    throw new Error('Kie.ai media could not be downloaded.');
  }
  throw new Error('Too many redirects while reading Kie.ai media.');
}

export function mediaType(bytes, mode) {
  const starts = (...signature) => signature.every((byte, i) => bytes[i] === byte);
  const text = (start, end) => bytes.toString('ascii', start, end);
  if (mode === 'image') {
    if (starts(137, 80, 78, 71, 13, 10, 26, 10)) return 'image/png';
    if (starts(255, 216, 255)) return 'image/jpeg';
    if (text(0, 4) === 'RIFF' && text(8, 12) === 'WEBP') return 'image/webp';
  }
  if (mode === 'video') {
    if (text(4, 8) === 'ftyp') return 'video/mp4';
    if (starts(26, 69, 223, 163)) return 'video/webm';
  }
  throw new Error('Generated file does not match a supported media format.');
}

export function archiveKey(userId, jobId, index) {
  return `team-studio/${userId}/${jobId}/${index}`;
}

async function saveAsset(asset) {
  const { client, bucket } = r2();
  const aborter = new AbortController();
  const timeout = setTimeout(() => aborter.abort(), 90_000);
  let input;
  try {
    const response = await mediaResponse(asset.source, aborter.signal);
    input = Readable.fromWeb(response.body, { signal: aborter.signal });
    const iterator = input.iterator({ destroyOnReturn: false });
    const initial = [];
    let size = 0;
    while (size < 12) {
      const next = await iterator.next();
      if (next.done) break;
      initial.push(next.value);
      size += next.value.length;
    }
    if (size > byteLimit) throw new Error('Generated file exceeds the archive size limit.');
    const type = mediaType(Buffer.concat(initial, size), asset.mode);
    async function* media() {
      yield* initial;
      for await (const chunk of { [Symbol.asyncIterator]: () => iterator }) {
        size += chunk.length;
        if (size > byteLimit) throw new Error('Generated file exceeds the archive size limit.');
        yield chunk;
      }
    }
    const upload = new Upload({
      client, queueSize: 1, partSize, abortController: aborter,
      params: {
        Bucket: bucket, Key: archiveKey(asset.user_id, asset.job_id, asset.asset_index),
        Body: Readable.from(media(), { objectMode: false }), ContentType: type,
        CacheControl: 'private, max-age=300',
      },
    });
    await upload.done();
  } finally {
    clearTimeout(timeout);
    input?.destroy();
  }
}

export function archivedIndexes(userId, jobId) {
  return new Set(store().prepare(`
    SELECT asset_index FROM job_assets WHERE user_id = ? AND job_id = ? AND archived_at IS NOT NULL
  `).all(userId, jobId).map(({ asset_index }) => asset_index));
}

export async function archiveLink(userId, jobId, index) {
  const { client, bucket } = r2();
  return getSignedUrl(client, new GetObjectCommand({ Bucket: bucket, Key: archiveKey(userId, jobId, index) }), { expiresIn: 300 });
}

export async function archiveNext(save = saveAsset) {
  const now = Date.now();
  const db = store();
  db.prepare(`
    INSERT OR IGNORE INTO job_assets (user_id, job_id, asset_index, source)
    SELECT jobs.user_id, jobs.id, output.key, output.value
    FROM jobs CROSS JOIN json_each(jobs.outputs) AS output
    LEFT JOIN job_assets a ON a.user_id = jobs.user_id AND a.job_id = jobs.id AND a.asset_index = output.key
    WHERE jobs.state = 'completed' AND jobs.created > ? AND output.type = 'text' AND a.job_id IS NULL
    LIMIT 100
  `).run(now - archiveWindow);
  const asset = db.prepare(`
    UPDATE job_assets SET next_attempt = ?, attempts = attempts + 1
    WHERE (user_id, job_id, asset_index) = (
      SELECT a.user_id, a.job_id, a.asset_index FROM job_assets a
      JOIN jobs j ON j.user_id = a.user_id AND j.id = a.job_id
      WHERE a.archived_at IS NULL AND a.next_attempt <= ? AND j.created > ?
      ORDER BY a.next_attempt, j.created LIMIT 1
    )
    RETURNING *, (SELECT mode FROM jobs WHERE user_id = job_assets.user_id AND id = job_assets.job_id) AS mode
  `).get(now + 120_000, now, now - archiveWindow);
  if (!asset) return;
  try {
    await save(asset);
    db.prepare(`
      UPDATE job_assets SET archived_at = ?, source = ''
      WHERE user_id = ? AND job_id = ? AND asset_index = ?
    `).run(Date.now(), asset.user_id, asset.job_id, asset.asset_index);
  } catch (error) {
    console.warn('Kie.ai archive transfer failed', error?.name || 'Error');
    const delay = Math.min(30_000 * 2 ** Math.min(asset.attempts - 1, 7), 3_600_000);
    db.prepare('UPDATE job_assets SET next_attempt = ? WHERE user_id = ? AND job_id = ? AND asset_index = ?')
      .run(Date.now() + delay, asset.user_id, asset.job_id, asset.asset_index);
  }
}
