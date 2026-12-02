import { withSofieToolPolicy } from "../lib/sofie-tool-policy.ts";
import { routineOwner } from "../lib/routine-owner.ts";
import { defineTool } from "eve/tools";
import { z } from "zod";
import { listRoutines } from "../lib/reminders-db.ts";

export default withSofieToolPolicy("list_routines", defineTool({ description: "List named recurring routines, including paused routines, next run, source result, and approval boundary.", inputSchema: z.object({}), execute: (_input,ctx) => listRoutines(routineOwner(ctx)) }));
