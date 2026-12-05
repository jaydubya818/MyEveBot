/** Actual headless browser checks over synthetic static bytes. No user browser, Docker, provider or hosted success claim. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, chmod } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { checkGenericStaticPage, evaluateGenericStatic } from '../lib/qualification/protected-static-evaluator.ts';
import { protectedEvaluatorRegistry } from '../lib/qualification/protected-evaluator-registry.ts';
import { StaticArtifactCandidate } from '../../../packages/myapps/src/static-artifact.ts';

const sha = x => createHash('sha256').update(x).digest('hex');
const browser = process.env.MYEVE_TEST_BROWSER;
async function page(html, check) {
  const dir = await mkdtemp(join(tmpdir(), 'protected-page-test-'));
  try {
    await mkdir(join(dir, 'dist'));
    const bytes = Buffer.from('<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,"><body>' + html + '</body>');
    await writeFile(join(dir, 'dist/index.html'), bytes);
    await check({ dir, artifactSha256: sha(bytes), inventoryDigest: 'sha256:' + sha(bytes), files: [{ path: 'dist/index.html', bytes: bytes.length, sha256: sha(bytes) }] });
  } finally { await rm(dir, { recursive: true, force: true }); }
}
test('versioned registry routes the exact live Golden request and a different request to separate pinned evaluators', async () => {
  const file = new URL('../lib/qualification/protected-evaluators.registry.json', import.meta.url), bytes = await readFile(file);
  const executableSha = sha(await readFile(process.execPath));
  const evaluatorPath = new URL('../lib/qualification/protected-static-evaluator.ts', import.meta.url).pathname;
  const evaluatorSha = sha(await readFile(evaluatorPath));
  const registry = protectedEvaluatorRegistry({ file: file.pathname, sha256: sha(bytes), commands: Object.fromEntries(['static-browser-v1', 'golden-task-manager-v1'].map(id => [id,
    { command: process.execPath, sha256: executableSha, args: [], files: [{ path: evaluatorPath, sha256: evaluatorSha }] }])) }, () => ({ run: async () => { throw Error('registry test must not run evaluator'); } }));
  const golden = 'Build a React task management application with the ability to create, edit, complete, and delete tasks.';
  assert.equal(sha(golden), '749786900100459dae5b2730b830992d61c74b28a78da0c934ac69aee1302da5');
  assert.equal(registry.select(sha(golden), 'a'.repeat(64)).id, 'golden-task-manager-v1');
  assert.equal(registry.select(sha('Build a calculator.'), 'b'.repeat(64)).criteria, 'GENERIC');
});
test('generic browser coverage renders desktop and mobile controls', { skip: !browser }, () => page('<h1>Calculator</h1><input><button>Calculate</button>', artifact => checkGenericStaticPage(artifact, browser)));
test('generic coverage refuses page errors', { skip: !browser }, () => page('<h1>Calculator</h1><button>Calculate</button><script>throw Error("fixture")</script>', artifact => assert.rejects(checkGenericStaticPage(artifact, browser), /GENERIC_BROWSER_CHECK/)));
test('generic coverage refuses invisible controls', { skip: !browser }, () => page('<h1>Calculator</h1><button style="width:0;height:0;padding:0;border:0">Calculate</button>', artifact => assert.rejects(checkGenericStaticPage(artifact, browser), /GENERIC_BROWSER_CHECK/)));
test('Golden coverage preserves existing task text, input and button predicates, without claiming producer tests are protected', { skip: !browser }, async () => {
  await page('<h1>Tasks</h1><input><button>Add</button><script>console.error("legacy evaluator did not gate this")</script>', artifact => checkGenericStaticPage(artifact, browser, 'TASK_MANAGER'));
  await page('<h1>Tasks</h1><button>Add</button>', artifact => assert.rejects(checkGenericStaticPage(artifact, browser, 'TASK_MANAGER'), /PROTECTED_TASK_MANAGER/));
});
test('changed artifact bytes refuse before a browser is opened', async () => page('<h1>Tasks</h1><input><button>Add</button>', async artifact => {
  await writeFile(join(artifact.dir, 'dist/index.html'), 'tampered');
  await assert.rejects(checkGenericStaticPage(artifact, '/nonexistent'), /PROTECTED_ARTIFACT_CHANGED/);
}));

test('generic composition captures a real Git tree, uses the canonical bounded export, compares exact bytes and renders; a changed build refuses', { skip: !browser }, async () => {
  const root=await mkdtemp(join(tmpdir(),'generic-composition-'));
  try {
    const repository=join(root,'repo'), staged=join(root,'staged'); await mkdir(repository); await mkdir(join(staged,'dist'),{recursive:true});
    const pkg=Buffer.from('{"name":"synthetic-protected-fixture"}'),lock=Buffer.from('{"lockfileVersion":3}');
    await writeFile(join(repository,'package.json'),pkg);await writeFile(join(repository,'package-lock.json'),lock);await writeFile(join(repository,'index.html'),'source fixture');
    const git=(...args)=>execFileSync('git',['-C',repository,...args],{encoding:'utf8'}).trim();
    git('init','--quiet');git('add','.');git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','--quiet','-m','Synthetic protected rebuild source');
    const commit=git('rev-parse','HEAD'),tree=git('rev-parse','HEAD^{tree}');
    const bytes=Buffer.from('<!doctype html><link rel="icon" href="data:,"><h1>Calculator</h1><input><button>Calculate</button>');
    await writeFile(join(staged,'dist/index.html'),bytes);
    const archive=execFileSync('tar',['--format=ustar','-cf','-','-C',staged,'dist']);
    const archiveFile=join(root,'fixture.tar'),log=join(root,'docker-args.json'),docker=join(root,'fixture-docker');await writeFile(archiveFile,archive);
    // Simulator for the external Docker boundary only. Canonical export/lease/hash checks and actual browser are real.
    await writeFile(docker,'#!'+process.execPath+'\nimport {readFileSync,writeFileSync} from "node:fs";writeFileSync('+JSON.stringify(log)+',JSON.stringify(process.argv.slice(2)));process.stdout.write(readFileSync('+JSON.stringify(archiveFile)+'));');await chmod(docker,0o700);
    const inventory={schema:'myeve.dashboard.build-inventory/v1',scope:'BROWSER_BUILD_ONLY',sourceCommit:commit,sourceTree:tree,lockSha256:sha(lock),node:'v24.18.1',
      files:[{path:'dist/index.html',bytes:bytes.length,sha256:sha(bytes)}],independentVerification:'NOT_ESTABLISHED',signedResult:false,releaseQualified:false};
    const artifact=await StaticArtifactCandidate.retain(inventory,{sourceCommit:commit,sourceTree:tree,lockSha256:sha(lock)},async()=>bytes);
    const candidate={commit,tree,buildArtifactSha256:artifact.artifactDigest.slice(7)},stored={dir:staged,artifactSha256:candidate.buildArtifactSha256,inventoryDigest:artifact.inventoryDigest,files:inventory.files};
    const config={repository,image:'sha256:'+'a'.repeat(64),nodeVersion:'v24.18.1',lockSha256:sha(lock),packageSha256:sha(pkg),browserExecutable:browser,browserSha256:sha(await readFile(browser)),docker,mode:'GENERIC'};
    assert.deepEqual(await evaluateGenericStatic({candidate,artifact:stored},config,'qdev-build-'+'a'.repeat(16)),{outcome:'PASS',usedMicrousd:0});
    const args=JSON.parse(await readFile(log,'utf8'));assert.equal(args[args.indexOf('--network')+1],'none');assert(args.includes('--pull=never'));assert(args.includes('--read-only'));
    assert.equal(args[args.indexOf('--name')+1],'qdev-build-'+'a'.repeat(16));
    await assert.rejects(evaluateGenericStatic({candidate:{...candidate,buildArtifactSha256:'b'.repeat(64)},artifact:{...stored,artifactSha256:'b'.repeat(64)}},config,'qdev-build-'+'b'.repeat(16)),/GENERIC_REBUILD_MISMATCH/);
  } finally {await rm(root,{recursive:true,force:true});}
});
