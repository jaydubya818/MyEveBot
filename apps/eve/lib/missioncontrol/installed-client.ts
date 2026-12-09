import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { signedServiceCommand, type EnterpriseConfig } from './consumer.ts';
import { canonicalPermitJson, ownerEnrollmentSchema, type OwnerEnrollment, type ExecutionPermit } from './execution-permit.ts';
import type { SignedPolicyMessage } from '../../../../packages/capability-enforcement/src/ordering-wire.ts';

const envelope = z.object({message:z.string().min(1).max(16384),keyId:z.string().min(1).max(255),signature:z.string().min(1).max(128)}).strict();
export const capabilityPairSchema = z.object({myeve:envelope,relay:envelope}).strict();
export type CapabilityPair = z.infer<typeof capabilityPairSchema>;
export const capabilityPairDigest = (pair: CapabilityPair) => createHash('sha256').update(canonicalPermitJson(capabilityPairSchema.parse(pair))).digest('hex');

/** Configuration only selects an operator-enrolled owner. It never creates a binding. */
export function installedMissionControlConfig(value: unknown, ownerId: string, env: NodeJS.ProcessEnv = process.env,
  purpose:'admission'|'control'='admission'): EnterpriseConfig & {purpose:'admission'|'control'} {
  const e = ownerEnrollmentSchema.parse(value);
  const secret = env.MYEVE_MISSIONCONTROL_SECRET;
  if (env.MYEVE_MISSIONCONTROL_MODE !== 'APPROVED_NONPRODUCTION' || e.ownerId !== ownerId
    || env.MYEVE_OWNER_ID !== ownerId || env.MYEVE_MISSIONCONTROL_INSTALLATION_ID !== e.installationId
    || env.MYEVE_MISSIONCONTROL_CONNECTION_ID !== e.connectionId || env.MYEVE_MISSIONCONTROL_URL !== e.issuer
    || env.MYEVE_MISSIONCONTROL_AUDIENCE !== e.audience || !secret || secret.length < 32 || secret.length > 4096
    || secret !== secret.trim() || /[\r\n]/.test(secret)
    || (purpose==='admission'&&(e.revokedAt !== null || e.activeFrom > Date.now() || e.expiresAt <= Date.now())))
    throw Error('MISSIONCONTROL_INSTALLATION_UNAVAILABLE');
  return {endpoint:e.issuer,ownerId:e.ownerId,missionControlOwnerId:e.missionControlOwnerId,tenantId:e.tenantId,
    projectId:e.projectId,connectionId:e.connectionId,secret,purpose,environment:'APPROVED_NONPRODUCTION'};
}

