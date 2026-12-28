import { participantService } from "@agent-bus/participant/client";
import { useService } from "@habitat-ai/sdk/plugins/cli";
import type { CommandExecutionContext } from "@habitat-ai/sdk/plugins/cli/effect";
import type { Type } from "typebox";
import type { inputs } from "./inputs";

export const services = { participant: useService(participantService) };
export type Commands = { [K in keyof typeof inputs]: Type.Static<(typeof inputs)[K]> };
export type Context<K extends keyof Commands> = CommandExecutionContext<
  Commands[K],
  typeof services
>;
