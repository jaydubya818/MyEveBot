import { interactions, type SessionView } from "eve/events";
import type { ApprovalResponseContext } from "eve/tools/approval";

export function exactToolDecisions(view: SessionView, toolName: string) {
  return interactions(view).flatMap(interaction => {
    const { call, request, answer, outcome, status } = interaction;
    if (status !== "settled" || request.kind !== "approval" || call?.name !== toolName) return [];
    if (outcome === "accepted" && answer?.optionId === "approve") {
      return [{ callId: call.callId, input: call.input, approved: true }];
    }
    if (outcome === "declined" && answer?.optionId === "deny") {
      return [{ callId: call.callId, input: call.input, approved: false }];
    }
    return [];
  });
}

/** A different speaker, guest or service cannot settle the owner's exact action. */
export function ownToolApproval({ request, response }: ApprovalResponseContext<any>) {
  const requestedBy = request.principal;
  const answeredBy = response.principal;
  if (requestedBy?.principalType === "user" && answeredBy.principalType === "user" &&
      requestedBy.principalId === answeredBy.principalId &&
      requestedBy.authenticator === answeredBy.authenticator &&
      requestedBy.attributes.owner === "true" && answeredBy.attributes.owner === "true" &&
      requestedBy.attributes.role !== "guest" && answeredBy.attributes.role !== "guest") {
    return { status: "allowed" } as const;
  }
  return { status: "rejected", reason: "The requesting owner must answer this approval." } as const;
}
