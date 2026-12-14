import { writeFile } from 'node:fs/promises';
import { Session } from 'node:inspector/promises';

/**
 * Optional CPU profile of the running service, used once to locate
 * bottleneck 1 (scripts/profile-scoring.mjs). Off unless CPU_PROFILE_SECONDS
 * is set. Uses the built-in inspector; writes a .cpuprofile file that Chrome
 * DevTools or VS Code can open.
 */
export async function maybeProfileCpu(seconds: number, outFile: string, log: (msg: string) => void): Promise<void> {
  if (!(seconds > 0) || !outFile) return;
  const session = new Session();
  session.connect();
  await session.post('Profiler.enable');
  await session.post('Profiler.setSamplingInterval', { interval: 1000 }); // microseconds
  await session.post('Profiler.start');
  log(`cpu profile started for ${seconds}s`);
  setTimeout(() => {
    void (async () => {
      const { profile } = await session.post('Profiler.stop');
      await writeFile(outFile, JSON.stringify(profile));
      session.disconnect();
      log(`cpu profile written to ${outFile}`);
    })();
  }, seconds * 1000).unref();
}
