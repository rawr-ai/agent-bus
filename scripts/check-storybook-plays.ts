import assert from "node:assert/strict";
import { parseArgs } from "node:util";
import storybookPackage from "storybook/package.json";
import { withNativePage } from "../tests/browser/native-page";
import { isolatedTool } from "../tests/browser/tool-process";
import {
  abortCause,
  type PlayEvent,
  type PlayObservation,
  playVerdict,
} from "./storybook-play-verdict";

const PLAY_EVENTS = [
  "storyRenderPhaseChanged",
  "storyFinished",
  "playFunctionThrewException",
  "unhandledErrorsWhilePlaying",
  "storyThrewException",
  "storyErrored",
];

/**
 * Records the story's first play, which runs on load before observePlay can listen. Storybook
 * leaves a failed play's render phase "finished", so without this a first play that fails could
 * hide behind a replay that passes. Runs before any page script, as an init script.
 */
function recordFirstPlay({ storyId, types }: { storyId: string; types: string[] }) {
  const events: Array<Record<string, string>> = [];
  Reflect.set(window, "__PLAY_FIRST_EVENTS__", events);
  let channel: unknown;
  Object.defineProperty(window, "__STORYBOOK_ADDONS_CHANNEL__", {
    configurable: true,
    get: () => channel,
    set: (value: unknown) => {
      channel = value;
      const on = value !== null && typeof value === "object" ? Reflect.get(value, "on") : undefined;
      if (typeof on !== "function") return;
      for (const type of types)
        on.call(value, type, (payload: unknown) => {
          const data: Record<string, unknown> =
            payload !== null && typeof payload === "object" ? { ...payload } : {};
          if (typeof data.storyId === "string" && data.storyId !== storyId) return;
          events.push({
            type,
            ...(typeof data.storyId === "string" ? { storyId: data.storyId } : {}),
            ...(typeof data.newPhase === "string" ? { phase: data.newPhase } : {}),
            ...(typeof data.status === "string" ? { status: data.status } : {}),
          });
        });
    },
  });
}

// Version-coupled native channel adapter borrowed from OPA website's checker.
// Requalify against real positive AND negative stories when Storybook changes.
async function observePlay({
  storyId,
  timeoutMs,
  types,
}: {
  storyId: string;
  timeoutMs: number;
  types: string[];
}) {
  const record = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === "object";
  const preview: unknown = Reflect.get(window, "__STORYBOOK_PREVIEW__");
  const channel: unknown = Reflect.get(window, "__STORYBOOK_ADDONS_CHANNEL__");
  const render = record(preview) ? preview.currentRender : undefined;
  const story = record(render) ? render.story : undefined;
  if (!record(story) || typeof story.playFunction !== "function")
    return { events: [], end: "no-play" } satisfies PlayObservation;
  if (!record(channel)) throw new Error("Storybook channel unavailable");
  const on = channel.on;
  const off = channel.off;
  const emit = channel.emit;
  if (typeof on !== "function" || typeof off !== "function" || typeof emit !== "function")
    throw new Error("Storybook channel incompatible");
  return new Promise<PlayObservation>((resolve) => {
    const events: PlayEvent[] = [];
    const listeners: Array<{ type: string; listener: (payload: unknown) => void }> = [];
    let settling = false;
    let frame: number | undefined;
    const finish = (end: PlayObservation["end"]) => {
      clearTimeout(timer);
      if (frame !== undefined) cancelAnimationFrame(frame);
      for (const { type, listener } of listeners) off.call(channel, type, listener);
      resolve({ events, end });
    };
    const timer = setTimeout(() => finish("timeout"), timeoutMs);
    for (const type of types) {
      const listener = (payload: unknown) => {
        const data = record(payload) ? payload : {};
        if (typeof data.storyId === "string" && data.storyId !== storyId) return;
        events.push({
          type,
          ...(typeof data.storyId === "string" ? { storyId: data.storyId } : {}),
          ...(typeof data.newPhase === "string" ? { phase: data.newPhase } : {}),
          ...(typeof data.status === "string" ? { status: data.status } : {}),
        });
        if (type === "storyFinished" && !settling) {
          settling = true;
          // Keep listeners through subsequent microtasks and two painted frames:
          // an error after success still defeats the verdict, without sleep-based sync.
          frame = requestAnimationFrame(() => {
            frame = requestAnimationFrame(() => finish("finished"));
          });
        }
      };
      listeners.push({ type, listener });
      on.call(channel, type, listener);
    }
    emit.call(channel, "forceRemount", { storyId });
  });
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object";

async function staticStorybook() {
  const root = new URL("../dist/storybook/", import.meta.url);
  assert.ok(await Bun.file(new URL("index.json", root)).exists(), "build Storybook first");
  const files = new Map<string, Blob>();
  for await (const path of new Bun.Glob("**/*").scan({
    cwd: Bun.fileURLToPath(root),
    onlyFiles: true,
  })) {
    const file = Bun.file(new URL(path, root));
    files.set(`/${path}`, new Blob([await file.arrayBuffer()], { type: file.type }));
  }
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, self) {
      const url = new URL(request.url);
      if (request.headers.get("host") !== `127.0.0.1:${self.port}`)
        return new Response("Refused", { status: 403 });
      if (request.method !== "GET" && request.method !== "HEAD")
        return new Response("Refused", { status: 405 });
      const file = files.get(url.pathname === "/" ? "/index.html" : url.pathname);
      return file
        ? new Response(request.method === "HEAD" ? null : file, {
            headers: {
              "content-type": file.type,
              "cache-control": "no-store",
              "x-content-type-options": "nosniff",
              "referrer-policy": "no-referrer",
              "content-security-policy":
                "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
            },
          })
        : new Response("Not found", { status: 404 });
    },
  });
  return { url: `http://127.0.0.1:${server.port}/`, close: () => server.stop(true) };
}

