export class ProviderError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const api = 'https://api.kie.ai/api/v1';
const messages = {
  401: 'Kie.ai rejected this API key.',
  402: 'Your Kie.ai account has insufficient credits.',
  403: 'Your Kie.ai key does not have access to this operation.',
  422: 'Kie.ai rejected the request or could not find the task.',
  429: 'Your Kie.ai account is temporarily rate limited.',
};

async function request(url, key, options = {}) {
  let response;
  let body;
  try {
    response = await fetch(url, {
      ...options, cache: 'no-store', redirect: 'error',
      headers: { ...options.headers, Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(25_000),
    });
    body = await response.json();
  } catch {
    if (response && messages[response.status]) {
      throw new ProviderError(response.status, messages[response.status]);
    }
    throw new ProviderError(503, 'Kie.ai did not return a usable response.');
  }
  if (!response.ok || body?.code !== 200) {
    const code = response.ok ? Number(body?.code) : response.status;
    throw new ProviderError(messages[code] ? code : 502, messages[code] || 'Kie.ai could not process the request.');
  }
  return body.data;
}

export async function getCredits(key) {
  const data = await request(`${api}/chat/credit`, key);
  if (!Number.isFinite(data)) throw new ProviderError(502, 'Kie.ai did not return a credit balance.');
  return data;
}

function httpsUrl(value) {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password) return url.href;
  } catch {
    return null;
  }
  return null;
}

export async function uploadReference(key, userId, jobId, file) {
  const data = new FormData();
  const suffix = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' }[file.type];
  const name = `${jobId}.${suffix}`;
  data.set('file', file, name);
  data.set('fileName', name);
  data.set('uploadPath', `studio-references/${userId}`);
  const result = await request('https://kieai.redpandaai.co/api/file-stream-upload', key, { method: 'POST', body: data });
  const url = httpsUrl(result?.downloadUrl);
  if (!url) throw new ProviderError(502, 'Kie.ai did not return a reference image URL.');
  return url;
}

export function modelInput({ mode, prompt, ratio, resolution, duration, sound }, reference) {
  if (mode === 'image') {
    return {
      model: 'nano-banana-2',
      input: { prompt, image_input: reference ? [reference] : [], aspect_ratio: ratio, resolution, output_format: 'png' },
    };
  }
  return {
    model: reference ? 'kling-2.6/image-to-video' : 'kling-2.6/text-to-video',
    input: reference ? { prompt, image_urls: [reference], duration, sound }
      : { prompt, aspect_ratio: ratio, duration, sound },
  };
}

export async function createTask(key, payload) {
  const data = await request(`${api}/jobs/createTask`, key, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  });
  if (typeof data?.taskId !== 'string' || !data.taskId) {
    throw new ProviderError(502, 'Kie.ai did not return a task ID.');
  }
  return data.taskId;
}

export async function taskStatus(key, id) {
  const data = await request(`${api}/jobs/recordInfo?taskId=${encodeURIComponent(id)}`, key);
  if (data?.taskId !== id) throw new ProviderError(502, 'Kie.ai did not return the requested task.');
  if (data.state === 'success') {
    let urls;
    try {
      urls = JSON.parse(data.resultJson).resultUrls;
    } catch {
      throw new ProviderError(502, 'The generated result is temporarily unavailable.');
    }
    const outputs = Array.isArray(urls) ? urls.map(httpsUrl).filter(Boolean) : [];
    if (!outputs.length) throw new ProviderError(502, 'Kie.ai has not returned downloadable results.');
    return { state: 'completed', outputs, message: null };
  }
  if (data.state === 'fail') {
    const detail = typeof data.failMsg === 'string' ? data.failMsg.replaceAll(key, '[redacted]').slice(0, 240) : '';
    return { state: 'failed', outputs: [], message: detail || 'Generation failed at Kie.ai.' };
  }
  return { state: data.state === 'generating' ? 'generating' : 'queued', outputs: [], message: null };
}
