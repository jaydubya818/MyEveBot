import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { readJson } from './common.mjs';
import { relayRuntime } from './relay-runtime.mjs';
import { secretFile } from '../postgres.mjs';
import { requireThat } from '../workflow.mjs';

// Port of hosted-relay/host.mts: unchanged canonical Relay route handlers behind per-installation loopback transport.
const config = await readJson(process.argv[2]), m = config.manifest;
const { state, signer, resolver, load } = await relayRuntime(config);
const { configureV2PlatformBindings } = await load('lib/v2/platform-bindings.ts');
const { POST: lease } = await load('app/api/v2/runtime/capability-leases/route.ts');
const { POST: prepare } = await load('app/api/v2/runtime/capability-leases/prepare/route.ts');
const { POST: ownerFence } = await load('app/api/v2/control/capability-fences/route.ts');
const { db, withTransaction } = await load('lib/db.ts');
const { lockActiveAccount } = await load('lib/account-fence.ts');
const { advanceRelayPolicyFence, flushRelayPolicyFences } = await load('lib/v2/policy/ordering.ts');
const { sql } = createRequire(config.relay.repository + '/package.json')('drizzle-orm');
configureV2PlatformBindings({ signer, keyResolver: resolver, remoteCapabilityPreparation: { resourceResolver: { resolveOwnership: async () => ({
  name: 'resource.account_id', value: state.accountId, authoritative: true, observedAt: new Date().toISOString(),
  expiresAt: new Date(Date.now() + 60000).toISOString(), sourceRevision: m.installationId + ':1' }) } } });
const origin = `http://127.0.0.1:${m.ports.relay}`;
createServer(async (req, res) => {
  const send = (status, value) => { res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(value)); };
  try {
    const path = new URL(req.url, origin).pathname;
    if (req.method === 'GET' && ['/api/health', '/health'].includes(path)) { await db().execute(sql`SELECT 1`); return send(200, { ok: true, database: 'ready', installation: m.installationId }); }
    if (req.method !== 'POST') return send(405, { error: 'METHOD' });
    const chunks = []; let size = 0;
    for await (const bytes of req) { size += bytes.length; requireThat(size <= 70000, 'RELAY_BODY_TOO_LARGE'); chunks.push(bytes); }
    const body = Buffer.concat(chunks);
    if (path === '/owner-local/fence-bridge') {
      const { envelope } = JSON.parse(body.toString());
      const r = await fetch(`http://127.0.0.1:${m.ports.factory}/api/capability-admission/fence`, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
        headers: { authorization: 'Bearer ' + await secretFile(config.relay.factoryClientTokenFile), 'content-type': 'application/json' },
        body: JSON.stringify({ schema: 'factory-capability-fence/v1', envelope }) });
      return send(r.status, await r.json());
    }
    if (path === '/owner-local/admin/fence') {
      await withTransaction(async tx => { await lockActiveAccount(tx, state.accountId); await advanceRelayPolicyFence(tx, state.accountId); });
      await flushRelayPolicyFences(state.accountId); return send(200, { fenced: true });
    }
    const handler = path === '/api/v2/control/capability-fences' ? ownerFence : path === '/api/v2/runtime/capability-leases' ? lease : path === '/api/v2/runtime/capability-leases/prepare' ? prepare : null;
    if (!handler) return send(404, { error: 'NOT_FOUND' });
    const response = await handler(new Request(origin + path, { method: 'POST', headers: req.headers, body }));
    res.writeHead(response.status, Object.fromEntries(response.headers)); res.end(Buffer.from(await response.arrayBuffer()));
  } catch { send(503, { error: 'RELAY_HOST_UNAVAILABLE' }); }
}).listen(m.ports.relay, '127.0.0.1', () => console.log(JSON.stringify({ installationId: m.installationId, listening: origin })));
