import { withSofieToolPolicy } from "../lib/sofie-tool-policy.ts";
import { defineTool } from 'eve/tools';
import { z } from 'zod';
import { ownerOnly } from '../lib/owner-gate.ts';
import { id, digest, proposal, normalizeMissionControlModelInput } from '../../lib/missioncontrol/contracts.ts';
import { executeEnterpriseTool } from '../lib/missioncontrol.ts';
import { prepareExecutionInput, missionControlToolInput } from '../../lib/missioncontrol/prepare-execution.ts';

// Providers require one object at the root. Conditional requirements stay in the canonical strict union.
const modelInput = z.object({
  ...prepareExecutionInput.partial().shape,
  operation:z.enum(['enterprise.inspect','enterprise.propose','enterprise.submit','enterprise.read','enterprise.result','enterprise.prepare_execution']),
  intentKey:id.nullable().optional(),proposalId:id.nullable().optional(),
  missionId:id.optional(),expectedPlanDigest:digest.nullable().optional(),
  proposalDigest:digest.optional(),proposal:proposal.optional(),
}).strict().refine(value=>missionControlToolInput.safeParse(normalizeMissionControlModelInput(value)).success,{message:'Use only fields for the chosen operation. Inspect requires exactly one of proposalId or intentKey; read requires proposalId and missionId.'});

export default withSofieToolPolicy("mission_control", defineTool({
  approval:ownerOnly,availableInSubagents:false,
  inputSchema:modelInput,
  description:'For an owner-requested software initiative spanning multiple workstreams and requiring enterprise governance, propose MissionControl. Direct and multi-agent tasks remain Sofie Native; bounded repository changes remain MyFactory. Prepare an inspectable proposal with a stable intentKey. Present its exact digest and Needs You decision. Inspect using exactly one of proposalId or intentKey, omitting the other selector and all unrelated fields. Submit requires proposalId and proposalDigest. Read requires proposalId and missionId; omit expectedPlanDigest to read the current Plan, or provide its exact digest. Only submit after the owner authorizes that digest in MissionControl; this tool cannot authorize it. Read the exact returned Mission and Plan revision to present WorkOrders, milestones, blockers and Quality Gate status. Do not infer enterprise acceptance from Factory success or claim a completed Result when NOT_AVAILABLE. Use enterprise.result with an owner-bound Mission and exact approved Plan digest to retrieve authenticated completed evidence. Present the returned explanation and exact identities; owner acceptance remains separate. Re-read on reconnect or expiry. Drafts have zero budget. In an operator-enrolled installation, use enterprise.prepare_execution to bind the current canonical MyEve Work to the exact Plan and WorkOrder revision for owner approval. Preparing this request never reserves money or starts execution; use the existing engineering_factory start only after approval.',
  label:{start:input=>input.operation==='enterprise.read'?'Read enterprise Mission status':'Prepare enterprise Mission'},
  execute:(input,ctx)=>executeEnterpriseTool(missionControlToolInput.parse(normalizeMissionControlModelInput(input)),ctx),
}));
