import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileSha256, removeOwned, type Verdict, verify } from "../scripts/release.ts";
import { authoredSkill } from "../scripts/skill-wire.ts";
import {
  bunWrapper,
  fakeRelease,
  mutate,
  replaceSealed,
  reseal as resealRelease,
} from "./release-fixture.ts";

const ID = "0.0.0-test";
let root: string;
let bun: string;
let dir: string;
let digest: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "agent-bus-release-verify-")));
  bun = bunWrapper(join(root, "approved-bun"));
  ({ dir, digest } = fakeRelease(root, ID, bun));
});
afterEach(() => removeOwned(root));

const check = (path = dir, expect = digest, approved = bun) =>
  verify(path, { expect, bun: approved });

const reseal = (edit: Parameters<typeof resealRelease>[1]) => resealRelease(dir, edit);

const refused = (verdict: Verdict, reason: string) => {
  expect(verdict.ok).toBe(false);
  expect(verdict.problems.join("\n")).toContain(reason);
};

test("station selection requires the sealed participant entry even with a working writer", () => {
  refused(
    verify(dir, { expect: digest, bun, role: "station" }),
    "required file not listed: app/station.js"
  );
  const both = fakeRelease(root, "0.0.0-station", bun, { station: true });
  const station = (anchor: string) => verify(both.dir, { expect: anchor, bun, role: "station" });
  expect(station(both.digest).problems).toEqual([]);
  const replacement = replaceSealed(
    both.dir,
    "app/station.js",
    readFileSync(join(both.dir, "app/cli.js"), "utf8")
  );
  expect(station(both.digest).ok).toBe(false);
  refused(station(replacement), "does not expose the station command set");
});

test("an intact release verifies, here and after relocation, and reports only identities", () => {
  const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
  expect(manifest.bun).toEqual({ version: Bun.version, sha256: fileSha256(bun) });
  expect(existsSync(join(dir, "runtime/bun"))).toBe(false);
  expect(authoredSkill(dir)).toEqual(authoredSkill(join(import.meta.dir, "..")));
  const verdict = check();
  expect(verdict).toEqual({ ok: true, root: dir, id: ID, manifestSha256: digest, problems: [] });
  const elsewhere = join(root, "moved");
  // A relocation as an operator does it: modes preserved.
  expect(spawnSync("/bin/mkdir", ["-p", elsewhere]).status).toBe(0);
  expect(spawnSync("/bin/cp", ["-Rp", dir, elsewhere]).status).toBe(0);
  expect(check(join(elsewhere, ID)).ok).toBe(true);
});

test("a release declaring managed Codex must contain its executable", () => {
  const newDigest = reseal((manifest) => {
    manifest.codexVersion = "1.2.3";
  });
  refused(check(dir, newDigest), "manifest needs the stable Codex pin and an executable helper");
});

test("a sealed helper needs executable mode, a stable version and the installed CLI selecting it", () => {
  const vendor = join(dir, "runtime/codex");
  const path = join(vendor, "bin/codex");
  mutate(dir, 0o555, () => {
    mkdirSync(join(vendor, "bin"), { recursive: true });
    chmodSync(join(dir, "runtime"), 0o555);
    writeFileSync(path, "#!/bin/sh\necho codex-cli 1.2.3\n");
    chmodSync(path, 0o555);
    chmodSync(join(vendor, "bin"), 0o555);
    chmodSync(vendor, 0o555);
  });
  const noPin = reseal((manifest) => {
    manifest.files.push({
      path: "runtime/codex/bin/codex",
      sha256: fileSha256(path),
      mode: "0555",
    });
  });
  refused(check(dir, noPin), "manifest needs the stable Codex pin");
  const wrongSelection = reseal((manifest) => {
    manifest.codexVersion = "1.2.3";
  });
  refused(check(dir, wrongSelection), "installed CLI does not select the sealed Codex helper");
  chmodSync(path, 0o444);
  refused(check(dir, wrongSelection), "file mode differs: runtime/codex/bin/codex");
  const noExec = reseal((manifest) => {
    manifest.files.find((entry) => entry.path === "runtime/codex/bin/codex")!.mode = "0444";
  });
  refused(check(dir, noExec), "manifest needs the stable Codex pin");
});

