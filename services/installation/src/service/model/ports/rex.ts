import type { InstallationError, ServeBinding } from "@agent-bus/installation-files/contract";
import type { RexEndpoint } from "@agent-bus/native/contract";
import type { Effect } from "effect";
import type { Key, Pair } from "../policy";

export type Link = Pair & { readonly instance: string; readonly retired: boolean };
export type Enrollment = { readonly file: string; readonly endpoint: RexEndpoint };

interface Reader {
  readonly store: Enrollment;
  readonly lookup: (key: Key) => Link | undefined;
}

interface Writer extends Reader {
  readonly insert: (pair: Pair, instance: string) => void;
  readonly release: (operation: string) => void;
}

type Operation<A> = Effect.Effect<A, InstallationError>;
export interface RexDirectory {
  readonly enroll: (binding: ServeBinding, endpoint: RexEndpoint) => Operation<void>;
  readonly read: <A>(binding: ServeBinding, use: (reader: Reader) => A) => Operation<A>;
  readonly write: <A>(binding: ServeBinding, use: (writer: Writer) => A) => Operation<A>;
}
