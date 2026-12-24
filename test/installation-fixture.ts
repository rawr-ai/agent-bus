import { installationReader } from "@agent-bus/store/providers/fluree";
import { Effect, FileSystem } from "effect";
import type { MailboxBootstrapTarget } from "../resources/installation/contract.ts";
import { recordsAt } from "../resources/installation/providers/files/index.ts";
import { verifyServeHistory as verify } from "../services/installation/src/service/modules/binding/model/policy/history.ts";
import { initializeInstallation as initialize } from "../services/installation/src/service/modules/binding/model/policy/index.ts";

export { loadInstallation } from "../resources/installation/providers/files/identity.ts";

export const initializeInstallation = (dir: string, target?: MailboxBootstrapTarget) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) => initialize(recordsAt(dir, fs), target));

export const verifyServeHistory = (...args: Parameters<typeof verify>) =>
  verify(...args).pipe(Effect.provide(installationReader));
