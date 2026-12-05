import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { digest } from '../lib/engineering/contract.ts';
import { ArtifactStagingStore, stageArtifact } from '../lib/qualification/artifact-staging.ts';
import { authenticateRequestBinding } from '../lib/qualification/verifier-request-binding.ts';
import { protectedEvaluatorRegistry } from '../lib/qualification/protected-evaluator-registry.ts';
import { createVerifierHandler, ed25519Signer, memoryVerifierStore } from '../lib/qualification/verifier-service.ts';
import { buildVerifierHandoff } from '../lib/qualification/verifier-handoff.ts';
import { requestFixture } from './verifier-request-fixture.mjs';

const sha = value => createHash('sha256').update(value).digest('hex');
test('two different MC-authenticated requests choose registered and generic protected checks without a restart, then replay reads one verdict', async () => {
  const first = await requestFixture(), second = await requestFixture('Build a tip calculator with a bill input and tip selector.', first);
  const root = await mkdtemp(join(tmpdir(), 'request-verifier-service-'));
  try {
    const registryData = { version: 1, generic: { id: 'static-browser-v1', criteria: 'GENERIC', specificationSha256: sha('generic fixture specification') },
      registered: [{ requestSha256: first.derived.requestSha256, evaluatorId: 'registered-fixture', protectedSpecificationSha256: first.derived.project.protectedSpecificationSha256 }] };
    const registryFile = join(root, 'registry.json'); await writeFile(registryFile, JSON.stringify(registryData));
    const executableSha = sha(await readFile(process.execPath)), runs = [];
    const registry = protectedEvaluatorRegistry({ file: registryFile, sha256: sha(JSON.stringify(registryData)), commands: {
      'static-browser-v1': { command: process.execPath, sha256: executableSha, args: ['generic-fixture'] },
      'registered-fixture': { command: process.execPath, sha256: executableSha, args: ['registered-fixture'] },
    } }, config => ({ run: async () => { runs.push(config.args[0]); return { outcome: 'PASS', usedMicrousd: 0 }; } }));
    const key = generateKeyPairSync('ed25519'), credential = 'synthetic-verifier-credential-1234', store = memoryVerifierStore();
    const byArtifact = new Map([first, second].map(f => [f.candidate.buildArtifactSha256, f]));
    const configuration = { credentialSha256: [sha(credential)], assurance: 'PRIVATE_BETA_LOCAL', paid: false,
      evaluator: { run: async () => { throw Error('unselected evaluator'); } }, artifacts: new ArtifactStagingStore({ root: join(root, 'staged') }), store,
      evaluationDeadlineMs: 1000, signer: ed25519Signer('fixture-verifier', key.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()),
      now: () => Math.max(first.now, second.now), resolveRequest: async (candidate, phase, prior, artifact) => {
        const f = byArtifact.get(candidate.buildArtifactSha256); assert(f);
        const authenticated = await authenticateRequestBinding(first.pins, f.evidence, candidate, phase, artifact, phase === 'staging' ? f.permit.now + 1000 : Math.max(first.now, second.now));
        const selected = registry.select(authenticated.requestSha256, authenticated.expected.protectedSpecificationSha256);
        return { authorization: { ...authenticated, criteria: selected.criteria, evaluatorId: selected.id, evaluatorSha256: selected.specificationSha256, registrySha256: registry.digest }, evaluator: selected.evaluator };
      } };
    const stablePin = sha(JSON.stringify({ registry: registry.digest, enrollment: first.pins.enrollment, bundle: first.pins.bundle }));
    const handler = createVerifierHandler(configuration), send = (input, init) => handler(new Request(String(input), init));
    const call = (path, body) => handler(new Request('http://127.0.0.1:8796' + path, { method: 'POST', headers: { authorization: 'Bearer ' + credential, 'content-type': 'application/json' }, body: JSON.stringify(body) }));
    const verdicts = [];
    for (const f of [first, second]) {
      await stageArtifact({ origin: 'http://127.0.0.1:8796', authorization: 'Bearer ' + credential, fetch: send, source: f.source, candidate: f.candidate, binding: f.derived.binding });
      const handoff = buildVerifierHandoff({ project: f.derived.project, binding: f.derived.binding, candidate: f.candidate });
      assert.equal((await call('/qdev/v1/handoff', handoff)).status, 200);
      const evaluated = await call('/qdev/v1/evaluate', { candidate: f.candidate, reserveMicrousd: 650000 }); assert.equal(evaluated.status, 200);
      const verdict = await (await call('/qdev/v1/verdict', { candidate: f.candidate })).json(); verdicts.push(verdict);
      assert.equal(verdict.verdict.outcome, 'PASS');
      assert.equal((await call('/qdev/v1/handoff', handoff)).status, 200);
      await call('/qdev/v1/evaluate', { candidate: f.candidate, reserveMicrousd: 650000 });
      assert.deepEqual(await (await call('/qdev/v1/verdict', { candidate: f.candidate })).json(), verdict);
    }
    assert.deepEqual(runs, ['registered-fixture', 'generic-fixture']);
    assert.deepEqual(verdicts.map(v => v.verdict.criteria), ['REQUEST_SPECIFIC', 'GENERIC']);
    first.evidence.revoked = true;
    const refused = await call('/qdev/v1/handoff', buildVerifierHandoff({ project: first.derived.project, binding: first.derived.binding, candidate: first.candidate }));
    assert.equal(refused.status, 403); assert.equal((await refused.json()).state, 'REFUSED'); assert.equal(runs.length, 2);
    assert.equal(sha(JSON.stringify({ registry: registry.digest, enrollment: first.pins.enrollment, bundle: first.pins.bundle })), stablePin);
    const changed = JSON.stringify({ ...registryData, registered: [] }); await writeFile(registryFile, changed);
    assert.throws(() => protectedEvaluatorRegistry({ file: registryFile, sha256: registry.digest, commands: {} }), /QDEV_EVALUATOR_REGISTRY_PIN/);
  } finally { await first.cleanup(); await second.cleanup(); await rm(root, { recursive: true, force: true }); }
});
