import { mkdir, readFile, open, rename, unlink, lstat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { hostname } from 'node:os';
import { randomUUID } from 'node:crypto';
import { requireThat } from './workflow.mjs';

export async function privateJson(path, value) {
  const temporary = path + '.' + randomUUID() + '.tmp';
  const file = await open(temporary, 'wx', 0o600);
  try { await file.writeFile(JSON.stringify(value, null, 2) + '\n'); await file.sync(); }
  finally { await file.close(); }
  await rename(temporary, path);
}

/** Every installation uses the SAME lock directory as the owner's rollout entry point.
 * No automatic stale-lock takeover: PID reuse, remote hosts and UNKNOWN execution are not proof of quiescence. */
export function fileStore(directory, lockDirectory, installationId) {
  requireThat(/^[A-Za-z0-9_-]+$/.test(installationId), 'INVALID_INSTALLATION');
  const statePath = join(resolve(directory), installationId + '.json');
  const lockPath = join(resolve(lockDirectory), 'digital-worker-provisioning.lock');
  return {
    async read() {
      try { return JSON.parse(await readFile(statePath, 'utf8')); }
      catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    },
    async write(value) { await privateJson(statePath, value); },
    async lock(fn) {
      for (const dir of [directory, lockDirectory]) {
        await mkdir(dir, { recursive: true, mode: 0o700 });
        const s = await lstat(dir);
        requireThat(s.isDirectory() && !s.isSymbolicLink() && (s.mode & 0o077) === 0, 'PRIVATE_STATE_DIRECTORY_REQUIRED');
      }
      let file;
      try { file = await open(lockPath, 'wx', 0o600); }
      catch (error) { if (error.code === 'EEXIST') throw new Error('INTEGRATION_LOCK_HELD'); throw error; }
      try {
        await file.writeFile(JSON.stringify({ pid: process.pid, host: hostname(), nonce: randomUUID(), installationId, at: new Date().toISOString() }));
        await file.sync();
        return await fn();
      } finally { await file.close(); await unlink(lockPath); }
    },
  };
}
