import { withSofieToolPolicy } from "../lib/sofie-tool-policy.ts";
import { defineTool } from "eve/tools";
import { ownerName } from "../lib/owner";
import { z } from "zod";

import { deleteWebhook } from "../lib/webhooks-db";

export default withSofieToolPolicy("delete_webhook", defineTool({
  description: `Delete an event-trigger webhook by id (find it with list_webhooks). The URL stops working immediately; remind ${ownerName()} to remove it from the sending service too.`,
  inputSchema: z.object({
    id: z.string().min(1),
  }),
  async execute({ id }) {
    const deleted = await deleteWebhook(id);
    if (deleted === null) {
      throw new Error(`No webhook with id ${id}. Use list_webhooks to see current ids.`);
    }
    return { id: deleted.id, name: deleted.name, deleted: true };
  },
}));
