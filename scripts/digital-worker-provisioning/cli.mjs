#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { provision, verify, rollback, requireThat } from './workflow.mjs';
import { fileStore } from './store.mjs';

// Invoked by the existing integration owner or, subsequently, the Digital Worker Builder's authorized operator operation.
// Provider modules are local owner code, never loaded from a worker request or an external URL.
const [flag, installationId, configPath] = process.argv.slice(2);
const command = flag?.replace(/^--/, '');
try {
  requireThat(['plan', 'apply', 'verify', 'rollback'].includes(command) && installationId && configPath, 'USAGE_MODE_INSTALLATION_CONFIG');
  const config = JSON.parse(await readFile(resolve(configPath), 'utf8'));
  requireThat(config.adapterModule?.startsWith('/'), 'ABSOLUTE_LOCAL_ADAPTER_MODULE_REQUIRED');
  const manifest = config.manifest;
  requireThat(manifest.installationId === installationId, 'INSTALLATION_ARGUMENT_MISMATCH');
  const module = await import(pathToFileURL(config.adapterModule).href);
  const store = fileStore(config.stateDirectory, config.sharedLockDirectory, manifest.installationId);
  const adapters = await module.createAdapters(config);
  const args = { manifest, registry: config.registry, adapters, store, operator: process.env.MYEVE_INTEGRATION_OPERATOR };
  const state = command === 'rollback' ? await rollback(args) : command === 'verify' ? await verify(args) : await provision({ ...args, apply: command === 'apply' });
  console.log(JSON.stringify({ installationId: manifest.installationId, status: state.status, completed: Object.keys(state.completed), pending: state.planPending ?? [] }));
} catch (error) {
  console.error(JSON.stringify({ status: 'BLOCKED', code: /^[A-Z][A-Z_0-9]{1,100}$/.test(error.message) ? error.message : 'PROVISIONING_OPERATION_UNRESOLVED' }));
  process.exitCode = 1;
}
