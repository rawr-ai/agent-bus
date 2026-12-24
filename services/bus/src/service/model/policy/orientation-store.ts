import type { InvalidQuery, LedgerError } from "@agent-bus/protocol/errors";
import type { Message } from "@agent-bus/protocol/messages";
import type { BulletinScope } from "@agent-bus/protocol/orientation";
import { Context, type Effect } from "effect";
import type { Pin, QueryGateway } from "../../../../../../src/Query.ts";
import type { BulletinRecord, DirectoryRecord } from "./orientation-records";

/** Server-selected namespaces: callers cannot name an arbitrary ledger subject. */
export type DesignationScope =
  | BulletinScope
  | { readonly kind: "directory"; readonly directory: string };

export const scopeIri = (scope: DesignationScope): string => {
  switch (scope.kind) {
    case "directory":
      return `urn:agent-bus:orientation:directory:${encodeURIComponent(scope.directory)}`;
    case "programme":
      return "urn:agent-bus:orientation:programme";
    case "concern":
      return `urn:agent-bus:orientation:concern:${encodeURIComponent(scope.directory)}:${encodeURIComponent(scope.concern)}`;
  }
};

export const revisionIri = (operation: string) => `urn:agent-bus:revision:${operation}`;
export const witnessIri = (operation: string) => `urn:agent-bus:witness:${operation}`;

export interface Designation {
  readonly scope: DesignationScope;
  readonly expected: string | null;
  /** Lowercase UUIDv7, unique across every scope. */
  readonly operation: string;
  /** Already-canonicalized semantic intent, including the publisher address. */
  readonly intent: string;
  /** Complete encoded immutable record, understood by the caller. */
  readonly record: string;
  readonly notification: Message;
  /** A concern write may also fence the containing directory's current revision. */
  readonly directoryRevision?: string;
}

export type WitnessRead =
  | {
      readonly status: "FOUND";
      readonly intent: string;
      readonly revision: string;
      readonly notification: Message;
      readonly cut: Pin;
    }
  | { readonly status: "ABSENT"; readonly cut: Pin }
  | { readonly status: "MALFORMED"; readonly cut: Pin }
  | { readonly status: "UNAVAILABLE" };

export type DesignationResult =
  | {
      readonly status: "APPLIED";
      readonly revision: string;
      readonly notification: Message;
      readonly cut: Pin;
    }
  | { readonly status: "IDENTITY_MISMATCH"; readonly cut: Pin }
  | { readonly status: "CONFLICT"; readonly current: string | null; readonly cut: Pin }
  | { readonly status: "UNKNOWN" };

export const DAMAGE_MESSAGE = "Orientation data is damaged at this cut.";

export interface Revision<A extends DirectoryRecord | BulletinRecord> {
  readonly revision: string;
  readonly value: A;
}

type At<A extends DirectoryRecord | BulletinRecord> = Effect.Effect<
  Revision<A> | undefined,
  LedgerError
>;
type Gateway = QueryGateway["Service"];

/** Nested saved queries supply their own verified snapshot, including its commit. */
export class OrientationRecords extends Context.Service<
  OrientationRecords,
  {
    readonly directoryAt: (gateway: Gateway, t: number, directory: string) => At<DirectoryRecord>;
    readonly bulletinAt: (gateway: Gateway, t: number, scope: BulletinScope) => At<BulletinRecord>;
  }
>()("agent-bus/OrientationRecords") {}

/** Publishing uses the writer's current view and the presence observed at authorization. */
export interface OrientationStore {
  readonly pin: Effect.Effect<Pin, LedgerError>;
  readonly directoryAt: (t: number, directory: string) => At<DirectoryRecord>;
  readonly revisionAt: (
    t: number,
    scope: DesignationScope,
    revision: string
  ) => At<DirectoryRecord | BulletinRecord>;
  readonly readWitness: (operation: string) => Effect.Effect<WitnessRead, LedgerError>;
  readonly designate: (
    input: Designation,
    basis: Pin
  ) => Effect.Effect<DesignationResult, LedgerError | InvalidQuery>;
}
