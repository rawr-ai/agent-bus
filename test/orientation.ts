import type { BulletinUpdate, DirectoryUpdate } from "@agent-bus/protocol/orientation";
import { QueryGateway } from "@agent-bus/store/contract";
import { Effect, Layer } from "effect";
import { records } from "../services/bus/src/service/db/stores/orientation";
import { OrientationRecords } from "../services/bus/src/service/model/policy/orientation-store";
import { Ledger } from "../src/Ledger.ts";
import { BusFixture } from "./bus-fixture.ts";

export const recordLayer = Layer.succeed(OrientationRecords, records);

// Allow a fixture to substitute a store or gateway while keeping the same publisher permit.
const writes = Effect.gen(function* () {
  return (yield* BusFixture).designation(yield* Ledger, yield* QueryGateway);
});
export const updateBulletin = (input: BulletinUpdate) =>
  Effect.flatMap(writes, (writer) => writer.updateBulletin(input));
export const updateDirectory = (input: DirectoryUpdate) =>
  Effect.flatMap(writes, (writer) => writer.updateDirectory(input));
