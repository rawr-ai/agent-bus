import type { BulletinScope, BulletinUpdate } from "@agent-bus/protocol/orientation";
import type { OrientationIntent } from "../../../../model/policy/orientation-records";

export const directoryIntent = (
  input: Omit<Extract<OrientationIntent, { readonly action: "replace" }>, "action">
): OrientationIntent => ({ action: "replace", ...input });

export const bulletinIntent = (input: {
  readonly action: BulletinUpdate["action"];
  readonly scope: BulletinScope;
  readonly expected: string | null;
  readonly publisher: string;
  readonly body: string | undefined;
  readonly expiresAt: string | undefined;
  readonly recipients: ReadonlyArray<string> | undefined;
}): OrientationIntent => ({
  action: input.action,
  scope: input.scope,
  expected: input.expected,
  publisher: input.publisher,
  ...(input.body === undefined ? {} : { body: input.body }),
  ...(input.expiresAt === undefined ? {} : { expiresAt: input.expiresAt }),
  audience:
    input.action === "withdraw"
      ? { previous: true }
      : input.scope.kind === "programme"
        ? { programme: true }
        : { concernTopic: true, recipients: input.recipients ?? [] },
});
