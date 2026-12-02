import { defineDynamic } from "eve/skills";

import { resolveAssignedSkills, skillOwnerId } from "../../../lib/skill-manager";

export default defineDynamic((ctx) => resolveAssignedSkills(skillOwnerId(ctx.session.auth), "trust-resilience"));
