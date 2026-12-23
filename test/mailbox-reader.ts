import { Effect } from "effect";
import { makeMailboxReader } from "../services/bus/src/service/modules/mailbox/model/policy/index.ts";
import type { Bus } from "../src/Bus.ts";

export const takeMail = (
  bus: Bus["Service"],
  address: string,
  session: string | undefined,
  limit?: number
) =>
  Effect.map(
    makeMailboxReader(bus.mailbox).read({ address, session, limit }),
    ({ messages }) => messages
  );
