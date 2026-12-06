import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSync, sign, verify } from 'node:crypto';
import { canonical, hash } from '../workflow.mjs';
import { mergeEntry, mapEntry, mergeSharedEntry, run } from './common.mjs';
import { launchdPlist, factoryLoopbackConfigured } from './mac.mjs';
import { recoverWorkloadToken } from './relay-runtime.mjs';
import { publicationHooks, deploymentSourceSha } from './publication.mjs';

test('shared MC maps preserve owner and other connections for all existing formats', async () => {
  for (const input of [{ jay: { secret: 'owner-secret' }, other: { keyId: 'other-key' } },
    { version: 1, installations: { jay: { secret: 'owner-secret' }, other: { keyId: 'other-key' } } },
    [{ installationId: 'jay', keyId: 'owner-key' }, { installationId: 'other', keyId: 'other-key' }]]) {
    const before = structuredClone(input), entry = Array.isArray(input) ? { installationId: 'tester-1', keyId: 'new' } : { keyId: 'new' };
    const next = mergeEntry(input, 'tester-1', entry);
    assert.deepEqual(mapEntry(next, 'jay'), mapEntry(before, 'jay')); assert.deepEqual(mapEntry(next, 'other'), mapEntry(before, 'other')); assert.deepEqual(input, before);
    let state = structuredClone(input), writes = 0;
    const client = { envGet: async () => structuredClone(state), envSet: async (_, value) => { writes++; state = structuredClone(value); } };
    await mergeSharedEntry(client, 'map', 'tester-1', entry); await mergeSharedEntry(client, 'map', 'tester-1', entry);
    assert.equal(writes, 1); assert.deepEqual(mapEntry(state, 'jay'), mapEntry(input, 'jay'));
  }
});
test('an uncoordinated shared-map writer blocks the write instead of losing another owner entry', async () => {
  let reads = 0, writes = 0;
  const client = { envGet: async () => ++reads === 1 ? { jay: 'a' } : { jay: 'b' }, envSet: async () => { writes++; } };
  await assert.rejects(mergeSharedEntry(client, 'map', 'tester-1', 'new'), /SHARED_MAP_CONCURRENT_CHANGE/); assert.equal(writes, 0);
});
test('CLI secret input is transmitted through stdin and is not required in argv', async () => {
  const input = 'synthetic-fixture-value';
  const result = await run(process.execPath, ['-e', "let s='';process.stdin.on('data',b=>s+=b);process.stdin.on('end',()=>process.stdout.write(String(s.length)))"], { input });
  assert.equal(result, String(input.length));
});
test('per-installation service plists escape paths, keep secrets out and reject foreign label syntax', () => {
  const p = launchdPlist({ label: 'com.myeve.pb.verifier.tester-1', args: ['/path & space/node', 'secret-file-path'], directory: '/app', logDirectory: '/logs', path: '/bin' });
  assert(p.includes('/path &amp; space/node')); assert(p.includes('<integer>63</integer>'));
  assert.throws(() => launchdPlist({ label: 'com.other.owner', args: [], directory: '/', logDirectory: '/', path: '/bin' }), /INVALID_LAUNCHD_TARGET/);
});
test('lost Relay activation acknowledgment recovers identical claims/signature, without extending or replacing the workload', async () => {
  const pair = generateKeyPairSync('ed25519'), start = Date.now() - 60000, end = Date.now() + 60000;
  const workload = { id: 'wkl_fixture', accountId: 'acct_fixture', agentId: 'agt_fixture', runtimeClientId: 'rtc_fixture', taskId: 'tsk_fixture',
    audience: 'relay-pep', providerId: 'relay-managed', assurance: 'managed-equivalent', publicKeyThumbprint: 'sha256:' + hash('public-key'),
    status: 'ACTIVE', activatedAt: new Date(start).toISOString(), expiresAt: new Date(end).toISOString(), revokedAt: null };
  const expected = { accountId: workload.accountId, agentId: workload.agentId, runtimeClientId: workload.runtimeClientId, taskId: workload.taskId, workloadId: workload.id };
  const args = { workload, expected, authorizedUntil: new Date(end).toISOString(), issuer: 'https://relay.example.com', canonicalJson: canonical,
    signer: { keyId: 'key', sign: async bytes => sign(null, Buffer.from(bytes), pair.privateKey).toString('base64url') } };
  const a = await recoverWorkloadToken(args), b = await recoverWorkloadToken(args); assert.equal(a, b);
  const [h, p, s] = a.split('.'); assert(verify(null, Buffer.from(h + '.' + p), pair.publicKey, Buffer.from(s, 'base64url')));
  assert.equal(JSON.parse(Buffer.from(p, 'base64url')).exp, Math.floor(end / 1000));
  for (const patch of [{ revokedAt: new Date().toISOString() }, { status: 'REVOKED' }, { accountId: 'foreign' }, { expiresAt: '2099-01-01T00:00:00Z' }])
    await assert.rejects(recoverWorkloadToken({ ...args, workload: { ...workload, ...patch } }), /RELAY_WORKLOAD_RECOVERY_DENIED/);
});
test('publication preserves unrelated env, applies once, and recovers a lost redeploy response from the current alias', async () => {
  const root = await mkdtemp(join(tmpdir(), 'myeve-publication-'));
  try {
    await mkdir(join(root, '.vercel')); await writeFile(join(root, '.vercel/project.json'), JSON.stringify({ projectId: 'project', orgId: 'team' }), { mode: 0o600 });
    await writeFile(join(root, 'previous.env'), 'SECRET=old-value\n', { mode: 0o600 });
    const manifest = { installationId: 'tester-1', ownerId: 'person', projectId: 'project', origin: 'https://tester.example.com', sourceSha: 'a'.repeat(40), rollbackDeploymentId: 'old' };
    const config = { manifest, stateDirectory: root, publication: { directory: root, teamId: 'team', previousEnvironmentFile: join(root, 'previous.env'), currentSourceSha: manifest.sourceSha,
      sourceAttestations: { old: { sourceSha: manifest.sourceSha, evidenceRef: 'operator reviewed original CLI archive' } } } };
    let rows = [{ id: 'secret', key: 'SECRET', value: 'old-value', type: 'sensitive', target: ['production'] }, { id: 'untouched', key: 'OTHER', value: 'keep', type: 'plain', target: ['production'] }];
    let alias = 'old', writes = 0, builds = 0;
    const client = { list: async () => structuredClone(rows), upsert: async (_, entries) => { writes++; for (const e of entries) { const i = rows.findIndex(r => r.key === e.key); const next = { id: e.key, ...e }; if (i >= 0) rows[i] = next; else rows.push(next); } },
      alias: async () => ({ projectId: 'project', deploymentId: alias }), deployment: async id => ({ id, projectId: 'project', readyState: 'READY', source: 'cli',
        meta: id === 'old' ? { action: 'create' } : { action: 'redeploy', originalDeploymentId: 'old' } }),
      redeploy: async () => { builds++; alias = 'new'; throw Error('acknowledgment lost'); },
      remove: async (_, id) => { rows = rows.filter(e => e.id !== id); }, rollback: async id => { alias = id; } };
    const hooks = publicationHooks(config, client), entries = [{ key: 'SECRET', value: 'new-value', type: 'sensitive', target: ['production'] },
      { key: 'ADDED', value: 'new-setting', type: 'plain', target: ['production'] }];
    await assert.rejects(hooks.publishEnvironment({ entries }));
    await hooks.publishEnvironment({ entries }); assert.equal(await hooks.environmentReadback({ entries }), true);
    assert.equal(writes, 1); assert.equal(builds, 1); assert.equal(rows.find(e => e.key === 'OTHER').value, 'keep');
    await hooks.rollbackConfiguration(); assert.equal(await hooks.rollbackReadback(), true);
    assert.equal(rows.find(e => e.key === 'SECRET').value, 'old-value'); assert(!rows.some(e => e.key === 'ADDED'));
    assert.equal(rows.find(e => e.key === 'OTHER').value, 'keep');
    rows.find(e => e.key === 'SECRET').value = 'wrong'; rows.find(e => e.key === 'SECRET').comment = 'wrong';
    assert.equal(await hooks.rollbackReadback(), false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('publication keeps existing protected types, never deletes a row, resumes after interruption, and holds drift or plain-to-protected for review', async () => {
  const root = await mkdtemp(join(tmpdir(), 'myeve-publication-types-'));
  try {
    await mkdir(join(root, '.vercel')); await writeFile(join(root, '.vercel/project.json'), JSON.stringify({ projectId: 'project', orgId: 'team' }), { mode: 0o600 });
    await writeFile(join(root, 'previous.env'), 'OWNER=person\nDB=postgres://old\n', { mode: 0o600 });
    const manifest = { installationId: 'tester-1', ownerId: 'person', projectId: 'project', origin: 'https://tester.example.com', sourceSha: 'a'.repeat(40), rollbackDeploymentId: 'old' };
    const config = { manifest, stateDirectory: root, publication: { directory: root, teamId: 'team', previousEnvironmentFile: join(root, 'previous.env'), currentSourceSha: manifest.sourceSha,
      sourceAttestations: { old: { sourceSha: manifest.sourceSha, evidenceRef: 'operator reviewed original CLI archive' } } } };
    let rows = [{ id: 'owner', key: 'OWNER', value: '', decrypted: false, type: 'sensitive', target: ['production'] },
      { id: 'db', key: 'DB', value: 'postgres://old', type: 'encrypted', target: ['production'] }, { id: 'preview-db', key: 'DB', value: 'postgres://preview', type: 'encrypted', target: ['preview'] },
      { id: 'other', key: 'OTHER', value: 'keep', type: 'plain', target: ['production'] }];
    let alias = 'old', writes = 0, removes = 0, builds = 0;
    let gets = 0;
    // Like Vercel: the list returns encrypted rows undecrypted; the single-variable endpoint decrypts one row.
    const client = { list: async () => rows.map(r => r.type === 'encrypted' ? { ...structuredClone(r), value: 'ciphertext', decrypted: false } : structuredClone(r)),
      get: async (_, id) => { gets++; return structuredClone(rows.find(r => r.id === id)); },
      // Like Vercel: an upsert may change a value but never converts an existing row between sensitive and plain/encrypted.
      upsert: async (_, entries) => { writes++; for (const e of entries) { const i = rows.findIndex(r => r.key === e.key && r.target.includes('production'));
        if (i >= 0 && rows[i].type !== e.type) throw Error('cannot convert type in place'); const row = { ...(i >= 0 ? rows[i] : { id: e.key }), ...e }; if (i >= 0) rows[i] = row; else rows.push(row); } },
      remove: async () => { removes++; },
      alias: async () => ({ projectId: 'project', deploymentId: alias }), deployment: async id => ({ id, projectId: 'project', readyState: 'READY', source: 'cli',
        meta: id === 'old' ? { action: 'create' } : { action: 'redeploy', originalDeploymentId: 'old' } }),
      redeploy: async () => { builds++; alias = 'new'; throw Error('acknowledgment lost'); }, rollback: async id => { alias = id; } };
    const hooks = publicationHooks(config, client), entries = [{ key: 'DB', value: 'postgres://new', type: 'sensitive', target: ['production'] },
      { key: 'OWNER', value: 'person', type: 'plain', target: ['production'] }];
    await assert.rejects(hooks.publishEnvironment({ entries }), /acknowledgment lost/);   // interrupted after the env write, before the build ack
    await hooks.publishEnvironment({ entries }); assert.equal(await hooks.environmentReadback({ entries }), true);
    assert.equal(writes, 1); assert.equal(builds, 1); assert.equal(removes, 0);
    const prod = () => rows.filter(r => r.target.includes('production')).map(r => [r.key, r.type]).sort();
    assert.deepEqual(prod(), [['DB', 'encrypted'], ['OTHER', 'plain'], ['OWNER', 'sensitive']]);
    assert.equal(rows.find(r => r.key === 'DB' && r.target.includes('production')).value, 'postgres://new');
    assert.equal(rows.find(r => r.target.includes('preview')).value, 'postgres://preview'); assert.equal(rows.find(r => r.key === 'OTHER').value, 'keep');
    assert(gets > 0);                                                                      // the encrypted value was read back, not assumed
    const written = writes;
    rows.find(r => r.key === 'OWNER').target = ['production', 'preview'];                  // rollback first rechecks the approved singleton production scope
    await assert.rejects(hooks.rollbackConfiguration(), /MULTI_ENVIRONMENT_VALUE_REQUIRES_REVIEW/); assert.equal(writes, written); assert.equal(removes, 0);
    rows.find(r => r.key === 'OWNER').target = ['production'];
    await hooks.rollbackConfiguration(); assert.equal(await hooks.rollbackReadback(), true); assert.equal(removes, 0);
    assert.deepEqual(prod(), [['DB', 'encrypted'], ['OTHER', 'plain'], ['OWNER', 'sensitive']]);
    assert.equal(rows.find(r => r.key === 'DB' && r.target.includes('production')).value, 'postgres://old');
    const before = writes;
    rows.find(r => r.id === 'db').target = ['production', 'preview'];                     // drifted multi-target row: held, never deleted or written
    await assert.rejects(hooks.publishEnvironment({ entries }), /MULTI_ENVIRONMENT_VALUE_REQUIRES_REVIEW/);
    rows.find(r => r.id === 'db').target = ['production'];
    await assert.rejects(hooks.publishEnvironment({ entries: [...entries, { key: 'OTHER', value: 'x', type: 'sensitive', target: ['production'] }] }),
      /VERCEL_TYPE_CONVERSION_REQUIRES_REVIEW/);                                           // plain -> protected needs review
    assert.equal(writes, before); assert.equal(removes, 0);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('CLI redeploy lineage inherits an attested archive source and rejects foreign, cyclic, broken or overlong chains', async () => {
  const root = { id: 'original', projectId: 'project', source: 'cli', meta: { action: 'create' } }, sha = 'a'.repeat(40);
  const records = { original: root, second: { id: 'second', projectId: 'project', source: 'cli', meta: { action: 'redeploy', originalDeploymentId: 'original' } },
    third: { id: 'third', projectId: 'project', source: 'cli', meta: { action: 'redeploy', originalDeploymentId: 'second' } } };
  const client = { deployment: async id => { assert(records[id], 'unknown deployment'); return records[id]; } }, attestations = { original: { sourceSha: sha, evidenceRef: 'reviewed git archive receipt' } };
  assert.equal(await deploymentSourceSha(client, records.third, 'project', attestations), sha);
  records.second.projectId = 'foreign'; await assert.rejects(deploymentSourceSha(client, records.third, 'project', attestations), /VERCEL_SOURCE_LINEAGE_REQUIRED/); records.second.projectId = 'project';
  records.second.meta.originalDeploymentId = 'third'; await assert.rejects(deploymentSourceSha(client, records.third, 'project', attestations), /VERCEL_SOURCE_LINEAGE_REQUIRED/);
  records.second.meta.originalDeploymentId = 'original'; await assert.rejects(deploymentSourceSha(client, records.third, 'project', {}), /VERCEL_SOURCE_LINEAGE_REQUIRED/);
  for (let i = 1; i <= 6; i++) records['hop' + i] = { id: 'hop' + i, projectId: 'project', meta: { action: 'redeploy', originalDeploymentId: i === 1 ? 'original' : 'hop' + (i - 1) } };
  await assert.rejects(deploymentSourceSha(client, records.hop6, 'project', attestations), /VERCEL_SOURCE_LINEAGE_REQUIRED/);
});

test('factory loopback is an explicit address, or the MyFactory local-v4 schema that binds 127.0.0.1 by construction', () => {
  const v4 = { schema: 'myfactory-local-v4-host/v1', port: 8793 }, implicit = { hostAddressPath: null, hostPortPath: 'port' };
  assert.equal(factoryLoopbackConfigured(implicit, v4, 8793), true);
  assert.equal(factoryLoopbackConfigured(implicit, { ...v4, schema: 'other-host/v1' }, 8793), false);
  assert.equal(factoryLoopbackConfigured(implicit, v4, 8783), false);
  assert.equal(factoryLoopbackConfigured({ hostPortPath: 'port' }, v4, 8793), false);
  const explicit = { hostAddressPath: 'listen.host', hostPortPath: 'listen.port' };
  assert.equal(factoryLoopbackConfigured(explicit, { listen: { host: '127.0.0.1', port: 8793 } }, 8793), true);
  assert.equal(factoryLoopbackConfigured(explicit, { listen: { host: '0.0.0.0', port: 8793 } }, 8793), false);
  assert.equal(factoryLoopbackConfigured(explicit, { ...v4, listen: { port: 8793 } }, 8793), false);
});
