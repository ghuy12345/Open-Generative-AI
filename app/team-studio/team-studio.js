'use client';

import { useEffect, useRef, useState } from 'react';
import styles from './team-studio.module.css';

const api = '/api/team-studio/';
const active = new Set(['queued', 'generating']);
const stateLabels = {
  submitting: 'Submitting', queued: 'In queue', generating: 'Generating',
  completed: 'Complete', failed: 'Failed', paused: 'Key disconnected',
};

async function call(action, body) {
  const options = body === undefined ? {} : body instanceof FormData
    ? { method: 'POST', body }
    : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
  const response = await fetch(api + action, { ...options, cache: 'no-store' });
  let data;
  try {
    data = await response.json();
  } catch {
    throw new Error('The studio did not return a response. Try again.');
  }
  if (!response.ok) {
    const error = new Error(data.error || 'The request failed.');
    error.status = response.status;
    throw error;
  }
  return data;
}

function Auth({ onLogin, registrationOpen }) {
  const [register, setRegister] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function submit(event) {
    event.preventDefault();
    const form = Object.fromEntries(new FormData(event.currentTarget));
    setBusy(true);
    setError('');
    try {
      onLogin(await call(register ? 'register' : 'login', form));
    } catch (failure) {
      setError(failure.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className={styles.auth}>
      <section className={styles.panel}>
        <p className={styles.brand}>Open Generative AI</p>
        <h1>{register ? 'Join Team Studio' : 'Team Studio'}</h1>
        <p className={styles.muted}>Create images and videos using your own Kie.ai credits.</p>
        <form className={styles.stack} onSubmit={submit}>
          <label>Email<input name="email" type="email" autoComplete="email" maxLength={254} required /></label>
          <label>Password<input name="password" type="password" minLength={12} maxLength={256}
            autoComplete={register ? 'new-password' : 'current-password'} required /></label>
          {register && <label>Invitation code<input name="invite" type="password" autoComplete="off" required /></label>}
          <button className={styles.primary} disabled={busy}>{busy ? 'Please wait…' : register ? 'Create account' : 'Sign in'}</button>
        </form>
        {error && <p className={styles.error} role="alert">{error}</p>}
        {registrationOpen && <button type="button" className={styles.textButton} onClick={() => {
          setRegister(!register);
          setError('');
        }} disabled={busy}>{register ? 'Back to sign in' : 'Create an account with an invite'}</button>}
      </section>
    </main>
  );
}

function KeySettings({ hasKey, onChange }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function update(key, form) {
    setBusy(true);
    setError('');
    try {
      const data = await call('key', { key });
      form?.reset();
      onChange(data);
    } catch (failure) {
      setError(failure.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className={styles.panel} aria-labelledby="key-settings">
      <h2 id="key-settings">{hasKey ? 'Kie.ai key connected' : 'Connect your Kie.ai key'}</h2>
      <p className={styles.muted}>Generations use credits from your Kie.ai account.</p>
      <form className={styles.stack} onSubmit={(event) => {
        event.preventDefault();
        const form = event.currentTarget;
        void update(new FormData(form).get('key'), form);
      }}>
        <label>Kie.ai API key<input name="key" type="password" autoComplete="off" placeholder="Enter your API key" required maxLength={512} /></label>
        <button className={styles.primary} disabled={busy}>{busy ? 'Checking key…' : hasKey ? 'Replace key' : 'Connect key'}</button>
      </form>
      {hasKey && <button className={styles.textButton} type="button" disabled={busy} onClick={() => update(null)}>Disconnect key</button>}
      <a className={styles.external} href="https://kie.ai/api-key" target="_blank" rel="noreferrer">Manage keys on Kie.ai ↗</a>
      {error && <p className={styles.error} role="alert">{error}</p>}
    </section>
  );
}

function Composer({ enabled, onJob }) {
  const [mode, setMode] = useState('image');
  const [reference, setReference] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const inFlight = useRef(null);
  const previousPayload = useRef(null);

  async function submit(event) {
    event.preventDefault();
    if (inFlight.current) return;
    const data = new FormData(event.currentTarget);
    const file = data.get('reference');
    if (!file?.size) data.delete('reference');
    if (file?.size > 10 * 1024 * 1024) {
      setError('Use a reference image up to 10 MB.');
      return;
    }
    data.set('mode', mode);
    const fingerprint = JSON.stringify([...data].map(([key, value]) => [
      key, typeof value === 'string' ? value : [value.name, value.size, value.lastModified, value.type],
    ]));
    const id = previousPayload.current?.fingerprint === fingerprint ? previousPayload.current.id : crypto.randomUUID();
    previousPayload.current = { fingerprint, id };
    data.set('id', id);
    setBusy(true);
    setError('');
    inFlight.current = id;
    try {
      const { job } = await call('submit', data);
      previousPayload.current = null;
      onJob(job);
    } catch (failure) {
      setError(failure.message);
    } finally {
      inFlight.current = null;
      setBusy(false);
    }
  }

  return (
    <section className={styles.panel} aria-labelledby="create">
      <h2 id="create">Create</h2>
      <div className={styles.modes} aria-label="Media type">
        {[['image', 'Image'], ['video', 'Video']].map(([value, label]) => (
          <button type="button" key={value} aria-pressed={mode === value} disabled={busy} onClick={() => setMode(value)}>{label}</button>
        ))}
      </div>
      <p className={styles.model}>{mode === 'image' ? 'Nano Banana 2' : 'Kling 2.6'}</p>
      <form className={styles.stack} onSubmit={submit}>
        <label>Prompt<textarea name="prompt" placeholder={mode === 'image' ? 'Describe the image you want to create' : 'Describe the scene and motion'}
          required rows={5} maxLength={mode === 'image' ? 5000 : 1000} /></label>
        <div className={styles.controls}>
          {mode === 'video' && reference ? <input type="hidden" name="ratio" value="16:9" /> : (
            <label>Aspect ratio<select name="ratio" key={mode} defaultValue={mode === 'image' ? '1:1' : '16:9'}>
              <option value="1:1">Square · 1:1</option><option value="16:9">Landscape · 16:9</option><option value="9:16">Portrait · 9:16</option>
            </select></label>
          )}
          {mode === 'image' ? <label>Resolution<select name="resolution" defaultValue="1K">
            <option>1K</option><option>2K</option><option>4K</option>
          </select></label> : <label>Duration<select name="duration" defaultValue="5">
            <option value="5">5 seconds</option><option value="10">10 seconds</option>
          </select></label>}
        </div>
        {mode === 'video' && <label className={styles.checkbox}><input name="sound" type="checkbox" value="true" /> Generate audio</label>}
        <label>Reference image <span className={styles.muted}>(optional)</span>
          <input type="file" name="reference" accept="image/jpeg,image/png,image/webp" onChange={(event) => setReference(Boolean(event.target.files.length))} />
        </label>
        <button className={styles.primary} disabled={!enabled || busy}>{busy ? 'Submitting…' : `Generate ${mode}`}</button>
        {!enabled && <p className={styles.muted}>Connect a Kie.ai key to generate.</p>}
        {error && <p className={styles.error} role="alert">{error}</p>}
      </form>
    </section>
  );
}

function History({ jobs, error, archiving, loadOlder, loadingOlder }) {
  return (
    <section className={styles.history} aria-labelledby="history">
      <div className={styles.historyHeading}>
        <h2 id="history">Your generations</h2>
        <p className={styles.muted}> {archiving ? 'Finished files are saved to your private archive.' : 'Kie.ai keeps generated files for 14 days. Save the ones you want to keep.'}</p>
      </div>
      {error && <p className={styles.error} role="status">{error}</p>}
      {!jobs.length && <div className={styles.empty}>Your images and videos will appear here.</div>}
      <div className={styles.gallery}>
        {jobs.map((job) => (
          <article className={styles.result} key={job.id}>
            <div className={styles.resultTop}><small>{job.mode === 'image' ? 'Nano Banana 2' : 'Kling 2.6'}</small>
              <span className={styles.status}>{stateLabels[job.state]}</span></div>
            <p className={styles.prompt}>{job.prompt}</p>
            {job.message && <p className={styles.muted}>{job.message}</p>}
            {job.archiveState === 'pending' && <p className={styles.muted}>Saving to your archive</p>}
            {job.archiveState === 'saved' && <p className={styles.muted}>Saved to your archive</p>}
            {job.archiveState === 'expired' && <p className={styles.muted}>The source file expired before it could be archived.</p>}
            {job.outputs.map((url) => (
              <div className={styles.asset} key={url}>
                {job.mode === 'video' ? <video src={url} controls playsInline preload="none" /> :
                  // Returned media is unoptimized so the host does not fetch third-party media.
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={url} alt="Generated image" loading="lazy" referrerPolicy="no-referrer" />}
                <a href={url} target="_blank" rel="noreferrer">Open file ↗</a>
              </div>
            ))}
          </article>
        ))}
      </div>
      {loadOlder && <button className={styles.textButton} type="button" disabled={loadingOlder} onClick={loadOlder}>
        {loadingOlder ? 'Loading…' : 'Load older generations'}
      </button>}
    </section>
  );
}

export default function TeamStudio() {
  const [session, setSession] = useState(null);
  const [jobs, setJobs] = useState([]);
  const [olderJobs, setOlderJobs] = useState([]);
  const [firstCursor, setFirstCursor] = useState(null);
  const [olderCursor, setOlderCursor] = useState(undefined);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [olderError, setOlderError] = useState('');
  const historyOwner = useRef(null);
  const [credits, setCredits] = useState(null);
  const [settings, setSettings] = useState(false);
  const [error, setError] = useState('');
  const [historyError, setHistoryError] = useState('');
  const user = session?.user;

  useEffect(() => {
    call('session').then((data) => {
      historyOwner.current = data.user?.email || null;
      setSession(data);
    }).catch((failure) => setError(failure.message));
  }, []);

  useEffect(() => {
    if (!user) return;
    let stopped = false;
    let timer;
    let cursor = 0;
    if (user.hasKey) {
      call('balance').then((data) => { if (!stopped) setCredits(data.credits); }).catch(() => {});
    }
    async function sync() {
      try {
        const { jobs: recent, nextCursor } = await call('jobs');
        if (stopped) return;
        setJobs(recent);
        setFirstCursor(nextCursor);
        const pending = recent.filter((job) => active.has(job.state));
        if (user.hasKey && pending.length) {
          const toRefresh = Array.from({ length: Math.min(3, pending.length) }, (_, index) => pending[(cursor + index) % pending.length]);
          cursor += toRefresh.length;
          const results = await Promise.all(toRefresh.map(({ id }) => call('refresh', { id })));
          if (stopped) return;
          const updated = new Map(results.map(({ job }) => [job.id, job]));
          setJobs((current) => current.map((job) => updated.get(job.id) || job));
          if (results.some(({ job }) => !active.has(job.state))) {
            call('balance').then((data) => { if (!stopped) setCredits(data.credits); }).catch(() => {});
          }
        }
        setHistoryError('');
      } catch (failure) {
        if (stopped) return;
        if (failure.status === 401) {
          historyOwner.current = null;
          setSession((current) => ({ ...current, user: null }));
        } else setHistoryError(failure.message);
      } finally {
        if (!stopped) timer = setTimeout(sync, 8500);
      }
    }
    void sync();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [user]);

  function login(nextUser) {
    historyOwner.current = nextUser.email;
    setJobs([]);
    setOlderJobs([]);
    setFirstCursor(null);
    setOlderCursor(undefined);
    setLoadingOlder(false);
    setOlderError('');
    setCredits(null);
    setSettings(!nextUser.hasKey);
    setError('');
    setHistoryError('');
    setSession((current) => ({ ...current, user: nextUser }));
  }

  async function logout() {
    try {
      await call('logout', {});
      historyOwner.current = null;
      setSession((current) => ({ ...current, user: null }));
      setJobs([]);
      setCredits(null);
      setError('');
    } catch (failure) {
      setError(failure.message);
    }
  }

  const historyCursor = olderCursor === undefined ? firstCursor : olderCursor;
  async function loadOlder() {
    const owner = historyOwner.current;
    setLoadingOlder(true);
    setOlderError('');
    try {
      const page = await call(`jobs?before=${encodeURIComponent(historyCursor)}`);
      if (owner !== historyOwner.current) return;
      const seen = new Map(jobs.map((job) => [job.id, job]));
      setOlderJobs((previous) => [...new Map([...seen, ...previous.map((job) => [job.id, job]),
        ...page.jobs.map((job) => [job.id, job])]).values()]);
      setOlderCursor(page.nextCursor);
    } catch (failure) {
      if (owner === historyOwner.current) setOlderError(failure.message);
    } finally {
      if (owner === historyOwner.current) setLoadingOlder(false);
    }
  }

  if (!session) return <main className={styles.auth}><p role="status">{error || 'Loading Team Studio…'}</p></main>;
  if (!user) return <Auth registrationOpen={session.registrationOpen} onLogin={login} />;

  return (
    <main className={styles.studio}>
      <header className={styles.header}>
        <div><p className={styles.brand}>Open Generative AI</p><h1>Team Studio</h1></div>
        <div className={styles.account}>
          {credits !== null && user.hasKey && <span>{new Intl.NumberFormat().format(credits)} Kie.ai credits</span>}
          <button type="button" onClick={() => setSettings(!settings)} aria-expanded={settings}>API key</button>
          <button type="button" onClick={logout} aria-label={`Sign out of ${user.email}`}>Sign out</button>
        </div>
      </header>
      {error && <p className={styles.error} role="alert">{error}</p>}
      <div className={styles.layout}>
        <div className={styles.rail}>
          {(settings || !user.hasKey) && <KeySettings hasKey={user.hasKey} onChange={(data) => {
            setCredits(data.credits ?? null);
            setSession((current) => ({ ...current, user: { ...current.user, hasKey: data.hasKey } }));
            if (data.hasKey) setSettings(false);
          }} />}
          <Composer enabled={user.hasKey} onJob={(job) => setJobs((current) => [job, ...current.filter((item) => item.id !== job.id)])} />
        </div>
        <History jobs={[...new Map([...olderJobs, ...jobs].map((job) => [job.id, job])).values()]
          .sort((a, b) => b.created - a.created || b.id.localeCompare(a.id))}
          error={olderError || historyError} archiving={session.archiving}
          loadOlder={historyCursor ? loadOlder : null} loadingOlder={loadingOlder} />
      </div>
    </main>
  );
}
