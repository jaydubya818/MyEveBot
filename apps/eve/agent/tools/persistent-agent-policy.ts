import { defineDynamic } from "eve/tools";
import { sofieToolDenial, withSofieToolPolicy } from "../lib/sofie-tool-policy.ts";
import glob from "eve/tools/glob";
import grep from "eve/tools/grep";

// These direct filesystem tools have no separate authored definition.
export default defineDynamic(async ctx => {
  const [globDenied, grepDenied] = await Promise.all([
    sofieToolDenial("glob", ctx.session), sofieToolDenial("grep", ctx.session),
  ]);
  return {
    ...(globDenied ? {} : { glob: withSofieToolPolicy("glob", glob) }),
    ...(grepDenied ? {} : { grep: withSofieToolPolicy("grep", grep) }),
  };
});
