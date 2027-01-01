import { X509Certificate } from "node:crypto";
import { lstatSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { ServeBinding } from "@agent-bus/installation-files/contract";
import { readPrivateInstallationRecord } from "@agent-bus/installation-files/private-record";

// The authority receives a new RPC envelope. Keep room for MCP metadata and
// re-encoding a full 64 KiB local request without raising that caller limit.
export const stationRequestBytes = 128 * 1024;
export const stationHost = "bus-authority.test";
export const stationPath = "/station/v1/mcp";
export const dispatchPath = "/station/v1/dispatch";
export const dispatchUrl = `https://${stationHost}${dispatchPath}`;
export const stationUrl = `https://${stationHost}${stationPath}`;
export const targetHeader = "agent-bus-target";

export type StationTarget = Pick<ServeBinding, "ledger" | "incarnation" | "era" | "anchor"> & {
  readonly station: string;
  readonly authority: string;
};
export interface StationLink {
  readonly root: string;
  readonly target: StationTarget;
}

const installation = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

// Compare a single canonical precondition. The server supplies its own
// admitted history and installation IDs. None is taken from agent arguments.
export function expectedTarget({
  station,
  authority,
  ledger,
  incarnation,
  era,
  anchor,
}: StationTarget) {
  if (!installation.test(station) || !installation.test(authority) || station === authority)
    throw new Error("Invalid station installation pair.");
  return Buffer.from(
    JSON.stringify([station, authority, ledger, incarnation, era, anchor.head, anchor.commit])
  ).toString("base64url");
}

async function record(root: string, name: string) {
  const directory = lstatSync(root);
  const file = join(root, name);
  const uid = process.getuid?.();
  if (
    !isAbsolute(root) ||
    !directory.isDirectory() ||
    directory.uid !== uid ||
    (directory.mode & 0o777) !== 0o700 ||
    lstatSync(file).uid !== uid
  )
    throw new Error("Invalid station enrollment.");
  const value = await readPrivateInstallationRecord(file);
  if (!value?.trim()) throw new Error("Missing station enrollment.");
  return value;
}

export const stationTargetRecord = (root: string) => record(root, "target.json");

export async function credential(root: string, station: string) {
  if (!installation.test(station)) throw new Error("Invalid station installation.");
  const key = (await record(root, `${station}.key`)).trim();
  if (!/^[0-9a-f]{64}$/.test(key)) throw new Error("Invalid station key.");
  return `Bearer ${key}`;
}

async function certificate(root: string) {
  const leaf = new X509Certificate(await record(root, "authority.pem"));
  if (leaf.ca) throw new Error("Expected the enrolled authority's leaf certificate.");
  return leaf.toString();
}

export async function serverIdentity(root: string) {
  return { cert: await certificate(root), key: await record(root, "authority.key") };
}

// No HTTP to an unverified host, no redirects or reused connections across
// key changes. Read the current records at the point of each private call.
export const stationExchange = (link: StationLink) => privateExchange(link, stationUrl);
export const dispatchExchange = (link: StationLink) => privateExchange(link, dispatchUrl);

function privateExchange({ root, target }: StationLink, endpoint: string) {
  const expected = expectedTarget(target);
  const { station } = target;
  const unix = join(root, "bus.sock");
  return async (request: Request) => {
    if (request.url !== endpoint || request.method !== "POST")
      throw new Error("Invalid station request.");
    request.signal.throwIfAborted();
    const [ca, bearer] = await Promise.all([certificate(root), credential(root, station)]);
    const headers = new Headers(request.headers);
    headers.set("authorization", bearer);
    headers.set(targetHeader, expected);
    return fetch(request, {
      headers,
      signal: request.signal,
      unix,
      tls: { ca, rejectUnauthorized: true },
      redirect: "error",
      keepalive: false,
    });
  };
}