test("a consistent edit of a file and its manifest hash fails the external anchor", () => {
  const cli = join(dir, "app/cli.js");
  mutate(join(dir, "app"), 0o555, () =>
    mutate(cli, 0o444, () => appendFileSync(cli, "// tampered\n"))
  );
  const newDigest = reseal((manifest) => {
    for (const file of manifest.files)
      if (file.path === "app/cli.js") file.sha256 = fileSha256(cli);
  });
  refused(check(), "manifest digest does not match the expected anchor");
  // Even under the tamperer's own digest the approved Bun still holds, but the code changed:
  // only the anchor catches this, which is why activation must record it.
  expect(check(dir, newDigest)).toEqual({
    ok: true,
    root: dir,
    id: ID,
    manifestSha256: newDigest,
    problems: [],
  });
});

test("a mismatched external Bun is refused before its version probe can run", () => {
  const substitute = join(root, "substitute-bun");
  const marker = `${substitute}.ran`;
  writeFileSync(substitute, `#!/bin/sh\ntouch "$0.ran"\necho ${Bun.version}\n`, { mode: 0o755 });
  refused(check(dir, digest, substitute), "selected Bun differs from the manifest");
  expect(existsSync(marker)).toBe(false);
  expect(spawnSync(substitute, ["--version"], { encoding: "utf8" }).stdout.trim()).toBe(
    Bun.version
  );
  expect(existsSync(marker)).toBe(true);
});

test("changing the pinned Bun digest still requires the external release anchor", () => {
  const substitute = bunWrapper(join(root, "other-bun"), "B");
  const newDigest = reseal((manifest) => {
    manifest.bun = { version: Bun.version, sha256: fileSha256(substitute) };
  });
  refused(check(dir, digest, substitute), "manifest digest does not match");
  refused(check(dir, newDigest), "selected Bun differs from the manifest");
  expect(check(dir, newDigest, substitute).ok).toBe(true);
});

for (const [name, reason, apply] of [
  [
    "an extra file",
    "unlisted file: extra",
    () => mutate(dir, 0o555, () => writeFileSync(join(dir, "extra"), "x")),
  ],
  [
    "a hidden extra file",
    "unlisted file: app/.DS_Store",
    () => mutate(join(dir, "app"), 0o555, () => writeFileSync(join(dir, "app/.DS_Store"), "x")),
  ],
  [
    "a missing file",
    "missing file: app/dist/viewer/main.js",
    () =>
      mutate(join(dir, "app/dist/viewer"), 0o555, () =>
        unlinkSync(join(dir, "app/dist/viewer/main.js"))
      ),
  ],
  [
    "one changed byte in skill text no run executes",
    "content differs: plugin/skills/agent-bus/SKILL.md",
    () => {
      const skill = join(dir, "plugin/skills/agent-bus/SKILL.md");
      mutate(skill, 0o444, () => appendFileSync(skill, " "));
    },
  ],
  [
    "an exec bit added",
    "file mode differs: app/cli.js",
    () => chmodSync(join(dir, "app/cli.js"), 0o555),
  ],
  [
    "a write bit added",
    "file mode differs: app/cli.js",
    () => chmodSync(join(dir, "app/cli.js"), 0o644),
  ],
  ["setuid", "file mode differs: app/cli.js", () => chmodSync(join(dir, "app/cli.js"), 0o4444)],
  [
    "a writable directory",
    "directory mode is not 0555: app",
    () => chmodSync(join(dir, "app"), 0o755),
  ],
  [
    "a symlink to identical content",
    "not a regular file or directory: app/cli.js",
    () => {
      const cli = join(dir, "app/cli.js");
      const copy = join(root, "cli-copy.js");
      cpSync(cli, copy);
      mutate(join(dir, "app"), 0o555, () => {
        unlinkSync(cli);
        symlinkSync(copy, cli);
      });
    },
  ],
  [
    "a hard link to an outside file",
    "file has other hard links: app/cli.js",
    () => linkSync(join(dir, "app/cli.js"), join(root, "outside-link")),
  ],
  [
    "a FIFO",
    "not a regular file or directory: pipe",
    () => mutate(dir, 0o555, () => spawnSync("/usr/bin/mkfifo", [join(dir, "pipe")])),
  ],
] as const) {
  test(`refuses ${name}`, () => {
    apply();
    refused(check(), reason);
  });
}

