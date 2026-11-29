import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { asSchema } from 'ai';
const { execute } = vi.hoisted(() => ({ execute: vi.fn() }));
vi.mock('../lib/missioncontrol.ts', () => ({ executeEnterpriseTool: execute }));
import definition from './mission_control.ts';
import { missionControlToolInput } from '../../lib/missioncontrol/prepare-execution.ts';

// Exercise the pinned framework's actual lowering, including its object-closing behavior.
const require = createRequire(import.meta.url);
const schemaModule = pathToFileURL(resolve(dirname(require.resolve('eve/tools')), '../../tools/schema.js')).href;
const { toInputSchema, toModelSchema } = await import(/* @vite-ignore */ schemaModule);
const schema = asSchema(toModelSchema(toInputSchema(definition.inputSchema), 'input'));
const digest = 'sha256:' + 'a'.repeat(64);
const inputs = [
  { operation:'enterprise.inspect',intentKey:'owner-read',proposalId:null },
  { operation:'enterprise.propose',intentKey:'owner-proposal',proposal:{ title:'Owner test',objective:'Inspect a draft',workstreams:['Review','Verify'],milestones:['Owner review'],stopCondition:'Stop before execution',budgetMicrousd:0 } },
  { operation:'enterprise.submit',proposalId:'proposal',proposalDigest:digest },
  { operation:'enterprise.read',proposalId:'proposal',missionId:'mission',expectedPlanDigest:null },
  { operation:'enterprise.result',missionId:'mission',expectedPlanDigest:digest },
  { operation:'enterprise.prepare_execution',proposalId:'proposal',workOrderId:'order',expectedWorkOrderRevisionId:'revision',expectedPlanDigest:digest,idempotencyKey:'owner-check',workId:'11111111-1111-4111-8111-111111111111',expectedWorkVersion:1,expectedWorkGeneration:1 },
];
describe('MissionControl model schema', () => {
  beforeEach(() => vi.clearAllMocks());
  it('advertises an object root required by the live provider and keeps every operation valid after framework lowering', async () => {
    const emitted=await schema.jsonSchema;
    expect(emitted.type).toBe('object');
    expect(emitted.anyOf).toBeUndefined();
    expect(emitted.oneOf).toBeUndefined();
    expect(emitted.allOf).toBeUndefined();
    expect(emitted).toMatchObject({required:['operation'],additionalProperties:false,properties:{proposal:{type:'object',additionalProperties:false}}});
    for (const input of inputs) expect((await schema.validate!(input)).success).toBe(true);
  });
  it.each([null,[],{operation:'enterprise.inspect'}, {...inputs[0],foreignOwner:'other'}, {...inputs[1],proposal:{...inputs[1].proposal,budgetMicrousd:1}}, {...inputs[5],expectedWorkVersion:0}, {...inputs[0],intentKey:' owner-read'}, {...inputs[0],proposalId:'other'}])('rejects invalid input without calling the gateway: %j', async input => {
    expect((await schema.validate!(input)).success).toBe(false);
    expect(() => definition.execute(input as never,{} as never)).toThrow();
    expect(execute).not.toHaveBeenCalled();
  });
  it('delegates the same flat canonical input and context without changing owner approval or subagent availability', async () => {
    const input=missionControlToolInput.parse(inputs[0]),ctx={} as never;
    execute.mockResolvedValueOnce({executionAuthority:'NONE'});
    await expect(definition.execute(input,ctx)).resolves.toEqual({executionAuthority:'NONE'});
    expect(execute).toHaveBeenCalledWith(input,ctx);
    expect(definition.availableInSubagents).toBe(false);
  });
  it.each([
    [{operation:'enterprise.inspect',proposalId:'proposal'}, {operation:'enterprise.inspect',proposalId:'proposal',intentKey:null}],
    [{operation:'enterprise.inspect',intentKey:'owner-read'}, {operation:'enterprise.inspect',intentKey:'owner-read',proposalId:null}],
    [{operation:'enterprise.read',proposalId:'proposal',missionId:'mission'}, {operation:'enterprise.read',proposalId:'proposal',missionId:'mission',expectedPlanDigest:null}],
  ])('accepts model omissions of nullable selectors and delegates a strict canonical request: %j', async (input, canonical) => {
    expect((await schema.validate!(input)).success).toBe(true);
    execute.mockResolvedValueOnce({executionAuthority:'NONE'});
    const ctx={} as never;
    await definition.execute(input as never,ctx);
    expect(execute).toHaveBeenCalledWith(canonical,ctx);
  });
  it.each([
    {operation:'enterprise.inspect',proposalId:'proposal',proposalDigest:digest},
    {operation:'enterprise.read',proposalId:'proposal'},
    {operation:'enterprise.read',proposalId:'proposal',missionId:'mission',expectedPlanDigest:''},
    {operation:'enterprise.result',missionId:'mission'},
  ])('does not normalize missing required identities or fields from another operation: %j', async input => {
    expect((await schema.validate!(input)).success).toBe(false);
    expect(() => definition.execute(input as never,{} as never)).toThrow();
    expect(execute).not.toHaveBeenCalled();
  });
});
