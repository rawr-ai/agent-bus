import { Effect } from "effect";
import { makeMailboxReader } from "../services/bus/src/service/modules/mailbox/model/policy/index.ts";
import type { BusFixture } from "./bus-fixture.ts";

export const takeMail = (
  bus: Pick<BusFixture["Service"], "mailbox">,
  address: string,
  session: string | undefined,
  limit?: number
) =>
  Effect.map(
    makeMailboxReader(bus.mailbox).read({ address, session, limit }),
    ({ messages }) => messages
  );
