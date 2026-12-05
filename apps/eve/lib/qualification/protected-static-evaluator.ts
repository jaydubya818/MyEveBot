import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { readFile, mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { chromium } from '@playwright/test';
import { exportStaticBuild, createBoundedDockerRunner } from './static-build-export.ts';
import { StaticArtifactCandidate } from '../../../../packages/myapps/src/static-artifact.ts';
import type { StagedArtifact } from './artifact-staging.ts';
import type { VerifierCandidate } from './verifier-service.ts';

const exec = promisify(execFile), sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
export const genericEvaluatorConfigSchema = z.object({ repository: z.string().startsWith('/'), image: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  mode: z.enum(['GENERIC', 'TASK_MANAGER']).default('GENERIC'),
  nodeVersion: z.string().regex(/^v24\.\d+\.\d+$/), lockSha256: z.string().regex(/^[a-f0-9]{64}$/), packageSha256: z.string().regex(/^[a-f0-9]{64}$/),
  browserExecutable: z.string().startsWith('/'), browserSha256: z.string().regex(/^[a-f0-9]{64}$/), docker: z.string().startsWith('/').optional() }).strict();
export type GenericEvaluatorConfig = z.infer<typeof genericEvaluatorConfigSchema>;
export class GenericCheckFailed extends Error {}

/** Keep Chrome in this evaluator's owned process group; a parent deadline must be able to kill it too. */
async function ownedBrowser(executablePath: string) {
  const profile = await mkdtemp(join(tmpdir(), 'myeve-protected-browser-'));
  const child = spawn(executablePath, ['--headless=new', '--no-first-run', '--no-default-browser-check', '--remote-debugging-address=127.0.0.1',
    '--remote-debugging-port=0', '--user-data-dir=' + profile, 'about:blank'], { detached: false, stdio: ['ignore', 'ignore', 'pipe'] });
  const exited = new Promise<void>(resolve => { child.once('exit', () => resolve()); child.once('error', () => resolve()); });
  let browser: Awaited<ReturnType<typeof chromium.connectOverCDP>> | undefined;
  const close = async () => {
    try { await browser?.close(); } finally { if (child.exitCode === null) child.kill('SIGKILL'); await exited; await rm(profile, { recursive: true, force: true }); }
  };
  try {
    const endpoint = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('GENERIC_BROWSER_START')), 15000);
      let output = '';
      const finish = (error?: Error, value?: string) => { clearTimeout(timer); error ? reject(error) : resolve(value!); };
      child.once('error', () => finish(Error('GENERIC_BROWSER_START'))); child.once('exit', () => finish(Error('GENERIC_BROWSER_EXIT')));
      child.stderr.on('data', bytes => { output = (output + bytes).slice(-65536); const match = /DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[-\w]+)/.exec(output); if (match) finish(undefined, match[1]); });
    });
    browser = await chromium.connectOverCDP(endpoint, { timeout: 15000 });
    return { browser, close };
  } catch (error) { await close(); throw error; }
}

/** Materialize regular Git blobs only, never extract an untrusted tar or run candidate-written tests. */
async function sourceFromGit(repository: string, candidate: VerifierCandidate, root: string) {
  const git = async (...args: string[]) => (await exec('git', ['-C', repository, ...args], { encoding: 'buffer', maxBuffer: 64 << 20, timeout: 30000,
    env: { PATH: process.env.PATH, NODE_ENV: 'production', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } })).stdout;
  if ((await git('rev-parse', `${candidate.commit}^{tree}`)).toString().trim() !== candidate.tree) throw Error('GENERIC_SOURCE_TREE');
  const entries = (await git('ls-tree', '-rz', candidate.commit)).toString('utf8').split('\0').filter(Boolean);
  if (!entries.length || entries.length > 4096) throw Error('GENERIC_SOURCE_LIMIT');
  let total = 0;
  for (const entry of entries) {
    const match = /^(100644|100755) blob ([a-f0-9]{40})\t(.+)$/.exec(entry);
    if (!match || match[3].split('/').some(part => !part || part === '.' || part === '..' || part === '.git' || /[\\\x00-\x1f]/.test(part))) throw Error('GENERIC_SOURCE_PATH');
    const bytes = await git('cat-file', 'blob', match[2]); total += bytes.length;
    if (total > 64 << 20) throw Error('GENERIC_SOURCE_LIMIT');
    const path = join(root, match[3]), parent = path.slice(0, path.lastIndexOf('/'));
    await mkdir(parent, { recursive: true, mode: 0o700 }); await writeFile(path, bytes, { flag: 'wx', mode: match[1] === '100755' ? 0o700 : 0o600 });
  }
}

