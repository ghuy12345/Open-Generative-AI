export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs' && process.env.KIE_STUDIO_ONLY === '1' &&
      process.env.NEXT_PHASE !== 'phase-production-build') {
    const { archiveEnabled } = await import('./lib/kie-studio/archive.mjs');
    if (archiveEnabled()) {
      const { startArchiveWorkers } = await import('./lib/kie-studio/jobs.mjs');
      startArchiveWorkers();
    }
  }
}
