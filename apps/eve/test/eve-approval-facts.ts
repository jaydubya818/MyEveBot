import { emptySessionView, foldEvents, type JsonValue, type ReceivedEvent } from "eve/events";

export function approvalTestView(toolName: string, callId: string, input: JsonValue, approved: boolean) {
  const scope = { turnId: "turn_0", runId: "run_0" };
  const optionId = approved ? "approve" : "deny";
  const facts: Omit<ReceivedEvent, "meta">[] = [
    { type: "turn.started", data: { turnId: scope.turnId, cause: { deliveryIds: ["message"] }, follows: null } },
    { type: "model.requested", data: { runId: scope.runId, owner: { turnId: scope.turnId } } },
    { type: "call.requested", scope, data: { callId, owner: { runId: scope.runId }, input, capability: { kind: "tool", name: toolName } } },
    { type: "interaction.opened", scope, data: { interactionId: "approval", subject: { callId }, request: { kind: "approval", prompt: "Approve?" } } },
    { type: "response.submitted", scope, data: { responseId: "answer", interactionId: "approval", deliveryId: "response", value: { optionId } } },
    { type: "interaction.settled", scope, data: { interactionId: "approval", outcome: approved ? "accepted" : "declined", cause: { responseId: "answer" }, response: { optionId } } },
  ];
  const wire = facts.map((fact, line) => ({
    ...fact, meta: { position: { line, index: 0 }, endOfLine: true, at: "2026-12-01T00:00:00Z" },
  }));
  return foldEvents(emptySessionView(), wire as ReceivedEvent[]);
}
