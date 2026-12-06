// Shared guards for the Tester 1 runtime-privilege scripts (MyEveBot #128 7461747820). No secret is read or written here.
// 1. Exact Tester 1 target, checked BEFORE any database connection: the applied provisioning manifest (its binding hash),
//    installation, project, origin, role, runtime role and app-database identity, then the credential URL's own identity.
// 2. Receipt protocol: the destination is checked and a 0600 pending record (preflight fingerprint + exact approved grant set
//    + expected post-commit fingerprint) is written exclusively BEFORE any grant. The final receipt replaces it after COMMIT.
// 3. Recovery is read-only: the current rights are compared with the pending record. It never grants and never retries.
import { accessSync, constants, existsSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { hash, requireThat } from '../workflow.mjs';
import { databaseIdentity } from '../postgres.mjs';

export const TESTER_1 = Object.freeze({
  installationId: 'tester-1', role: 'TESTER', projectId: 'prj_cx8tp5APwrmDddJ3E8EtVaDbivHW', origin: 'https://myeve-alpha-tester-1.vercel.app',
  runtimeRole: 'myeve_hosted_runtime_tester_1',
  manifestBinding: '5b3b3d43cde78e1ba8113d34f346b5720382536f20ce071ce2ec88066125e04a', // CONFIGURED #130 binding
  appDatabaseSha256: 'cade054e170ce1c162ccf93a6fce3249cca79b7f6b709fd2aae0657ae8896377', // hash(manifest.resources.appDatabase)
});
export const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** Throws unless `config` is exactly the applied Tester 1 manifest. Pure: no file, network or database access. */
export function verifyTester1Config(config, pins = TESTER_1) {
  const m = config?.manifest;
  requireThat(m && m.installationId === pins.installationId && m.role === pins.role && m.projectId === pins.projectId && m.origin === pins.origin
    && m.resources?.runtimeRole === pins.runtimeRole && hash(m) === pins.manifestBinding && hash(m.resources.appDatabase) === pins.appDatabaseSha256
    && config.database?.identity === m.resources.appDatabase && typeof config.database?.urlFile === 'string', 'TESTER_1_TARGET_REQUIRED');
  return { role: pins.runtimeRole, appDatabase: m.resources.appDatabase };
}
/** Throws unless the credential URL itself names the Tester 1 app database. Parses only; never connects. */
export function verifyTester1Url(url, target) {
  requireThat(databaseIdentity(url) === target.appDatabase, 'TESTER_APP_DATABASE_BINDING_REQUIRED');
  return url;
}

export const receiptPaths = (dir, name) => ({ dir, final: `${dir}/${name}-receipt.json`, pending: `${dir}/${name}-pending.json` });
/** Before any grant: a private, writable directory with neither a receipt nor a pending record for this plan. */
export function assertReceiptDestination(paths) {
  let s; try { s = statSync(paths.dir); } catch { throw Error('RECEIPT_DESTINATION_REQUIRED'); }
  requireThat(s.isDirectory() && (s.mode & 0o077) === 0 && (typeof process.getuid !== 'function' || s.uid === process.getuid()), 'RECEIPT_DESTINATION_NOT_PRIVATE');
  try { accessSync(paths.dir, constants.W_OK); } catch { throw Error('RECEIPT_DESTINATION_NOT_WRITABLE'); }
  requireThat(!existsSync(paths.final), 'RECEIPT_ALREADY_EXISTS: already applied; nothing to do');
  requireThat(!existsSync(paths.pending), 'PENDING_RECORD_EXISTS: run --recover (read-only) first');
}
/** Exclusive 0600 pending record. Failing here stops the run before any grant. */
export function writePending(paths, record) {
  writeFileSync(paths.pending, JSON.stringify({ ...record, state: 'PENDING' }, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
}
export const readPending = paths => JSON.parse(readFileSync(paths.pending, 'utf8'));
/** After COMMIT: exclusive final receipt, then the pending record is removed. */
export function finalizeReceipt(paths, receipt) {
  writeFileSync(paths.final, JSON.stringify(receipt, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  unlinkSync(paths.pending);
}
/** Only for a failure known to precede COMMIT: the pending record becomes an aborted record (nothing was granted). */
export function abortPending(paths, error) {
  const p = readPending(paths), to = `${paths.pending.replace(/-pending\.json$/, '')}-aborted-${Date.now()}.json`;
  writeFileSync(to, JSON.stringify({ ...p, state: 'NOT_APPLIED', error: String(error?.message ?? error).slice(0, 300) }, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  unlinkSync(paths.pending);
  return to;
}
/** Read-only recovery decision from the pending fingerprints and the CURRENT rights digest. */
export function recoveryDecision(pending, currentDigest) {
  requireThat(pending?.state === 'PENDING' && /^[a-f0-9]{64}$/.test(pending.before?.digest ?? '') && /^[a-f0-9]{64}$/.test(pending.expectedAfter?.digest ?? ''), 'PENDING_RECORD_INVALID');
  if (currentDigest === pending.expectedAfter.digest) return 'APPLIED';
  if (currentDigest === pending.before.digest) return 'NOT_APPLIED';
  return 'DRIFT';
}
/** Applies a read-only recovery decision to the files. DRIFT changes nothing and throws. */
export function settleRecovery(paths, pending, current) {
  const decision = recoveryDecision(pending, current.digest);
  if (decision === 'APPLIED') { finalizeReceipt(paths, { ...pending, state: 'APPLIED', recovered: true, recoveredAt: new Date().toISOString(), liveAfter: current }); return decision; }
  if (decision === 'NOT_APPLIED') { abortPending(paths, 'recover: current rights equal the preflight fingerprint'); return decision; }
  throw Error('RECOVERY_DRIFT: current rights match neither the preflight nor the approved post-grant fingerprint; nothing changed');
}
