import { requireThat } from '../workflow.mjs';
import { secretFile } from '../postgres.mjs';
import { readJson, verifySource } from './common.mjs';

// Versioned replacement for verifier.sh: launch the existing verifier; never a second evaluator/Work engine.
const config = await readJson(process.argv[2]), m = config.manifest, cfg = config.mac.verifier;
await verifySource(config.mac.myeveRepository, m.sourceSha);
const profile = await readJson(cfg.profileFile), enrollment = await readJson(config.environment.files.enrollment), bundle = await readJson(config.environment.files.bundle);
requireThat(profile.assurance === 'PRIVATE_BETA_LOCAL' && profile.listenPort === m.ports.verifier && profile.evaluator.paid === false &&
  Date.parse(profile.notAfter) <= Math.min(enrollment.expiresAt, Date.parse(bundle.notAfter)) && Date.parse(profile.notAfter) > Date.now(), 'VERIFIER_INSTALLATION_WINDOW_MISMATCH');
process.env.MYEVE_QDEV_VERIFIER_ENABLED = 'true';
process.env.MYEVE_QDEV_VERIFIER_PROFILE = JSON.stringify(profile);
process.env[profile.signer.pemEnv] = await secretFile(cfg.signerFile);
process.env[profile.databaseUrlEnv] = await secretFile(cfg.databaseUrlFile);
const { startVerifierHost } = await import('../../../apps/eve/lib/qualification/verifier-host.ts');
const { pgExecutionDatabase } = await import('../../../apps/eve/lib/qualification/host-source.ts');
const host = await startVerifierHost({ database: pgExecutionDatabase });
requireThat(host && host.origin === `http://127.0.0.1:${m.ports.verifier}`, 'VERIFIER_LOOPBACK_ORIGIN_REQUIRED');
console.log(JSON.stringify({ installationId: m.installationId, listening: host.origin, profileSha256: host.profileSha256 }));
const stop = () => host.close().then(result => process.exit(result.clean ? 0 : 4), () => process.exit(4));
process.on('SIGINT', stop); process.on('SIGTERM', stop);
