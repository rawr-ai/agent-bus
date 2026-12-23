import { Effect } from "effect";
import { DeadlineLog } from "../../../../../../src/mailbox-deadline.ts";
import type { Context } from "../../base";

export const withDeadlineLog = (telemetry: Context["deps"]["telemetry"]) =>
  Effect.provideService(DeadlineLog, (stage, origin) =>
    telemetry.emitTechnicalLog({
      severity: "warn",
      eventName: "mailbox.deadline",
      message: "Mailbox read deadline expired",
      attributes: { "mailbox.deadline": stage, "mailbox.origin": origin },
    })
  );
