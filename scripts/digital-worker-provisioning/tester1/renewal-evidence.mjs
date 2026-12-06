// Read-only evidence for the Tester 1 hosted renewal (MyEveBot #128 7465524877): every live expiry, zero-dispatch counts,
// spend limits and peer pins. No writes, no provider calls, no Work, no slot-1 credential use. Values only; never secrets.
import { readFileSync, existsSync } from 'node:fs';
import { hash, requireThat } from '../workflow.mjs';
import { connect, secretFile } from '../postgres.mjs';
import { convexClient } from '../hooks/missioncontrol.mjs';
import { vercelClient } from '../hooks/publication.mjs';

const rj = p => JSON.parse(readFileSync(p, 'utf8'));
const iso = v => v == null ? null : new Date(typeof v === 'number' ? v : Date.parse(v)).toISOString();
const jwtExp = token => JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).exp * 1000;

async function query(urlFile, identity, sql, params = [], context) {
  const c = await connect(urlFile, identity);
  try {
    await c.query('BEGIN READ ONLY');
    if (context) await c.query("SELECT set_config('myeve.capability_owner',$1,true),set_config('myeve.capability_installation',$2,true)", context);
    return (await c.query(sql, params)).rows;
  } finally { await c.query('ROLLBACK').catch(() => {}); await c.end(); }
}

/** Every time-bound record of the installation, from its authoritative store. The effective expiry is the earliest. */
export async function expiryInventory(config, { witnessStores = [] } = {}) {
  const m = config.manifest, scope = `myeve.hosted:${m.installationId}:${m.ownerId}`, f = config.environment.files, out = {};
  const mc = convexClient(config.missioncontrol), connections = await mc.connections(), conn = connections.find(c => c._id === m.resources.mcConnection);
  requireThat(conn, 'RENEWAL_EVIDENCE_CONNECTION_MISSING');
  out.missionControlConnection = iso(conn.expiresAt);
  out.missionControlInstalledEnrollment = iso(conn.installedEnrollment?.expiresAt);
  const enrollment = rj(f.enrollment), bundle = rj(f.bundle), profile = rj(f.profile), runtime = rj(f.runtime), lease = rj(f.mcLease);
  out.enrollment = iso(enrollment.expiresAt);
  out.permitKeys = iso(Math.min(...enrollment.permitKeys.map(k => k.notAfter)));
  out.bundle = iso(bundle.notAfter);
  out.factoryRelayLeaseEnrollment = iso(bundle.assembly.capability.relay.enrollment.expiresAt);
  out.missionControlRelayLease = iso(lease.expiresAt);
  out.buildIssuerKey = iso(profile.build.issuer.notAfter);
  out.verifierKeys = iso(Math.min(...profile.verifier.keys.map(k => Date.parse(k.notAfter))));
  out.runtimeQualification = iso(runtime.connection.qualification.expiresAt);
  out.spendReview = iso(runtime.connection.qualification.spendReview.expiresAt);
  out.spendReviewPricing = iso(runtime.connection.qualification.spendReview.pricing.validUntil);
  out.factoryResultKeys = iso(Math.min(...runtime.connection.keys.map(k => Date.parse(k.notAfter))));
  out.priceCard = iso(rj(config.generation.priceCardFile).validUntil);
  out.factoryHostPrice = iso(rj(config.mac.hostFile).provider.price.validUntil);
  out.verifierProfile = iso(rj(config.mac.verifier.profileFile).notAfter);
  out.confirmationKeys = iso(Math.min(...config.missioncontrol.confirmationInstallation.keys.map(k => k.notAfter)));
  const token = await secretFile(f.relayToken), state = rj(config.relay.stateFile);
  out.relayWorkloadToken = iso(jwtExp(token));
  const [workload] = await query(config.relay.databaseUrlFile, config.relay.databaseIdentity, 'SELECT expires_at FROM workloads WHERE account_id=$1 AND id=$2', [state.accountId, state.workloadId]);
  out.relayWorkload = iso(workload.expires_at);
  const passports = await query(config.relay.databaseUrlFile, config.relay.databaseIdentity,
    "SELECT expires_at FROM agent_passports WHERE account_id=$1 AND agent_id=$2 AND status='ACTIVE' AND revoked_at IS NULL ORDER BY expires_at DESC", [state.accountId, state.agentId]);
  out.relayPassport = iso(passports[0]?.expires_at);
  const ctx = [scope, m.installationId];
  const cap = (table, col = 'expires_at') => query(config.database.urlFile, m.resources.appDatabase, `SELECT ${col} FROM capability_control.${table} WHERE installation_id=$1 AND owner_id=$2`,
    [m.installationId, scope], ctx);
  out.capabilityEvidence = iso((await cap('evidence'))[0]?.expires_at);
  out.capabilityBinding = iso((await cap('platform_owner_bindings'))[0]?.expires_at);
  out.capabilityRelayAgent = iso((await cap('relay_agent_evidence'))[0]?.expires_at);
  const [appEnrollment] = await query(config.database.urlFile, m.resources.appDatabase,
    'SELECT revision,document FROM missioncontrol_owner_enrollments WHERE owner_id=$1 AND installation_id=$2', [m.ownerId, m.installationId]);
  out.appMissionControlEnrollment = iso(appEnrollment?.document?.expiresAt);
  const [owner] = await query(config.accounting.urlFile, m.resources.accountingDatabase, 'SELECT valid_until FROM qdev_owner WHERE owner_id=$1', [config.accounting.accountingOwnerId]);
  out.accountingRegistration = iso(owner?.valid_until);
  for (const w of witnessStores) {
    const [e] = await query(w.adminUrlFile, w.identity, 'SELECT expires_at FROM capability_witness.enrollments WHERE installation_id=$1 AND owner_id=$2', [m.installationId, scope]);
    out['witness:' + w.identity] = iso(e?.expires_at);
  }
  const active = Object.fromEntries(Object.entries(out).filter(([k]) => !k.startsWith('witness:') || k === 'witness:' + m.resources.witnessDatabase));
  const [effectiveName, effective] = Object.entries(active).filter(([, v]) => v).sort((a, b) => Date.parse(a[1]) - Date.parse(b[1]))[0];
  return { windows: out, effectiveMinimumExpiry: effective, earliest: effectiveName, appEnrollmentRevision: appEnrollment?.revision ?? null };
}

