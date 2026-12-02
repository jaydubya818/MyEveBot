import { defineHook, type HookContext, type HookEvent } from "eve/hooks";
import { executionIdentityFromAuth } from "../../lib/execution-auth.ts";
import { ownerChatRun } from "../lib/action-context.ts";
import { resolveSessionAgent } from "../lib/session-settings.ts";
import { qdevInstallation, qdevMessageRoute } from "../../lib/qualification/ingress.ts";
import { recordQdevTurn } from "../lib/qdev-turn.ts";

export async function onOwnerDelivery(event: Pick<HookEvent<"delivery.consumed">, "data">, ctx: HookContext) {
    const parts = event.data.parts;
    if (!parts.length) return;
    const message = parts.filter(part => part.kind === "text").map(part => part.text).join("");
    // QDEV installation: decide the route of this owner message once and record it for every step of the turn. A JOURNEY message
    // (build request, exact confirmation, or anything not admitted as chat) stays isolated: it must not recover or bind an owner-chat run.
    // A CHAT message is ordinary chat and binds its run below exactly as a non-QDEV installation does.
    if(qdevInstallation()){
      const text = parts.every(part => part.kind === "text") ? message : undefined;
      const record={...await qdevMessageRoute(ctx.session as never,text),turnId:event.data.turnId};
      recordQdevTurn(record);
      if(record.route!=="CHAT")return;
    }
    const caller=ctx.session.auth.current;
    if(caller?.attributes.myeveRetainedSummary!==undefined)return; // Observation must not renew an expired execution run or budget.
    if(!caller || caller.principalType!=="user" || caller.attributes.owner!=="true"
      || ctx.session.parent || executionIdentityFromAuth(ctx.session.auth) || caller.attributes.myeveRoleId)return;
    // A confirmation is not fresh work and must not create replacement authority.
    if(typeof message!=="string" || !message.trim() || /^(yes|no|approve|approved|deny|ok|okay)[.!]?$/i.test(message.trim()))return;
    const agent=await resolveSessionAgent({ownerId:caller.principalId,sessionId:ctx.session.id,auth:ctx.session.auth,primaryFallback:true});
    if(!agent)return;
    await ownerChatRun({ownerId:caller.principalId,sessionId:ctx.session.id,agentId:agent.id,recover:true,initialize:false});
}

export default defineHook({ events: { "delivery.consumed": onOwnerDelivery } });
