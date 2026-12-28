import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LedgerError } from "@agent-bus/protocol/errors";
import { BunFileSystem } from "@effect/platform-bun";
import { Deferred, Effect, FileSystem, Layer } from "effect";
import type { InstallationFiles, ServeBinding } from "../resources/installation/contract.ts";
import { MAILBOX_BOOTSTRAP_SPENT_FILE } from "../resources/installation/providers/files/bootstrap.ts";
import { recordsAt } from "../resources/installation/providers/files/index.ts";
import { type InstallationHistory, InstallationReader } from "../resources/store/contract.ts";
import { createClient as client } from "../services/installation/src/client.ts";

function createClient({
  deps,
}: {
  deps: { files: InstallationFiles; history: InstallationHistory };
}) {
  const unexpected = () => {
    throw new Error("binding command accessed Rex state");
  };
  return client({
    deps: {
      ...deps,
      database: { transact: unexpected },
      rex: { identify: unexpected, observe: unexpected },
    },
  });
}

const recheck = (changed: () => boolean) =>
  Effect.suspend(() =>
    changed() ? Effect.fail(new LedgerError({ message: "configuration changed" })) : Effect.void
  );
const target = { url: "http://127.0.0.1:9", ledger: "fixture:main" };
async function fixture(use: (dir: string, files: InstallationFiles) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "bus-admission-"));
  try {
    const fs = await Effect.runPromise(
      FileSystem.FileSystem.pipe(Effect.provide(BunFileSystem.layer))
    );
    await use(dir, recordsAt(dir, fs));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("only one concurrent observation of absence can spend and dispatch, even after an uncertain reply", () =>
  fixture(async (dir, files) => {
    const selected = Effect.die("unexpected opening of a second source");
    await createClient({ deps: { files, history: { selected } } }).binding.initialize({
      flureeUrl: target.url,
      flureeLedger: target.ledger,
    });
    const installation = await Effect.runPromise(files.identity);
    if (!installation) throw new Error("missing identity");
    const both = Promise.withResolvers<void>();
    let probes = 0;
    let attempts = 0;
    const dispatches: unknown[] = [];
    const history: InstallationHistory = {
      selected,
      firstUse: {
        installation,
        target,
        unchanged: Effect.void,
        existing: Layer.effect(InstallationReader, Effect.die("no verified creation")),
        exists: Effect.promise(async () => {
          if (++probes === 2) both.resolve();
          await both.promise;
          return false;
        }),
        createOnce: Effect.sync(() => {
          attempts++;
          dispatches.push(
            JSON.parse(readFileSync(join(dir, MAILBOX_BOOTSTRAP_SPENT_FILE), "utf8"))
          );
          return { status: "UNKNOWN" } as const;
        }),
      },
    };
    // A changed selection after the probe must leave the same reservation usable.
    let changed = false;
    const drift = {
      ...history.firstUse!,
      unchanged: recheck(() => changed),
      exists: Effect.sync(() => {
        changed = true;
        return false;
      }),
    };
    const first = createClient({ deps: { files, history: { selected, firstUse: drift } } }).binding;
    await expect(first.admit({})).rejects.toMatchObject({
      code: "LedgerError",
      message: "configuration changed",
    });
    expect(attempts).toBe(0);
    expect(await Effect.runPromise(files.inspect(installation, target))).toEqual({
      kind: "unspent",
    });
    const { binding } = createClient({ deps: { files, history } });
    const results = await Promise.allSettled([binding.admit({}), binding.admit({})]);
    for (const result of results)
      expect(result).toMatchObject({ status: "rejected", reason: { code: "LedgerError" } });
    expect(results).toContainEqual(
      expect.objectContaining({
        reason: expect.objectContaining({
          message:
            "Ledger creation is uncertain or conflicted; do not retry without operator recovery.",
        }),
      })
    );
    await expect(binding.admit({})).rejects.toMatchObject({ code: "LedgerError" });
    expect(probes).toBe(2);
    expect(attempts).toBe(1);
    expect(dispatches).toEqual([
      { version: 1, installation, ...target, kind: "spent", observed: "absent" },
    ]);
    expect(await Effect.runPromise(files.readBinding(installation, target))).toBeUndefined();
  }));

test("first use closes its history reader before publishing admission, even when interrupted", async () => {
  for (const interrupt of [false, true]) {
    await fixture(async (_, files) => {
      const selected = Effect.die("unexpected second source");
      await createClient({ deps: { files, history: { selected } } }).binding.initialize({
        flureeUrl: target.url,
        flureeLedger: target.ledger,
      });
      const installation = await Effect.runPromise(files.identity);
      if (!installation) throw new Error("missing installation");
      const at = { head: 1, incarnation: "babc" };
      const checking = Deferred.makeUnsafe<void>();
      const closing = Deferred.makeUnsafe<void>();
      const resume = Deferred.makeUnsafe<void>();
      let creates = 0;
      let releases = 0;
      const existing = Layer.effect(InstallationReader)(
        Effect.acquireRelease(
          Effect.succeed({
            instance: at.incarnation,
            pin: Effect.succeed(at),
            ownershipEraAt: () =>
              Deferred.succeed(checking, undefined).pipe(
                Effect.andThen(interrupt ? Effect.never : Effect.succeed(1))
              ),
            sourceCommitAt: () => Effect.succeed(at.incarnation),
          }),
          () =>
            Effect.gen(function* () {
              yield* Deferred.succeed(closing, undefined);
              yield* Deferred.await(resume);
              releases++;
            })
        )
      );
      const history: InstallationHistory = {
        selected,
        firstUse: {
          installation,
          target,
          existing,
          unchanged: Effect.void,
          exists: Effect.succeed(false),
          createOnce: Effect.sync(() => {
            creates++;
            return { status: "CREATED", cut: at } as const;
          }),
        },
      };
      const { binding } = createClient({ deps: { files, history } });
      const controller = new AbortController();
      let settled = false;
      const result = Promise.allSettled([binding.admit({}, { signal: controller.signal })]).finally(
        () => {
          settled = true;
        }
      );
      const wait = (event: Deferred.Deferred<void>) =>
        Effect.runPromise(Deferred.await(event).pipe(Effect.timeout("3 seconds")));
      try {
        await wait(checking);
        if (interrupt) controller.abort();
        await wait(closing);
        expect(await Effect.runPromise(files.readBinding(installation, target))).toBeUndefined();
        expect(
          await Effect.runPromise(Effect.flip(files.inspect(installation, target)))
        ).toBeInstanceOf(LedgerError);
        expect(settled).toBe(false);
        expect(releases).toBe(0);
        Deferred.doneUnsafe(resume, Effect.void);
        expect(await result).toMatchObject([
          interrupt ? { status: "rejected" } : { status: "fulfilled", value: at.incarnation },
        ]);
        const saved = await Effect.runPromise(files.readBinding(installation, target));
        if (interrupt) {
          expect(saved).toBeUndefined();
          const retry = createClient({ deps: { files, history } });
          await expect(retry.binding.admit({})).rejects.toMatchObject({
            defined: true,
            code: "LedgerError",
          });
        } else expect(saved?.incarnation).toBe(at.incarnation);
        expect(creates).toBe(1);
        expect(releases).toBe(1);
      } finally {
        controller.abort();
        Deferred.doneUnsafe(resume, Effect.void);
        await result;
      }
    });
  }
}, 15_000);

test("ambiguous recovery and unauthorized first use refuse before accessing the installation", () =>
  fixture(async (_, files) => {
    let accesses = 0;
    const history = {
      selected: Effect.sync(() => {
        accesses++;
        throw new Error("unexpected store access");
      }),
    };
    const { binding } = createClient({
      deps: {
        history,
        files: new Proxy(files, {
          get(obj, key, receiver) {
            accesses++;
            return Reflect.get(obj, key, receiver);
          },
        }),
      },
    });
    for (const input of [
      { allowFirstCreate: false, expectedRecoveryHead: 1 },
      { allowFirstCreate: false, expectedRecoveryCommit: "babc" },
      { allowFirstCreate: true, expectedRecoveryHead: 1, expectedRecoveryCommit: "babc" },
    ]) {
      await expect(binding.verify(input)).rejects.toMatchObject({
        defined: true,
        code: "LedgerError",
        message: "Supply both recovery anchor flags together, without --allow-first-create.",
      });
    }
    await expect(binding.admit({})).rejects.toMatchObject({
      defined: true,
      code: "InstallationError",
      message: "First use requires the serve launcher.",
    });
    expect(accesses).toBe(0);
  }));

test("verification accepts an advancing head and refuses changes of lineage, position or saved binding", () =>
  fixture(async (dir, files) => {
    const installation = crypto.randomUUID();
    const incarnation = "babc";
    const saved: ServeBinding = {
      version: 1,
      installation,
      ...target,
      incarnation,
      era: 1,
      anchor: { head: 1, commit: incarnation },
    };
    await Effect.runPromise(files.persist(saved));
    const verify = (head: number, instance = incarnation, change?: "binding" | "configuration") => {
      let pins = 0;
      let changed = false;
      const existing = Layer.succeed(InstallationReader)({
        instance: incarnation,
        pin: Effect.sync(() =>
          ++pins === 1 ? { incarnation, head: 3 } : { incarnation: instance, head }
        ),
        ownershipEraAt: () => Effect.succeed(1),
        sourceCommitAt: () =>
          Effect.sync(() => {
            changed = change === "configuration";
            if (change === "binding")
              writeFileSync(
                join(dir, ".serve-binding-v1"),
                JSON.stringify({ ...saved, anchor: { head: 2, commit: "bdef" } })
              );
            return incarnation;
          }),
      });
      const selected = Effect.succeed({
        target,
        installation,
        unchanged: recheck(() => changed),
        existing,
      });
      return createClient({ deps: { files, history: { selected } } }).binding.verify({
        allowFirstCreate: false,
      });
    };
    expect(await verify(4)).toBe("bound");
    await expect(verify(2)).rejects.toMatchObject({ code: "LedgerError" });
    await expect(verify(4, "bdef")).rejects.toMatchObject({ code: "LedgerError" });
    await expect(verify(4, incarnation, "configuration")).rejects.toMatchObject({
      code: "LedgerError",
      message: "configuration changed",
    });
    await expect(verify(4, incarnation, "binding")).rejects.toMatchObject({ code: "LedgerError" });
    expect((await Effect.runPromise(files.readBinding(installation, target)))?.anchor.head).toBe(2);
  }));