/** Protected generic coverage: the pinned build and actual browser rendering, without a claim that requested behavior was tested. */
export async function checkGenericStaticPage(artifact: StagedArtifact, executablePath: string, mode: 'GENERIC' | 'TASK_MANAGER' = 'GENERIC'): Promise<void> {
  if (!artifact.files.length || artifact.files.length > 256 || artifact.files.some(file => !file.path.startsWith('dist/') ||
    file.path.split('/').some(part => !part || part === '.' || part === '..' || /[^A-Za-z0-9_.-]/.test(part)))) throw Error('GENERIC_ARTIFACT_PATH');
  for (const file of artifact.files) if (sha(await readFile(join(artifact.dir, file.path))) !== file.sha256) throw new GenericCheckFailed('PROTECTED_ARTIFACT_CHANGED');
  if (!artifact.files.some(f => f.path === 'dist/index.html')) throw new GenericCheckFailed('PROTECTED_INDEX_MISSING');
  const files = new Map(artifact.files.map(file => [file.path.slice(5), file]));
  const mime: Record<string, string> = { html: 'text/html; charset=utf-8', js: 'application/javascript', css: 'text/css', json: 'application/json', svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', ico: 'image/x-icon', woff2: 'font/woff2' };
  const server = createServer(async (req, res) => {
    try {
      if (req.method !== 'GET') { res.writeHead(405); res.end(); return; }
      const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      const key = path === '/' ? 'index.html' : path.slice(1), file = files.get(key);
      if (!file) { res.writeHead(404); res.end(); return; }
      const bytes = await readFile(join(artifact.dir, file.path));
      if (sha(bytes) !== file.sha256) throw Error('changed');
      res.writeHead(200, { 'content-type': mime[key.split('.').at(-1)!] ?? 'application/octet-stream', 'cache-control': 'no-store',
        'content-security-policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'none'; object-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'" });
      res.end(bytes);
    } catch { res.writeHead(500); res.end(); }
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('GENERIC_LISTENER');
  const origin = `http://127.0.0.1:${address.port}`;
  let owned: Awaited<ReturnType<typeof ownedBrowser>> | undefined;
  try {
    owned = await ownedBrowser(executablePath);
    for (const viewport of mode === 'TASK_MANAGER' ? [{ width: 1280, height: 720 }] : [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
      const context = await owned.browser.newContext({ viewport, serviceWorkers: 'block', acceptDownloads: false });
      try {
        await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
        const page = await context.newPage(), errors: string[] = [];
        page.on('pageerror', () => errors.push('pageerror')); page.on('console', message => { if (message.type() === 'error') errors.push('console'); });
        page.on('response', response => { if (response.status() >= 400) errors.push('http'); });
        page.on('requestfailed', () => errors.push('network'));
        page.on('dialog', dialog => { errors.push('dialog'); void dialog.dismiss(); });
        const response = await page.goto(origin, { waitUntil: 'networkidle', timeout: 20000 });
        if (mode === 'TASK_MANAGER') {
          // Exact protected predicates from the scanned existing evaluator (legacy bytes SHA 344d785e…). Producer tests are not protected criteria.
          const text = (await page.locator('body').innerText()).toLowerCase();
          const inputs = await page.locator('input[type=text], input:not([type]), textarea').count(), buttons = await page.locator('button').count();
          if (!/task/.test(text) || inputs <= 0 || buttons <= 0) throw new GenericCheckFailed('PROTECTED_TASK_MANAGER');
          continue;
        }
        if (!response?.ok() || !await page.locator('body').isVisible() || !(await page.locator('body').innerText()).trim()) throw new GenericCheckFailed('GENERIC_PAGE_EMPTY');
        const controls = await page.locator('button,input:not([type=hidden]),select,textarea,[role=button]').evaluateAll(elements => {
          const rendered = elements.filter(el => !el.closest('[hidden],[aria-hidden=true]') && getComputedStyle(el).display !== 'none');
          return { total: elements.length, rendered: rendered.length, invalid: rendered.some(el => { const r = el.getBoundingClientRect(); return r.width <= 0 || r.height <= 0 || getComputedStyle(el).visibility === 'hidden'; }) };
        });
        if (errors.length || controls.invalid || (controls.total > 0 && controls.rendered === 0)) throw new GenericCheckFailed('GENERIC_BROWSER_CHECK');
      } finally { await context.close(); }
    }
  } finally { try { await owned?.close(); } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); } }
}

export async function evaluateGenericStatic(input: { candidate: VerifierCandidate; artifact?: StagedArtifact }, config: GenericEvaluatorConfig, containerName: string) {
  config = genericEvaluatorConfigSchema.parse(config);
  if ((config.mode === 'GENERIC' && !/^qdev-build-[a-f0-9]{16}$/.test(containerName)) || !input.artifact || sha(await readFile(config.browserExecutable)) !== config.browserSha256) throw Error('GENERIC_PROTECTED_CONFIG');
  if (config.mode === 'TASK_MANAGER') { await checkGenericStaticPage(input.artifact, config.browserExecutable, 'TASK_MANAGER'); return { outcome: 'PASS' as const, usedMicrousd: 0 }; }
  const root = await mkdtemp(join(tmpdir(), 'myeve-protected-build-'));
  try {
    await sourceFromGit(config.repository, input.candidate, root);
    const run = createBoundedDockerRunner({ docker: config.docker });
    const output = await exportStaticBuild({ sourceDir: root, pins: input.candidate, profileLockSha256: config.lockSha256,
      profilePackageSha256: config.packageSha256, image: config.image, nodeVersion: config.nodeVersion,
      docker: args => { const own = [...args], index = own.indexOf('--name'); if (index < 0) throw Error('GENERIC_CONTAINER'); own[index + 1] = containerName; return run(own); } });
    const retained = await StaticArtifactCandidate.retain(output.inventory, output.pins, output.load);
    if (retained.artifactDigest !== 'sha256:' + input.candidate.buildArtifactSha256 || retained.inventoryDigest !== input.artifact.inventoryDigest) throw new GenericCheckFailed('GENERIC_REBUILD_MISMATCH');
    await checkGenericStaticPage(input.artifact, config.browserExecutable);
    return { outcome: 'PASS' as const, usedMicrousd: 0 };
  } finally { await rm(root, { recursive: true, force: true }); }
}
