import { execFile } from 'node:child_process';
import { promisify, parseEnv } from 'node:util';
import { readFile, stat } from 'node:fs/promises';
import { hash, requireThat, ProvisioningError } from '../workflow.mjs';
import { secretFile } from '../postgres.mjs';

const exec = promisify(execFile);
export async function run(program, args, options = {}) {
  try {
    const { input, ...rest } = options;
    const pending = exec(program, args, { timeout: 60000, maxBuffer: 16 << 20, ...rest });
    pending.child.stdin.on('error', () => {}); // early CLI refusal is reported by execFile, without an unhandled EPIPE
    pending.child.stdin.end(input);
    return (await pending).stdout.toString();
  }
  catch { throw new ProvisioningError('EXISTING_SERVICE_COMMAND_UNRESOLVED'); }
}
export async function runBytes(program, args, options = {}) {
  try { return (await exec(program, args, { timeout: 60000, maxBuffer: 16 << 20, ...options, encoding: 'buffer' })).stdout; }
  catch { throw new ProvisioningError('EXISTING_SERVICE_COMMAND_UNRESOLVED'); }
}
export const readJson = async file => JSON.parse(await secretFile(file));
export const readEnvironment = async file => parseEnv(await secretFile(file));
export async function exists(file) { try { await stat(file); return true; } catch (e) { if (e.code === 'ENOENT') return false; throw e; } }
export const receipt = (m, evidence) => ({ status: 'MATCH', installationId: m.installationId, ownerId: m.ownerId, projectId: m.projectId,
  sourceSha: m.sourceSha, authorityExpanded: false, newSpending: false, historyPreserved: true, evidence });
export function withinWindow(value, ceiling) {
  requireThat(Number.isFinite(Date.parse(value)) && Date.parse(value) > Date.now() && Date.parse(value) <= Date.parse(ceiling), 'EXISTING_AUTHORITY_WINDOW_REQUIRED');
}
export async function http(url, options = {}) {
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(15000), ...options });
  requireThat(response.ok, 'SERVICE_HTTP_READBACK_REQUIRED');
  return response.json();
}
export async function verifySource(repository, expectedSha) {
  requireThat((await run('git', ['-C', repository, 'rev-parse', 'HEAD'])).trim() === expectedSha, 'SERVICE_SOURCE_PIN_MISMATCH');
  requireThat(!(await run('git', ['-C', repository, 'status', '--porcelain', '--untracked-files=no'])).trim(), 'SERVICE_SOURCE_NOT_CLEAN');
}

/** Preserve the exact shared JSON shape, including array or nested installations maps. Never take another installation as a template. */
export function mapEntry(map, key) {
  if (Array.isArray(map)) return map.find(e => e.installationId === key);
  requireThat(map && typeof map === 'object', 'SHARED_MAP_SHAPE_REQUIRED');
  return map.installations ? map.installations[key] : map[key];
}
export function mergeEntry(map, key, value) {
  if (Array.isArray(map)) {
    requireThat(value.installationId === key && map.filter(e => e.installationId === key).length <= 1, 'SHARED_MAP_KEY_MISMATCH');
    return [...map.filter(e => e.installationId !== key), value];
  }
  requireThat(map && typeof map === 'object', 'SHARED_MAP_SHAPE_REQUIRED');
  if (map.installations) return { ...map, installations: { ...map.installations, [key]: value } };
  return { ...map, [key]: value };
}
export async function mergeSharedEntry(client, variable, key, value) {
  const before = await client.envGet(variable);
  const current = mapEntry(before, key);
  if (hash(current ?? null) === hash(value)) return;
  // Only one owner may write; still detect a writer that did not honor the common lock.
  requireThat(hash(await client.envGet(variable)) === hash(before), 'SHARED_MAP_CONCURRENT_CHANGE');
  const next = mergeEntry(before, key, value);
  await client.envSet(variable, next);
  requireThat(hash(await client.envGet(variable)) === hash(next), 'SHARED_MAP_READBACK_REQUIRED');
}