// The runner's own assertion labels: the only error text an abort may print.
const LABELS = new Set([
  "requalify Storybook event adapter",
  "build Storybook first",
  "literal story IDs required",
  "explicit loopback HTTP origin required",
  "Storybook index available",
  "Storybook index shape",
  "the suite lists exactly the plays",
  "requested story exists",
  "native browser has a page",
  "actual browser viewport",
]);

// Where the runner was when an exception escaped, how long it had been there, and any signal
// that arrived: with abortCause, the only account of an abort it prints.
let stage = "startup";
let stageStart = performance.now();
let signalled: string | undefined;
const enter = (next: string) => {
  stage = next;
  stageStart = performance.now();
};

async function main() {
  assert.equal(storybookPackage.version, "10.6.3", "requalify Storybook event adapter");
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    options: { url: { type: "string" }, "cdp-log": { type: "boolean" } },
  });
  // Stagehand's own sanitized record of each dropped browser connection, on stderr. Every
  // browser's normal close is one too, so it is for investigating aborts, not routine runs.
  if (values["cdp-log"]) process.env.STAGEHAND_CDP_LOG = "1";
  const ids = positionals.length
    ? positionals
    : [
        "reader-message-body--rich-and-hostile",
        "reader-message-body--large-source",
        "reader-message-body--dark-mobile",
        "viewer-context-journey--cross-audience",
        "viewer-context-journey--mobile-context",
        "viewer-investigation--exact-search-and-clear",
        "viewer-investigation--clear-applied-participant",
        "viewer-investigation--dark-narrow",
        "viewer-automatic-refresh--pause-and-resume",
        "viewer-observation-states--empty-and-all-omitted",
        "viewer-observation-states--unavailable-then-observed",
        "viewer-observation-states--failed-refresh-keeps-last-good",
        "viewer-observation-states--refresh-announces-arrivals",
        "viewer-observation-states--peer-activity-shown-read-only",
        "viewer-observation-states--conversation-follows-commits",
        "viewer-observation-states--thread-retried-at-same-commit",
        "viewer-observation-states--retained-reading",
        "viewer-observation-states--ledger-replaced-freezes-conversation",
        "viewer-observation-states--older-entries-damage-and-moved-head",
        "viewer-observation-states--retained-reading-keeps-caveats",
        "viewer-observation-states--tree-keeps-its-criteria",
        "viewer-observation-states--earlier-commit-freezes-conversation",
        "viewer-observation-states--selected-beyond-the-tree-read",
        "viewer-observation-states--withheld-presence-keeps-tree",
        "viewer-stopped--render-defect",
        "viewer-pinned-investigation--complete-with-entries",
        "viewer-pinned-investigation--indexed-work",
        "viewer-pinned-investigation--complete-empty",
        "viewer-pinned-investigation--bound-after-progress",
        "viewer-pinned-investigation--damaged-with-partial",
        "viewer-pinned-investigation--omitted-on-cut-page",
        "viewer-pinned-investigation--transport-stop",
        "viewer-pinned-investigation--deadline-stop",
        "viewer-pinned-investigation--fault-stop",
        "viewer-pinned-investigation--bus-error-stop",
        "viewer-pinned-investigation--unavailable-stop",
        "viewer-pinned-investigation--identity-stop",
        "viewer-pinned-investigation--rejected-stop",
        "viewer-pinned-investigation--cancelled-then-read-again",
        "viewer-pinned-investigation--busy-then-complete",
        "viewer-pinned-investigation--too-large",
        "viewer-pinned-investigation--refused-link",
        "viewer-pinned-investigation--link-opens-and-returns-to-live",
        "viewer-pinned-investigation--narrowed-window-replaces-the-reading",
        "viewer-pinned-investigation--dark-narrow",
      ];
  assert.ok(
    ids.every((id) => /^[a-zA-Z0-9_-]+$/.test(id)),
    "literal story IDs required"
  );
  const owned = values.url === undefined ? await staticStorybook() : undefined;
  const stop = (signal: NodeJS.Signals) => {
    signalled ??= signal;
    void owned?.close();
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    const base = new URL(values.url ?? owned?.url ?? "");
    assert.ok(
      base.protocol === "http:" &&
        base.hostname === "127.0.0.1" &&
        base.port &&
        base.pathname === "/" &&
        !base.search &&
        !base.hash &&
        !base.username &&
        !base.password,
      "explicit loopback HTTP origin required"
    );
    const response = await fetch(new URL("index.json", base), {
      redirect: "error",
      signal: AbortSignal.timeout(5_000),
    });
    assert.ok(response.ok, "Storybook index available");
    const index: unknown = await response.json();
    assert.ok(isRecord(index) && isRecord(index.entries), "Storybook index shape");
    if (positionals.length === 0) {
      // Every play outside the Internal harness oracles runs here: a new one cannot be skipped.
      const plays = Object.values(index.entries).flatMap((entry) =>
        isRecord(entry) &&
        entry.type === "story" &&
        Array.isArray(entry.tags) &&
        entry.tags.includes("play-fn") &&
        typeof entry.id === "string" &&
        !entry.id.startsWith("internal-")
          ? [entry.id]
          : []
      );
      const unlisted = plays.filter((id) => !ids.includes(id));
      if (unlisted.length > 0)
        console.error(`Plays missing from the suite: ${unlisted.join(", ")}`);
      assert.deepEqual([...ids].sort(), plays.sort(), "the suite lists exactly the plays");
    }
    let failed = false;
    for (const id of ids) {
      const entry: unknown = index.entries[id];
      assert.ok(isRecord(entry) && entry.type === "story", "requested story exists");
      const start = performance.now();
      enter(`${id}: browser start`);
      const mobile = id.endsWith("--mobile-context") || id.endsWith("--dark-mobile");
      const narrow = id.endsWith("--dark-narrow");
      await withNativePage(
        narrow ? 320 : mobile ? 390 : 1440,
        narrow ? 640 : mobile ? 844 : 900,
        async (page) => {
          enter(`${id}: open`);
          await page.addInitScript(recordFirstPlay, { storyId: id, types: PLAY_EVENTS });
          await page.goto(new URL(`iframe.html?id=${id}&viewMode=story`, base).href, {
            timeout: 10_000,
          });
          enter(`${id}: first render`);
          await page.waitForFunction(
            (storyId) => {
              const preview: unknown = Reflect.get(window, "__STORYBOOK_PREVIEW__");
              if (!preview || typeof preview !== "object") return false;
              const render: unknown = Reflect.get(preview, "currentRender");
              return (
                render !== null &&
                typeof render === "object" &&
                Reflect.get(render, "id") === storyId &&
                ["finished", "errored"].includes(String(Reflect.get(render, "phase")))
              );
            },
            id,
            { timeout: 15_000 }
          );
          enter(`${id}: observe`);
          const first: PlayObservation = {
            events: await page.evaluate(() => Reflect.get(window, "__PLAY_FIRST_EVENTS__")),
            end: "finished",
          };
          const observation = await page.evaluate(observePlay, {
            storyId: id,
            timeoutMs: 15_000,
            types: PLAY_EVENTS,
          });
          // Both the first play and its replay must pass; the first's failure is never hidden.
          const firstVerdict = playVerdict(id, first);
          const judged = firstVerdict.ok || observation.end === "no-play" ? observation : first;
          const verdict =
            judged === observation
              ? playVerdict(id, observation)
              : { ok: false, reason: `first play: ${firstVerdict.reason}` };
          if (!verdict.ok) console.error(JSON.stringify(judged));
          failed ||= !verdict.ok;
          console.log(
            `${verdict.ok ? "PASS" : "FAIL"} ${id}: ${verdict.reason} (${((performance.now() - start) / 1000).toFixed(2)}s)`
          );
          enter(`${id}: browser close`);
        }
      );
    }
    enter("shutdown");
    if (failed) process.exitCode = 1;
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    await owned?.close();
  }
}

if (import.meta.main) {
  try {
    await isolatedTool(import.meta.url, main);
  } catch (error) {
    const seconds = ((performance.now() - stageStart) / 1000).toFixed(2);
    console.error(
      `Storybook play check failed during ${stage} after ${seconds}s (${abortCause(error, LABELS)}${signalled ? `; ${signalled} received` : ""})`
    );
    process.exitCode = 1;
  }
}