/** Zero dispatch: Work, mailbox, model-call, accounting and Factory spend counters. A renewal must leave every count unchanged. */
export async function dispatchCounts(config) {
  const m = config.manifest, scopes = [m.ownerId, `myeve.hosted:${m.installationId}:${m.ownerId}`], out = {};
  const app = async (name, sql, params) => {
    const [present] = await query(config.database.urlFile, m.resources.appDatabase, 'SELECT to_regclass($1) IS NOT NULL p', ['public.' + name]);
    out['app.' + name] = present.p ? Number((await query(config.database.urlFile, m.resources.appDatabase, sql, params))[0].n) : null;
  };
  await app('engineering_work', 'SELECT count(*) n FROM engineering_work WHERE scope_id=ANY($1::text[])', [scopes]);
  await app('engineering_work_model_calls', 'SELECT count(*) n FROM engineering_work_model_calls WHERE scope_id=ANY($1::text[])', [scopes]);
  await app('engineering_native_model_calls', 'SELECT count(*) n FROM engineering_native_model_calls WHERE scope_id=ANY($1::text[])', [scopes]);
  await app('factory_mailbox_requests', 'SELECT count(*) n FROM factory_mailbox_requests WHERE installation_id=$1', [m.installationId]);
  for (const t of ['qdev_charter', 'qdev_work', 'qdev_dispatch']) {
    const [present] = await query(config.accounting.urlFile, m.resources.accountingDatabase, 'SELECT to_regclass($1) IS NOT NULL p', ['public.' + t]);
    out['accounting.' + t] = present.p ? Number((await query(config.accounting.urlFile, m.resources.accountingDatabase, `SELECT count(*) n FROM ${t}`))[0].n) : null;
  }
  const { DatabaseSync } = await import('node:sqlite'), db = new DatabaseSync(config.mac.factoryLedgerFile, { readOnly: true });
  try {
    const r = db.prepare('SELECT count(*) n, COALESCE(SUM(COALESCE(actual_microusd,reserved_microusd)),0) s FROM work_spend_operations').get();
    out['factory.work_spend_operations'] = Number(r.n); out['factory.spendMicrousd'] = Number(r.s);
  } finally { db.close(); }
  return out;
}

/** Spend and permission limits from every layer that enforces one. */
export function limitEvidence(config) {
  const m = config.manifest, f = config.environment.files, enrollment = rj(f.enrollment), bundle = rj(f.bundle), runtime = rj(f.runtime), host = rj(config.mac.hostFile);
  const price = rj(config.generation.priceCardFile), { validUntil: _v, revision: _r, ...prices } = price;
  const { pricingRevision: _p, ...spendPlan } = runtime.connection.spendPlan;
  return { manifest: m.limits, factoryHostedLimits: host.hostedLimits, enrollment: { maxCostMicrousd: enrollment.maxCostMicrousd, maxDurationSeconds: enrollment.maxDurationSeconds },
    bundleStages: bundle.template.plan.stages.map(s => ({ ceiling: s.workCeilingMicrousd, reserve: s.operations.map(o => o.reserveMicrousd) })),
    spendPlan, profileLimits: rj(f.profile).limits,
    capabilities: config.capability.approvedCapabilities, capabilityFacts: hash(config.capability.evidence.facts), destinations: hash(config.capability.destinations),
    prices, model: runtime.engineering?.model ?? null, confirmationInstallation: hash(config.missioncontrol.confirmationInstallation),
    permitKeys: enrollment.permitKeys.map(k => k.keyId), relayGrant: bundle.relay.grant.permissions };
}

/** Peers are read, never written: owner and Tester 2 deployments and every non-Tester-1 MissionControl map entry. */
export async function peerEvidence(config, mcStateFile) {
  const v = vercelClient(config.publication), out = {};
  for (const [name, origin] of [['owner', 'https://sofie-personal-agent.vercel.app'], ['tester-2', config.registry.find(r => r.installationId === 'tester-2').origin]]) {
    const a = await v.alias(origin); out[name + 'Deployment'] = a.deploymentId;
  }
  const mc = convexClient(config.missioncontrol), own = new Set([config.manifest.installationId]), mine = new Set();
  const st = rj(mcStateFile);
  for (const c of [st.ids?.connectionId, ...(st.previousConnections ?? []).map(p => p.connectionId)]) if (c) mine.add(c);
  for (const name of ['MC_SOFIE_CONFIRMATION_INSTALLATIONS', 'MC_SOFIE_CONFIRMATION_SUBMITTER_SECRETS', 'MC_SOFIE_CONNECTION_SECRETS', 'MC_SOFIE_FACTORY_RESULT_PINS']) {
    const map = await mc.envGet(name), entries = map.installations ?? map;
    out[name] = hash(Object.fromEntries(Object.entries(entries).filter(([k]) => !own.has(k) && !mine.has(k)))); // digests only
  }
  return out;
}
