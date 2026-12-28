import { InstallationError } from "@agent-bus/installation-files/contract";
import { topicName } from "@agent-bus/protocol/identity";

export type Pair = { readonly topic: string; readonly session: string; readonly operation: string };
export type Key =
  { readonly topic: string } | { readonly session: string } | { readonly operation: string };

export const refused = (message: string) => new InstallationError({ message });

export const validOperation = (value: string) =>
  /^[0-9a-f]{8}-(?:[0-9a-f]{4}-)[47][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
export const validSession = (value: string) =>
  /^session:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
export const normalizeTopic = (value: string) =>
  /[\x00-\x1f\x7f-\x9f\ud800-\udfff]/u.test(value) ? undefined : topicName(value);