/** No automatic retries, redirects or target URLs from request data. */
export class InstalledMissionControlClient {
  constructor(readonly config: EnterpriseConfig & {purpose:'admission'|'control'}, private readonly send: typeof fetch = fetch) {}
  private async command(path: 'readApproved'|'authorizeAdmission'|'readControl'|'acknowledgeControl'|'preparePermit'|'readStatus'|'requestCancel', capability: string, payload: unknown, commandId: string) {
    // Control purpose may only reduce authority or observe: fence read/ack, informational status, cancel.
    if(this.config.purpose==='control'&&!['readControl','acknowledgeControl','readStatus','requestCancel'].includes(path))throw Error('MISSIONCONTROL_CONTROL_ONLY');
    const packet = signedServiceCommand(this.config, capability, payload, commandId);
    const response = await this.send(this.config.endpoint + '/api/action', {
      method:'POST',redirect:'error',signal:AbortSignal.timeout(5000),headers:{'content-type':'application/json'},
      body:JSON.stringify({path:'sofieExecutionPermits:'+path,args:[packet],format:'convex_encoded_json'}),
    });
    if (!response.ok || !response.body) throw Error('MISSIONCONTROL_RESPONSE_UNAVAILABLE');
    const reader=response.body.getReader(), chunks:Uint8Array[]=[]; let size=0;
    try { for (;;) {
      const next=await reader.read(); if(next.done)break;
      size+=next.value.length;if(size>65536)throw Error('MISSIONCONTROL_RESPONSE_TOO_LARGE');chunks.push(next.value);
    } } finally { await reader.cancel(); }
    let value: unknown;
    try { value=JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw Error('MISSIONCONTROL_RESPONSE_INVALID'); }
    const result=z.object({status:z.literal('success'),value:z.unknown(),logLines:z.array(z.string()).optional()}).strict().safeParse(value);
    if (!result.success) throw Error('MISSIONCONTROL_COMMAND_DENIED');
    return result.data.value;
  }
  async readApproved(work: ExecutionPermit['work'], request: {commandId:string;admissionCommandId:string;challenge:string}) {
    const response=await this.command('readApproved','enterprise.readApprovedPermit',{
      schema:'mc-approved-permit-read/v1',connectionId:this.config.connectionId,work,
      admissionCommandId:request.admissionCommandId,challenge:request.challenge,
    },request.commandId);
    return z.object({permit:z.unknown(),capabilityChallenge:envelope}).strict().parse(response);
  }
  async prepare(input:{proposalId:string;workOrderId:string;expectedWorkOrderRevisionId:string;expectedPlanDigest:string;
    idempotencyKey:string;work:ExecutionPermit['work'];admission:ExecutionPermit['admission']},commandId:string) {
    const response=await this.command('preparePermit','enterprise.preparePermit',{
      schema:'mc-permit-request/v1',connectionId:this.config.connectionId,projectId:this.config.projectId,...input,
    },commandId);
    return z.object({requestId:z.string().min(1).max(200),status:z.literal('OWNER_APPROVAL_REQUIRED')}).strict().parse(response);
  }
  async authorize(permit: ExecutionPermit, permitSha256:string, pair:CapabilityPair, request:{commandId:string;challenge:string}) {
    return this.command('authorizeAdmission','enterprise.authorizeAdmission',{
      schema:'mc-admission-challenge/v1',connectionId:this.config.connectionId,permitId:permit.permitId,permitSha256,
      challenge:request.challenge,work:permit.work,capabilityPermits:capabilityPairSchema.parse(pair),
    },request.commandId);
  }
  async readControl(permitId:string,commandId:string) {
    return this.command('readControl','enterprise.readPermitControl',{
      schema:'mc-permit-control-read/v1',connectionId:this.config.connectionId,permitId,
    },commandId);
  }
  async acknowledgeControl(acknowledgment:{schema:'mc-permit-control-ack/v1';connectionId:string;permitId:string;sequence:number;controlDigest:string;
    authority:'FENCED'|'NEW_ADMISSIONS_DENIED';cleanup:'PENDING_BACKEND'|'CONFIRMED'},commandId:string) {
    if(acknowledgment.connectionId!==this.config.connectionId)throw Error('MISSIONCONTROL_CONTROL_DENIED');
    return this.command('acknowledgeControl','enterprise.acknowledgePermitControl',acknowledgment,commandId);
  }
  /** Read-only, informational view of MissionControl's permit/Mission/WorkOrder state. Grants no authority and is not signed. */
  async readStatus(permitId:string,commandId:string=randomUUID()):Promise<PermitStatus> {
    const value=permitStatusSchema.parse(await this.command('readStatus','enterprise.readPermitStatus',{
      schema:'mc-permit-status-read/v1',connectionId:this.config.connectionId,permitId,
    },commandId));
    if(value.permitId!==permitId||Math.abs(Date.now()-value.observedAt)>60000)throw Error('MISSIONCONTROL_RESPONSE_BINDING');
    return value;
  }
  /** Reduces authority only. Retries must reuse the same `correlationId`; MissionControl correlates by it, not by commandId. */
  async requestCancel(permitId:string,correlationId:string,reason:CancelReason,commandId:string=randomUUID()):Promise<PermitCancel> {
    if(!/^[A-Za-z0-9._:-]{1,160}$/.test(correlationId)||!CANCEL_REASONS.includes(reason))throw Error('MISSIONCONTROL_CONTROL_DENIED');
    const value=permitCancelSchema.parse(await this.command('requestCancel','enterprise.requestPermitCancel',{
      schema:'mc-permit-cancel-request/v1',connectionId:this.config.connectionId,permitId,correlationId,reason,
    },commandId));
    if(value.permitId!==permitId||value.correlationId!==correlationId)throw Error('MISSIONCONTROL_RESPONSE_BINDING');
    return value;
  }
}

const text200=z.string().min(1).max(200);
/** Exact shape of convex/sofieExecutionPermitState.ts `readStatus` (mc-permit-status/v1). Informational and unsigned. */
export const permitStatusSchema=z.object({schema:z.literal('mc-permit-status/v1'),permitId:text200,permitSha256:z.string().max(200),missionId:text200,planId:text200,
  workOrderId:text200,workOrderRevisionId:text200,work:z.record(z.string(),z.unknown()),status:z.enum(['OWNER_APPROVED','EXPIRED','REVOKED','NEW_ADMISSIONS_DENIED']),
  mission:z.object({state:z.string().nullable(),planCurrent:z.boolean()}).strict(),workOrder:z.object({state:z.string().nullable(),revisionCurrent:z.boolean()}).strict(),
  admissions:z.object({commandIds:z.array(z.string().max(200)).max(100),truncated:z.boolean()}).strict(),
  control:z.object({sequence:z.number().int().positive(),operation:z.enum(['revoke','disable_new']),reason:z.string().max(200),requestedAt:z.number(),
    authority:z.string().max(100),cleanup:z.string().max(100)}).strict().nullable(),observedAt:z.number(),executionAuthority:z.literal('NONE')}).strict();
export type PermitStatus=z.infer<typeof permitStatusSchema>;
/** Exact shape of `requestCancel` (mc-permit-cancel/v1). */
export const permitCancelSchema=z.object({schema:z.literal('mc-permit-cancel/v1'),permitId:text200,correlationId:text200,replay:z.boolean(),admission:z.literal('DENIED_NEW_PERMITS'),
  control:z.object({sequence:z.number().int().positive(),operation:z.enum(['revoke','disable_new'])}).strict().nullable(),authority:z.string().max(100),cleanup:z.string().max(100),
  mission:z.literal('UNCHANGED'),workOrder:z.literal('UNCHANGED'),accounting:z.literal('UNCHANGED'),executionAuthority:z.literal('NONE')}).strict();
export type PermitCancel=z.infer<typeof permitCancelSchema>;
export const CANCEL_REASONS=['OWNER_CANCELED_WORK','WORK_ABANDONED'] as const;
export type CancelReason=typeof CANCEL_REASONS[number];

export interface CapabilityPairIssuer {
  /** Issue using existing canonical MyEve policy admission and Relay lease checks. */
  issue(challenge: SignedPolicyMessage, enrollment: OwnerEnrollment): Promise<CapabilityPair>;
}
