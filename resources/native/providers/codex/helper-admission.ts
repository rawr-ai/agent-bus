import { type BigIntStats, closeSync, fstatSync, lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { Option, Schema } from "effect";
import { openShared } from "./lifetime.ts";

const Pin = Schema.Struct({
  path: Schema.String,
  dev: Schema.String,
  ino: Schema.String,
  birthtimeNs: Schema.String,
});
const Descriptor = Schema.Struct({
  protocol: Schema.Literal(1),
  instance: Schema.String,
  home: Pin,
  state: Pin,
  gate: Pin,
  lifetime: Pin,
  intent: Schema.String,
});
type Pin = typeof Pin.Type;
type Descriptor = typeof Descriptor.Type;
const strict = { onExcessProperty: "error" } as const;
const decode = Schema.decodeUnknownOption(Descriptor, strict);
const selection = Schema.decodeUnknownOption(
  Schema.Struct({ helperAdmission: Schema.NonEmptyArray(Schema.Unknown) }),
  strict
);

function matches(pin: Pin, stat: BigIntStats) {
  return (
    String(stat.dev) === pin.dev &&
    String(stat.ino) === pin.ino &&
    String(stat.birthtimeNs) === pin.birthtimeNs &&
    Number(stat.uid) === process.getuid?.()
  );
}

function named(pin: Pin) {
  const stat = lstatSync(pin.path, { bigint: true });
  if (realpathSync.native(pin.path) !== pin.path || !matches(pin, stat)) return;
  return stat;
}

function privateFile(stat: BigIntStats) {
  return stat.isFile() && stat.nlink === 1n && (stat.mode & 0o7777n) === 0o600n;
}

function validNames(d: Descriptor) {
  const home = named(d.home);
  const state = named(d.state);
  const gate = named(d.gate);
  const lifetime = named(d.lifetime);
  return (
    home?.isDirectory() &&
    (home.mode & 0o022n) === 0n &&
    state?.isDirectory() &&
    (state.mode & 0o7777n) === 0o700n &&
    gate &&
    privateFile(gate) &&
    lifetime &&
    privateFile(lifetime)
  );
}

function locked(pin: Pin, fd: number) {
  const stat = fstatSync(fd, { bigint: true });
  return matches(pin, stat) && privateFile(stat);
}

// Gate serializes the decision with CIM. Only the lifetime open survives it.
// Even an unreadable or dangling intent is a reason to defer.
function acquire(d: Descriptor, held?: number) {
  if (process.platform !== "darwin" || !validNames(d)) return;
  const gate = openShared(d.gate.path);
  let lifetime: number | undefined;
  try {
    lifetime = held ?? openShared(d.lifetime.path);
    if (!locked(d.gate, gate) || !locked(d.lifetime, lifetime) || !validNames(d)) return;
    if (lstatSync(d.intent, { throwIfNoEntry: false }) !== undefined) return;
    const inherited = lifetime;
    lifetime = undefined;
    return inherited;
  } finally {
    closeSync(gate);
    if (held === undefined && lifetime !== undefined) closeSync(lifetime);
  }
}

/** With a retained lifetime, recheck that same open under the gate without taking ownership. */
export type HelperGate = (held?: number) => number | undefined;
export type HelperAdmissions = (
  home: string,
  instance: string | undefined
) => HelperGate | undefined;
const defer = () => undefined;

// The Desktop seed supplies the independent identity. Only a default home
// outside the seed and unclaimed by every descriptor can run unmanaged.
export function helperAdmissions(
  setting: unknown,
  userHome = homedir()
): HelperAdmissions | undefined {
  const parsed = selection(setting);
  if (Option.isNone(parsed)) return;
  const rows = parsed.value.helperAdmission.map((input) => {
    const candidate = input as { instance?: unknown; home?: string | { path?: unknown } } | null;
    return {
      instance: candidate?.instance,
      home: typeof candidate?.home === "string" ? candidate.home : candidate?.home?.path,
      descriptor: decode(input),
    };
  });
  return (home, instance) => {
    if (instance === undefined) return rows.some((r) => r.home === home) ? defer : undefined;
    // A crossed row conflicts at both ends, even if malformed.
    const matches = rows.filter((r) => r.home === home || r.instance === instance);
    const [row] = matches;
    if (!row || matches.length !== 1 || Option.isNone(row.descriptor)) return defer;
    const d = row.descriptor.value;
    if (
      d.home.path !== home ||
      d.instance !== instance ||
      !/^(?!(?:local|all)$)[a-z][a-z0-9_-]{0,31}$/.test(d.instance) ||
      !isAbsolute(d.state.path) ||
      !isAbsolute(home) ||
      d.gate.path !== join(d.state.path, d.instance + ".helpers.gate") ||
      d.lifetime.path !== join(d.state.path, d.instance + ".helpers.lock") ||
      d.intent !== join(d.state.path, d.instance + ".switch.json")
    )
      return defer;
    return (held) => {
      try {
        // CIM's local provider fixes this directory independently of the export.
        const state = join(
          realpathSync.native(userHome),
          "Library/Application Support/CodexInstanceManager"
        );
        if (d.state.path !== state) return undefined;
        return acquire(d, held);
      } catch {
        return undefined;
      }
    };
  };
}
