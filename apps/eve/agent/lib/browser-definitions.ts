import * as browser from "@agent-browser/eve/tools";
import { defineTool } from "eve/tools";
import { z } from "zod";

const navigate = defineTool({
  description: "Open a URL within the authorized browser session.",
  inputSchema: z.object({ url: z.url(), action: z.literal("goto").optional() }),
  execute: ({ url }, ctx) => browser.open.execute({ url }, ctx),
});
const get = defineTool({
  description: "Read the URL of the current browser page.",
  inputSchema: z.object({ property: z.literal("url") }),
  execute: (_input, ctx) => browser.get_url.execute({}, ctx),
});
const waitFor = defineTool({
  description: "Wait for matching content or for the browser page to load.",
  inputSchema: z.union([
    z.object({ selector: z.string(), timeoutMs: z.number().int().positive().optional() }),
    z.object({ text: z.string(), timeoutMs: z.number().int().positive().optional() }),
    z.object({ loadState: z.enum(["load", "domcontentloaded", "networkidle"]), timeoutMs: z.number().int().positive().optional() }),
  ]),
  execute: (input, ctx) => {
    const timeout = input.timeoutMs === undefined ? {} : { waitTimeoutMs: input.timeoutMs };
    if ("selector" in input) return browser.wait_for_selector.execute({ selector: input.selector, ...timeout }, ctx);
    if ("text" in input) return browser.wait_for_text.execute({ text: input.text, ...timeout }, ctx);
    return browser.wait_for_load.execute({ state: input.loadState, ...timeout }, ctx);
  },
});

export const browserDefinitions = {
  click: browser.click, fill: browser.fill, press_key: browser.press, select_option: browser.select,
  scroll: browser.scroll, close: browser.close, read: browser.read, find: browser.find,
  snapshot: browser.snapshot, screenshot: browser.screenshot,
  navigate, get, wait_for: waitFor,
};
