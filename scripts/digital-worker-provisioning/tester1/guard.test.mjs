import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { hash } from '../workflow.mjs';
import * as G from './guard.mjs';

const fixture = () => {
  const manifest = { version: 1, installationId: 'tester-1', role: 'TESTER', projectId: 'prj_fixture', origin: 'https://fixture.example',
    resources: { appDatabase: 'ep-fixture.example.neon.tech:5432/neondb', runtimeRole: 'fixture_runtime' } };
  const pins = { installationId: 'tester-1', role: 'TESTER', projectId: 'prj_fixture', origin: 'https://fixture.example', runtimeRole: 'fixture_runtime',
    manifestBinding: hash(manifest), appDatabaseSha256: hash(manifest.resources.appDatabase) };
  return { config: { manifest, database: { identity: manifest.resources.appDatabase, urlFile: '/nonexistent/never-read' } }, pins };
};
const dir = (mode = 0o700) => { const d = mkdtempSync(join(tmpdir(), 't1-guard-')); chmodSync(d, mode); return d; };
const sha = n => n.toString(16).padStart(64, '0');

test('target: exact pinned Tester 1 manifest only, checked without any I/O', () => {
  const { config, pins } = fixture();
  assert.deepEqual(G.verifyTester1Config(config, pins), { role: 'fixture_runtime', appDatabase: config.manifest.resources.appDatabase });
  const mutations = [c => { c.manifest.installationId = 'tester-2'; }, c => { c.manifest.role = 'OWNER'; }, c => { c.manifest.projectId = 'prj_other'; },
    c => { c.manifest.origin = 'https://other.example'; }, c => { c.manifest.resources.runtimeRole = 'other_runtime'; }, c => { c.manifest.limits = { changed: true }; },
    c => { c.manifest.resources.appDatabase = 'ep-other.example.neon.tech:5432/neondb'; c.database.identity = c.manifest.resources.appDatabase; },
    c => { c.database.identity = 'ep-other.example.neon.tech:5432/neondb'; }, c => { delete c.database.urlFile; }, c => { delete c.manifest; }];
  for (const mutate of mutations) { const c = structuredClone(config); mutate(c); assert.throws(() => G.verifyTester1Config(c, pins), /TESTER_1_TARGET_REQUIRED/); }
  assert.throws(() => G.verifyTester1Config(config), /TESTER_1_TARGET_REQUIRED/); // default pins are the real Tester 1, not this fixture
});

test('target: the credential URL must itself name the Tester 1 app database (parsed, never connected)', () => {
  const target = { appDatabase: 'ep-fixture.example.neon.tech:5432/neondb' };
  for (const ok of ['postgresql://u:p@ep-fixture.example.neon.tech/neondb?sslmode=require', 'postgres://u:p@ep-fixture-pooler.example.neon.tech:5432/neondb'])
    assert.equal(G.verifyTester1Url(ok, target), ok);
  for (const bad of ['postgresql://u:p@ep-other.example.neon.tech/neondb', 'postgresql://u:p@ep-fixture.example.neon.tech/otherdb', 'postgresql://u:p@ep-fixture.example.neon.tech:6543/neondb'])
    assert.throws(() => G.verifyTester1Url(bad, target), /TESTER_APP_DATABASE_BINDING_REQUIRED/);
});

test('real Tester 1 provisioning manifest matches the pins (when available locally)', { skip: !process.env.MYEVE_TESTER1_PROVISIONING }, () => {
  const c = JSON.parse(readFileSync(process.env.MYEVE_TESTER1_PROVISIONING, 'utf8'));
  assert.equal(G.verifyTester1Config(c).role, 'myeve_hosted_runtime_tester_1');
});

test('receipt destination: private, writable, and clean before any grant', () => {
  assert.throws(() => G.assertReceiptDestination(G.receiptPaths('/nonexistent/receipts', 'x')), /RECEIPT_DESTINATION_REQUIRED/);
  assert.throws(() => G.assertReceiptDestination(G.receiptPaths(dir(0o750), 'x')), /RECEIPT_DESTINATION_NOT_PRIVATE/);
  if (process.getuid?.() !== 0) assert.throws(() => G.assertReceiptDestination(G.receiptPaths(dir(0o500), 'x')), /RECEIPT_DESTINATION_NOT_WRITABLE/);
  const d = dir(), p = G.receiptPaths(d, 'x');
  G.assertReceiptDestination(p);
  writeFileSync(p.final, '{}'); assert.throws(() => G.assertReceiptDestination(p), /RECEIPT_ALREADY_EXISTS/);
  const d2 = dir(), p2 = G.receiptPaths(d2, 'x'); writeFileSync(p2.pending, '{}'); assert.throws(() => G.assertReceiptDestination(p2), /PENDING_RECORD_EXISTS/);
});

