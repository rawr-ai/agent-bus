import { prepareHostedCall } from "../model/policy";
import { module } from "../module";

export const prepareTool = module.prepareTool.handler(({ context, input }) => {
  const tool = context.tool;
  if (!tool || context.cancellation.aborted) return { refusal: "invalid" } as const;
  return prepareHostedCall(input.name, input.args, tool.session, tool.cwd);
});
