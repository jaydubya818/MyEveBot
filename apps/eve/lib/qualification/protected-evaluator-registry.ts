import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { processEvaluator, dockerRemoveCleanup, type ProcessEvaluatorConfig } from './verifier-runner.ts';
import { digest } from '../engineering/contract.ts';
import type { QuiescentEvaluator } from './verifier-service.ts';

const sha = z.string().regex(/^[a-f0-9]{64}$/);
export const protectedEvaluatorRegistrySchema = z.object({
  version: z.literal(1),
  generic: z.object({ id: z.literal('static-browser-v1'), criteria: z.literal('GENERIC'), specificationSha256: sha }).strict(),
  registered: z.array(z.object({ requestSha256: sha, evaluatorId: z.string().regex(/^[a-z][a-z0-9-]{1,80}$/),
    protectedSpecificationSha256: sha.optional(), evaluatorCodeSha256: sha.optional(), legacyProtectedSpecificationSha256: sha.optional(),
  }).strict().refine(e => Boolean(e.protectedSpecificationSha256 || e.evaluatorCodeSha256), 'An executable or specification pin is required')).max(100),
}).strict().refine(r => new Set(r.registered.map(e => e.requestSha256)).size === r.registered.length, 'Unique request digests required');
export type ProtectedEvaluatorRegistry = z.infer<typeof protectedEvaluatorRegistrySchema>;
export type ProtectedEvaluatorCommand = ProcessEvaluatorConfig & { sha256: string; files?: Array<{ path: string; sha256: string }> };
export type EvaluatorSelection = { id: string; criteria: 'GENERIC' | 'REQUEST_SPECIFIC'; specificationSha256: string; evaluator: QuiescentEvaluator };

/** Closed, versioned registry. There is no request-time registration or executable selection endpoint. */
export function protectedEvaluatorRegistry(input: { file: string; sha256: string; commands: Record<string, ProtectedEvaluatorCommand> },
  runner: (config: ProcessEvaluatorConfig) => QuiescentEvaluator = processEvaluator) {
  const bytes = readFileSync(input.file);
  if (createHash('sha256').update(bytes).digest('hex') !== input.sha256) throw Error('QDEV_EVALUATOR_REGISTRY_PIN');
  const registry = protectedEvaluatorRegistrySchema.parse(JSON.parse(bytes.toString('utf8')));
  const commands = new Map<string, QuiescentEvaluator>();
  for (const id of new Set([registry.generic.id, ...registry.registered.map(e => e.evaluatorId)])) {
    const command = input.commands[id];
    if (!command || createHash('sha256').update(readFileSync(command.command)).digest('hex') !== command.sha256) throw Error('QDEV_PROTECTED_EVALUATOR_PIN');
    for (const file of command.files ?? []) if (createHash('sha256').update(readFileSync(file.path)).digest('hex') !== file.sha256) throw Error('QDEV_PROTECTED_EVALUATOR_PIN');
    for (const entry of registry.registered.filter(e => e.evaluatorId === id && e.evaluatorCodeSha256))
      if (command.sha256 !== entry.evaluatorCodeSha256 && !command.files?.some(f => f.sha256 === entry.evaluatorCodeSha256)) throw Error('QDEV_PROTECTED_EVALUATOR_CODE');
    commands.set(id, id === 'static-browser-v1' ? { run(input, context) {
      const container = 'qdev-build-' + digest(input.candidate).slice(0, 16);
      return runner({ ...command, args: [...command.args, '--container', container], cleanup: dockerRemoveCleanup(container) }).run(input, context);
    } } : runner(command));
  }
  return {
    digest: input.sha256,
    select(requestSha256: string, protectedSpecificationSha256: string): EvaluatorSelection {
      const registered = registry.registered.find(e => e.requestSha256 === requestSha256);
      if (registered) {
        if (registered.protectedSpecificationSha256 && registered.protectedSpecificationSha256 !== protectedSpecificationSha256) throw Error('QDEV_PROTECTED_SPECIFICATION_PIN');
        return { id: registered.evaluatorId, criteria: 'REQUEST_SPECIFIC', specificationSha256: protectedSpecificationSha256, evaluator: commands.get(registered.evaluatorId)! };
      }
      return { id: registry.generic.id, criteria: 'GENERIC', specificationSha256: registry.generic.specificationSha256, evaluator: commands.get(registry.generic.id)! };
    },
  };
}
