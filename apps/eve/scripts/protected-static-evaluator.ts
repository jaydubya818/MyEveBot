// Protected process entry point. stdout contains one strict result; never run candidate-authored tests on the host.
import { readFile } from 'node:fs/promises';
import { evaluateGenericStatic, genericEvaluatorConfigSchema, GenericCheckFailed } from '../lib/qualification/protected-static-evaluator.ts';
const [configurationFile, flag, container] = process.argv.slice(2);
try {
  if (!configurationFile?.startsWith('/')) throw Error('configuration');
  const config = genericEvaluatorConfigSchema.parse(JSON.parse(await readFile(configurationFile, 'utf8')));
  if (config.mode === 'GENERIC' && flag !== '--container') throw Error('configuration');
  let raw = ''; for await (const chunk of process.stdin) { raw += chunk; if (Buffer.byteLength(raw) > 1048576) throw Error('input'); }
  const input = JSON.parse(raw);
  const result = await evaluateGenericStatic(input, config, container);
  process.stdout.write(JSON.stringify(result));
} catch (error) {
  process.stdout.write(JSON.stringify({ outcome: error instanceof GenericCheckFailed ? 'FAIL' : 'NOT_RUN', usedMicrousd: 0 }));
}