for (const [name, reason, edit] of [
  [
    "an absolute path",
    "unsafe path",
    (files: Array<Record<string, string>>) =>
      files.push({ path: "/etc/hosts", sha256: "", mode: "0444" }),
  ],
  [
    "a parent path",
    "unsafe path",
    (files: Array<Record<string, string>>) =>
      files.push({ path: "app/../x", sha256: "", mode: "0444" }),
  ],
  [
    "a duplicated path",
    "manifest lists a path twice: app/cli.js",
    (files: Array<Record<string, string>>) =>
      files.push({ ...files.find((file) => file.path === "app/cli.js")! }),
  ],
] as const) {
  test(`refuses a manifest with ${name}, even under its own digest`, () => {
    const newDigest = reseal((manifest) => edit(manifest.files));
    refused(check(dir, newDigest), reason);
  });
}

test("refuses a release whose directory name is not its id, or that is itself a link", () => {
  const renamed = join(root, "other-name");
  renameSync(dir, renamed);
  refused(check(renamed), "directory name differs from the release id");
  renameSync(renamed, dir);
  const link = join(root, "linked");
  symlinkSync(dir, link);
  refused(check(link), "release path is not a real directory");
});

test("a trailing separator neither follows a same-id link nor changes the root that is bound", () => {
  // A link named like the release, elsewhere: with a trailing slash, lstat would follow it.
  const elsewhere = join(root, "elsewhere");
  mkdirSync(elsewhere);
  symlinkSync(dir, join(elsewhere, ID));
  for (const path of [join(elsewhere, ID), `${join(elsewhere, ID)}/`, `${join(elsewhere, ID)}//`])
    refused(check(path), "release path is not a real directory");
  // The release itself, however written, is checked and reported as one canonical root.
  const aliasParent = join(root, "alias");
  symlinkSync(root, aliasParent);
  for (const path of [`${dir}/`, join(aliasParent, ID), `${join(aliasParent, ID)}/`]) {
    const verdict = check(path);
    expect(verdict.ok).toBe(true);
    expect(verdict.root).toBe(dir);
  }
  for (const path of [`${dir}/.`, `${dir}/..`, "/"])
    refused(check(path), "release path does not name a release directory");
});

test("refuses without a valid anchor or with a relative path, before reading anything", () => {
  refused(check(dir, "not-a-digest"), "--expect must be a sha256 digest");
  refused(check("relative/path"), "release path must be absolute");
});

test("a hook subcommand missing from the release's CLI is refused", () => {
  const cli = join(dir, "app/cli.js");
  mutate(join(dir, "app"), 0o555, () =>
    mutate(cli, 0o444, () =>
      writeFileSync(
        cli,
        `${readFileSync(cli, "utf8")}if (process.argv[2] === "claude-wake") process.exit(3);\n`
      )
    )
  );
  const newDigest = reseal((manifest) => {
    for (const file of manifest.files)
      if (file.path === "app/cli.js") file.sha256 = fileSha256(cli);
  });
  refused(check(dir, newDigest), "hook subcommand missing from this release's CLI: claude-wake");
});
