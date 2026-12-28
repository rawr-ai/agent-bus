import { standard } from "@habitat-ai/sdk/service/schema";
import { oc } from "@orpc/contract";
import { ToolCall, ToolDecision } from "../model/dto";

export const prepareTool = oc.input(standard(ToolCall)).output(standard(ToolDecision));
