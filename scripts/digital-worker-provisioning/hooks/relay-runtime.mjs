import { createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { readJson, verifySource, exists } from './common.mjs';
import { secretFile } from '../postgres.mjs';
import { requireThat, hash } from '../workflow.mjs';

/** Deterministic Relay identities. Generation 1 is the original derivation (unchanged). A renewal generation (>= 2) derives a NEW
 * workload and bootstrap only: Relay never extends a workload, so renewal issues the next one; account/agent/client/task are stable. */
export function relayIdentities(scope, installationId, agentId, generation = 1) {
  requireThat(Number.isSafeInteger(generation) && generation >= 1, 'RELAY_WORKLOAD_GENERATION_INVALID');
  const stable = prefix => prefix + '_' + hash([scope, prefix]).slice(0, 32);
  const next = prefix => generation === 1 ? stable(prefix) : prefix + '_' + hash([scope, prefix, generation]).slice(0, 32);
  return { installationId, ownerScope: scope, accountId: stable('acct'), principalId: stable('prn'), userId: stable('usr'), runtimeClientId: stable('rtc'),
    agentId, taskId: stable('tsk'), workloadId: next('wkl'), bootstrapId: next('wbs') };
}

/** Re-sign only an existing ACTIVE workload's original claims after response loss. No new scope, row, key or lifetime. */
export async function recoverWorkloadToken({ workload: w, expected, authorizedUntil, issuer, signer, canonicalJson }) {
  requireThat(w.status === 'ACTIVE' && !w.revokedAt && w.activatedAt && w.accountId === expected.accountId && w.agentId === expected.agentId &&
    w.runtimeClientId === expected.runtimeClientId && w.taskId === expected.taskId && w.id === expected.workloadId && w.audience === 'relay-pep' &&
    Date.parse(w.expiresAt) > Date.now() && Date.parse(w.expiresAt) <= Date.parse(authorizedUntil) && Date.parse(w.activatedAt) <= Date.now(), 'RELAY_WORKLOAD_RECOVERY_DENIED');
  const claims = { iss: issuer.replace(/\/$/, ''), sub: w.id, aud: w.audience, accountId: w.accountId, agentId: w.agentId, runtimeClientId: w.runtimeClientId,
    taskId: w.taskId, providerId: w.providerId, assurance: w.assurance, publicKeyThumbprint: w.publicKeyThumbprint,
    iat: Math.floor(Date.parse(w.activatedAt) / 1000), exp: Math.floor(Date.parse(w.expiresAt) / 1000) };
  const encode = v => Buffer.from(canonicalJson(v)).toString('base64url');
  const input = encode({ alg: 'EdDSA', kid: signer.keyId, typ: 'RLY-WORKLOAD' }) + '.' + encode(claims);
  return input + '.' + await signer.sign(input);
}

export async function relayRuntime(config, requireState = true) {
  const cfg = config.relay;
  await verifySource(cfg.repository, cfg.sourceSha);
  requireThat(typeof cfg.issuerUrl === 'string' && new URL(cfg.issuerUrl).origin === cfg.issuerUrl, 'RELAY_EXISTING_ISSUER_REQUIRED');
  Object.assign(process.env, { RELAY_DATABASE_URL: await secretFile(cfg.databaseUrlFile), RELAY_SESSION_SECRET: await secretFile(cfg.sessionSecretFile),
    RELAY_ENCRYPTION_KEY: await secretFile(cfg.encryptionKeyFile), RELAY_ISSUER_URL: cfg.issuerUrl,
    RELAY_DEPLOYMENT_MODE: 'local', RELAY_V2_ACTIONS_ENABLED: 'true', RELAY_CAPABILITY_ENVIRONMENT: 'qualification' });
  delete process.env.VERCEL; delete process.env.NODE_ENV;
  const state = await exists(cfg.stateFile) ? await readJson(cfg.stateFile) : null;
  requireThat(state || !requireState, 'RELAY_STATE_REQUIRED');
  if (state) {
    requireThat(state.agentId === config.manifest.resources.relayAgent && state.installationId === config.manifest.installationId &&
      state.ownerScope === `myeve.hosted:${config.manifest.installationId}:${config.manifest.ownerId}`, 'RELAY_STATE_IDENTITY_MISMATCH');
    process.env.RELAY_CAPABILITY_COORDINATION_JSON = JSON.stringify(state.coordination);
  }
  const privateKey = createPrivateKey(await secretFile(cfg.auditKeyFile)), publicKey = createPublicKey(privateKey), pem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const signer = { keyId: cfg.auditKeyId, keyVersion: cfg.auditKeyId, sign: async value => sign(null, Buffer.from(value), privateKey).toString('base64url'),
    verify: async (value, signature) => verify(null, Buffer.from(value), publicKey, Buffer.from(signature, 'base64url')), publicKeyPem: async () => pem };
  return { state, signer, resolver: { publicKeyForKeyId: async id => id === cfg.auditKeyId ? pem : undefined },
    load: path => import(pathToFileURL(cfg.repository + '/' + path).href) };
}
