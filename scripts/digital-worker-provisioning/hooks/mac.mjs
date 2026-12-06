import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import { hash, requireThat, ProvisioningError } from '../workflow.mjs';
import { connect, secretFile } from '../postgres.mjs';
import { readJson, exists, run, http, receipt, verifySource } from './common.mjs';
import { pollerCredentialSha256 } from '../../../apps/eve/lib/engineering/factory-mailbox.ts';

const exec = promisify(execFile), xml = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
export function launchdPlist({ label, args, directory, logDirectory, path }) {
  requireThat(/^com\.myeve\.pb\.[a-z-]+\.[A-Za-z0-9_-]+$/.test(label) && args.every(a => typeof a === 'string'), 'INVALID_LAUNCHD_TARGET');
  return `<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict>` +
    `<key>Label</key><string>${xml(label)}</string><key>ProgramArguments</key><array>${args.map(a => '<string>' + xml(a) + '</string>').join('')}</array>` +
    `<key>WorkingDirectory</key><string>${xml(directory)}</string><key>EnvironmentVariables</key><dict><key>PATH</key><string>${xml(path)}</string></dict>` +
    `<key>Umask</key><integer>63</integer><key>KeepAlive</key><true/><key>RunAtLoad</key><true/>` +
    `<key>StandardOutPath</key><string>${xml(join(logDirectory, label + '.log'))}</string><key>StandardErrorPath</key><string>${xml(join(logDirectory, label + '.err'))}</string></dict></plist>`;
}
export function macClient() {
  return {
    async service(label) {
      try { return (await exec('launchctl', ['print', `gui/${process.getuid()}/${label}`])).stdout; }
      catch (e) { if (e.code === 113 && /Could not find service/i.test(e.stderr ?? '')) return null; throw new ProvisioningError('LAUNCHD_STATE_UNKNOWN'); }
    },
    async arguments(file) { return JSON.parse(await run('plutil', ['-extract', 'ProgramArguments', 'json', '-o', '-', file])); },
    async listeners(port) {
      try { return (await exec('lsof', ['-nP', '-a', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fpn'])).stdout; }
      catch (e) { if (e.code === 1 && !e.stdout) return ''; throw new ProvisioningError('PORT_STATE_UNKNOWN'); }
    },
    async bootstrap(file) { await run('launchctl', ['bootstrap', `gui/${process.getuid()}`, file]); },
    async image(id) { return (await run('docker', ['image', 'inspect', id, '--format', '{{.Id}}'])).trim(); },
  };
}

/** A MyFactory local-v4 host config has no address field: local-v4-host.ts always listens on 127.0.0.1 (source pinned by factorySourceSha).
 * Opt in with hostAddressPath === null for that schema only; any other host must name its loopback address. inspect() still requires the live listener on 127.0.0.1. */
export function factoryLoopbackConfigured(cfg, host, port) {
  const at = path => path.split('.').reduce((value, key) => value?.[key], host);
  const loopback = cfg.hostAddressPath === null ? host?.schema === 'myfactory-local-v4-host/v1' : typeof cfg.hostAddressPath === 'string' && at(cfg.hostAddressPath) === '127.0.0.1';
  return loopback && typeof cfg.hostPortPath === 'string' && at(cfg.hostPortPath) === port;
}

export function factoryHook(config, client = macClient()) {
  const m = config.manifest, cfg = config.mac;
  const definitions = () => [
    ['factory-host', [cfg.node, join(cfg.factoryRepository, 'scripts/local-v4-host.mjs'), 'start', cfg.hostFile], cfg.factoryRepository, m.ports.factory],
    ['poller', [cfg.node, join(cfg.factoryRepository, 'scripts/mailbox-poller.mjs'), cfg.pollerFile], cfg.factoryRepository, null],
    ['verifier', [cfg.node, '--import', 'tsx', new URL('./verifier-host.mjs', import.meta.url).pathname, cfg.configurationFile], cfg.myeveRepository, m.ports.verifier],
    ['relay', [cfg.node, '--import', 'tsx', new URL('./relay-host.mjs', import.meta.url).pathname, cfg.configurationFile], cfg.relayRepository, m.ports.relay],
    ['mac-worker', [cfg.node, '--import', 'tsx', join(cfg.myeveRepository, 'apps/eve/scripts/private-beta/hosted-mac-worker.ts'), cfg.macWorkerFile], join(cfg.myeveRepository, 'apps/eve'), null],
  ].map(([kind, args, directory, port]) => ({ kind, args, directory, port, label: `com.myeve.pb.${kind}.${m.installationId}` }));
  async function validate() {
    requireThat(['node', 'path', 'configurationFile', 'myeveRepository', 'launchAgentsDirectory', 'logDirectory'].every(k => typeof cfg[k] === 'string' && cfg[k].length), 'MAC_SERVICE_CONFIGURATION_REQUIRED');
    await verifySource(cfg.factoryRepository, cfg.factorySourceSha);
    await verifySource(cfg.relayRepository, cfg.relaySourceSha);
    requireThat(cfg.factoryLedgerFile === join(m.resources.factoryData, 'factory.sqlite'), 'FACTORY_DATA_BINDING_REQUIRED');
    const host = await readJson(cfg.hostFile);
    requireThat(factoryLoopbackConfigured(cfg, host, m.ports.factory), 'FACTORY_LOOPBACK_CONFIGURATION_REQUIRED');
    requireThat(host.hostedLimits?.maxWorkMicrousd <= m.limits.perWorkMicrousd && host.hostedLimits?.monthlyBudgetMicrousd <= m.limits.monthlyMicrousd, 'FACTORY_APPROVED_LIMITS_REQUIRED');
    for (const image of [host.verificationImage, host.worker?.meteredContainer?.imageId])
      requireThat(/^sha256:[a-f0-9]{64}$/.test(image ?? '') && await client.image(image) === image, 'EXISTING_PINNED_IMAGE_REQUIRED');
    for (const path of [cfg.pollerFile, cfg.macWorkerFile, cfg.hostFile]) await secretFile(path);
  }
  async function poller() {
    const c = await connect(config.database.urlFile, m.resources.appDatabase);
    try { return (await c.query('SELECT owner_id,credential_sha256,revoked_at FROM factory_mailbox_pollers WHERE installation_id=$1', [m.installationId])).rows[0]; }
    finally { await c.end(); }
  }
  return {
    async inspect() {
      await validate();
      const p = await poller(), credentialDigest = pollerCredentialSha256(await secretFile(cfg.pollerCredentialFile));
      if (p) requireThat(p.owner_id === m.ownerId && p.credential_sha256 === credentialDigest && !p.revoked_at, 'POLLER_BINDING_CONFLICT');
      let ready = !!p;
      for (const d of definitions()) {
        const installed = join(cfg.launchAgentsDirectory, d.label + '.plist'), status = await client.service(d.label);
        if (status) {
          requireThat(await exists(installed) && hash(await client.arguments(installed)) === hash(d.args), 'EXISTING_SERVICE_ARGUMENTS_CONFLICT');
          if (d.port) {
            const listeners = await client.listeners(d.port), pid = /\bpid = (\d+)/.exec(status)?.[1];
            requireThat(!listeners || (pid && listeners.split('\n').every(l => !l.startsWith('p') || l === 'p' + pid) && listeners.split('\n').every(l => !l.startsWith('n') || l === `n127.0.0.1:${d.port}`)), 'SERVICE_PORT_CONFLICT');
          }
          ready &&= /state = running/.test(status);
        } else {
          if (d.port) requireThat(!(await client.listeners(d.port)).trim(), 'SERVICE_PORT_CONFLICT');
          ready = false;
        }
      }
      if (ready) {
        requireThat((await http(`http://127.0.0.1:${m.ports.factory}/api/health`)).status === 'ok', 'FACTORY_HEALTH_REQUIRED');
        requireThat((await http(`http://127.0.0.1:${m.ports.relay}/api/health`)).installation === m.installationId, 'RELAY_HOST_IDENTITY_REQUIRED');
        return receipt(m, { labels: definitions().map(d => d.label), ports: m.ports });
      }
      return { status: 'MISSING' };
    },
    async ensure() {
      await validate();
      const c = await connect(config.database.urlFile, m.resources.appDatabase);
      try { await c.query('INSERT INTO factory_mailbox_pollers(installation_id,owner_id,credential_sha256) VALUES($1,$2,$3) ON CONFLICT(installation_id) DO NOTHING', [m.installationId, m.ownerId, pollerCredentialSha256(await secretFile(cfg.pollerCredentialFile))]); }
      finally { await c.end(); }
      await mkdir(cfg.launchAgentsDirectory, { recursive: true }); await mkdir(cfg.logDirectory, { recursive: true, mode: 0o700 });
      for (const d of definitions()) if (!await client.service(d.label)) {
        if (d.port) requireThat(!(await client.listeners(d.port)).trim(), 'SERVICE_PORT_CONFLICT');
        const file = join(cfg.launchAgentsDirectory, d.label + '.plist');
        requireThat(!await exists(file) || hash(await client.arguments(file)) === hash(d.args), 'EXISTING_SERVICE_ARGUMENTS_CONFLICT');
        await writeFile(file, launchdPlist({ ...d, path: cfg.path, logDirectory: cfg.logDirectory }), { mode: 0o600 });
        await run('plutil', ['-lint', file]); await client.bootstrap(file);
      }
    },
  };
}