test('pending record is exclusive and private; a post-commit receipt failure is recovered read-only, never re-granted', () => {
  const d = dir(), p = G.receiptPaths(d, 'x'), record = { plan: [['t', 'SELECT']], before: { digest: sha(1) }, expectedAfter: { digest: sha(2) } };
  G.writePending(p, record);
  assert.equal(statSync(p.pending).mode & 0o777, 0o600);
  assert.throws(() => G.writePending(p, record), /EEXIST/);
  if (process.getuid?.() !== 0) {
    chmodSync(d, 0o500); // the receipt cannot be written after COMMIT
    assert.throws(() => G.finalizeReceipt(p, { state: 'APPLIED' }), /EACCES|EPERM/);
    chmodSync(d, 0o700);
    assert.ok(existsSync(p.pending) && !existsSync(p.final));
  }
  assert.throws(() => G.settleRecovery(p, G.readPending(p), { digest: sha(3) }), /RECOVERY_DRIFT/);
  assert.ok(existsSync(p.pending) && !existsSync(p.final)); // drift changes nothing
  assert.equal(G.settleRecovery(p, G.readPending(p), { digest: sha(2) }), 'APPLIED');
  const receipt = JSON.parse(readFileSync(p.final, 'utf8'));
  assert.equal(receipt.state, 'APPLIED'); assert.equal(receipt.recovered, true); assert.deepEqual(receipt.plan, record.plan);
  assert.ok(!existsSync(p.pending)); assert.equal(statSync(p.final).mode & 0o777, 0o600);
});

test('recovery: unchanged rights mean nothing was applied; the record is kept as aborted', () => {
  const d = dir(), p = G.receiptPaths(d, 'x');
  G.writePending(p, { before: { digest: sha(1) }, expectedAfter: { digest: sha(2) } });
  assert.equal(G.settleRecovery(p, G.readPending(p), { digest: sha(1) }), 'NOT_APPLIED');
  const aborted = readdirSync(d).filter(f => /^x-aborted-\d+\.json$/.test(f));
  assert.equal(aborted.length, 1); assert.equal(JSON.parse(readFileSync(join(d, aborted[0]), 'utf8')).state, 'NOT_APPLIED');
  assert.ok(!existsSync(p.pending) && !existsSync(p.final));
  assert.throws(() => G.recoveryDecision({ state: 'PENDING', before: { digest: 'x' }, expectedAfter: { digest: sha(2) } }, sha(2)), /PENDING_RECORD_INVALID/);
});

const run = (script, args, env = {}) => spawnSync(process.execPath, [new URL(script, import.meta.url).pathname, ...args],
  { env: { ...process.env, NODE_ENV: '', MYEVE_RECEIPT_DIR: dir(), MYEVE_SOURCE_APP: process.env.MYEVE_SOURCE_APP ?? '/nonexistent', ...env }, encoding: 'utf8', timeout: 60000 });
test('both scripts refuse a non-Tester-1 manifest before reading credentials or connecting', () => {
  const { config } = fixture(), d = dir(), file = join(d, 'provisioning.json'), url = join(d, 'url');
  writeFileSync(url, 'postgresql://u:p@unreachable.invalid/neondb', { mode: 0o600 });
  config.database.urlFile = url; writeFileSync(file, JSON.stringify(config));
  for (const [script, modes] of [['./alpha-admission-privileges.mjs', [['--rehearse'], ['--apply', 'A'], ['--recover']]],
    ['./runtime-privileges-minimal.mjs', [['--rehearse'], ['--apply'], ['--recover']]]]) {
    if (script.includes('minimal') && !process.env.MYEVE_SOURCE_APP) continue; // needs the release source for its traced statements
    for (const m of modes) {
      const r = run(script, [file, ...m]);
      assert.notEqual(r.status, 0); assert.match(r.stderr, /TESTER_1_TARGET_REQUIRED/);
      assert.doesNotMatch(r.stderr, /ENOTFOUND|ECONNREFUSED|getaddrinfo|PRIVATE_CREDENTIAL_FILE/);
    }
  }
});
test('tier B cannot be applied by the script (outside the two-build scope)', { skip: !process.env.MYEVE_TESTER1_PROVISIONING }, () => {
  const r = run('./alpha-admission-privileges.mjs', [process.env.MYEVE_TESTER1_PROVISIONING, '--apply', 'AB']);
  assert.notEqual(r.status, 0); assert.match(r.stderr, /TIER_B_REQUIRES_SEPARATE_APPROVAL/); assert.doesNotMatch(r.stderr, /ENOTFOUND|ECONNREFUSED/);
});
