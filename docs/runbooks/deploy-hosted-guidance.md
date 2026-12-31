# Update hosted guidance

Refresh an existing direct MCP connection or update the skill in an existing hosted plugin. The host rebind is in [hosted peer](deploy-hosted-peer.md), and native plugin changes are in [activate](deploy-activate.md#when-the-plugin-changed).

## Before you start

For Business, run the [hosted tools baseline](deploy-hosted-peer.md#accept-hosted-tools-in-work) before deploying a changed tool contract or changing a direct connection's or workspace app's catalogue or tool policy. Hold routine changes until both stages pass. Use that procedure for a specifically scoped repair of a failing baseline.

For an eligible change to instructions or skill files only, follow [guidance-only acceptance](deploy-hosted-peer.md#accept-a-guidance-only-hosted-release) for the existing Business or Personal app.

| When | Go to |
| --- | --- |
| A changed tool contract has been deployed to a direct connection | [Refresh directly connected MCP tools](#refresh-directly-connected-mcp-tools) |
| The skill belongs to a Git-synced workspace marketplace | [Update the existing hosted plugin's skill](#update-the-existing-hosted-plugins-skill), first paragraph. If it vendors with Habitat, see [Advance the hosted skill branch](deploy-activate.md#advance-the-hosted-skill-branch) |
| The skill belongs to an existing Personal definition | [Update the existing hosted plugin's skill](#update-the-existing-hosted-plugins-skill), steps 1–5 |

## Refresh directly connected MCP tools

After deploying a changed tool contract, refresh the existing direct connection. Keep the original app and saved connection. A Git marketplace sync updates the package separately.

- **Business administrator.** Open the installed plugin's **More actions > Manage for workspace > Tools > Refresh**. Review and publish changes through the existing approval flow. Preserve unrelated tool policy. If refresh is scheduled for next use, recheck the preview after the member call. The retained Enterprise/Edu app UI documents **Manage Legacy Apps > Enabled > Tool control**.
- **Work member.** In **Settings**, select the original app and use **Refresh** if available. This control is separate from workspace approval. Follow the [hosted tools acceptance check](deploy-hosted-peer.md#accept-hosted-tools-in-work) in a fresh conversation.
- **Personal.** Use **Settings > Manage app > Refresh tools**, then reopen the attached app under **View details > Apps**. Exercise the changed call in a fresh conversation with the original app.

Compare the fetched description and schema with the served contract. Record missing controls and clipped or stale previews. Mark any unseen metadata as unverified. Keep authenticated discovery, member calls and skill readback separate. A successful call or a revised reference cannot establish which schema the client loaded. See [observed refresh results and the public directory route](../platforms/mcp-openapi.md#chatgpt-plugin-source-and-update-routes). *Observed live 2026-12-30 UTC on Work and Personal. The full acceptance sequence remains unverified.*

## Update the existing hosted plugin's skill

First establish **which definition owns the update**. For a GitHub-managed workspace marketplace, update the reviewed content in its existing source and ref; use its scheduled sync or select **Sync now** in the intended workspace. Check the sync report and reread the original plugin there. Do not upload a ZIP or use the Personal save below. A 404 in a different workspace is not evidence that the definition needs to be created. See the [source and update routes](../platforms/mcp-openapi.md#chatgpt-plugin-source-and-update-routes). When that marketplace vendors the skill with Habitat, admit the exact commit on [`refs/heads/release/hosted`](deploy-activate.md#advance-the-hosted-skill-branch). Do not use the RAWR projection, the native release ref or `main` as the skill payload. *Verified live 2026-12-27 in one Business workspace. The sync advanced the reviewed source revision and changed only the intended plugin. The installed detail showed the new version and guidance.*

If Codex also consumes the workspace marketplace, check the intended signed-in profile separately. Request `plugin/list` with `marketplaceKinds: ["workspace-directory"]` and `forceRefetch: true`. Match the original remote ID, then use the read calls in step 4 with `workspace-directory` as the marketplace. Check the installed and enabled state, backend `version`, `localVersion` and the root skill. Compare the materialized files with the reviewed workspace package. Leave the cache to the client. Record any difference and check conversation use separately. *Verified live 2026-12-27 on one workspace installation.*

For an approved update to an existing Personal definition with `apps: "./.app.json"`, preserve that definition and its app mapping. Stop on a different layout. Keep the package, mapping and private paths out of public records; no server restart, new connection or credential change is needed.

1. Privately record the existing plugin and app identity, saved connection, and applicable required, workspace availability and audience settings; record any setting you cannot inspect as unknown. From that plugin's detail, choose **More actions > Download plugin ZIP**. Set `BASE_PLUGIN_ZIP` to its absolute path, `BUS_SKILL_ROOT` to the absolute path of `plugin/skills/agent-bus` in the exact reviewed release supported by this hosted binding (not the RAWR projection, `release/native-skill` or `main`), and `PLUGIN_VERSION` to a newer numeric `major.minor.patch` version. This procedure refuses prerelease and build suffixes; review those separately. Snapshot the download in private staging, record its digest, and inspect that snapshot and the skill before extracting either:

   ```sh
   umask 077
   if plugin_stage=$(mktemp -d "${TMPDIR:-/tmp}/agent-bus-plugin.XXXXXX"); then
   (
   set -e
   cp "$BASE_PLUGIN_ZIP" "$plugin_stage/baseline.zip"
   cmp "$BASE_PLUGIN_ZIP" "$plugin_stage/baseline.zip"
   shasum -a 256 "$plugin_stage/baseline.zip" > "$plugin_stage/baseline.sha256"
   unzip -Z1 "$plugin_stage/baseline.zip"
   zipinfo -l "$plugin_stage/baseline.zip"
   unzip -t "$plugin_stage/baseline.zip"
   find "$BUS_SKILL_ROOT" -exec ls -ld {} +
   )
   else
     printf '%s\n' 'Could not create private staging; stop.' >&2
     false
   fi
   ```

   Expected: the current manifest and `.app.json` are present once, CRC checks pass, and all entries and skill files are regular files or directories. Stop on duplicate or case-colliding names, absolute or traversal paths, backslashes, links, unexpected layout or content. Preserve all unrelated members and metadata. *Checked read-only 2026-11-15 for the original export; inspect each new baseline independently.*

2. Recheck the pinned snapshot and use it for the build and rollback. Replace only the skill directory and edit the existing manifest's version and skill path; do not author a new app mapping:

   ```sh
   (
   set -e
   shasum -a 256 -c "$plugin_stage/baseline.sha256"
   mkdir "$plugin_stage/original" "$plugin_stage/package" "$plugin_stage/verify"
   unzip -qq "$plugin_stage/baseline.zip" -d "$plugin_stage/original"
   cp -R "$plugin_stage/original/." "$plugin_stage/package/"
   if [ -e "$plugin_stage/package/skills/agent-bus" ]; then
     mv "$plugin_stage/package/skills/agent-bus" "$plugin_stage/previous-skill"
   fi
   mkdir -p "$plugin_stage/package/skills"
   cp -pR "$BUS_SKILL_ROOT" "$plugin_stage/package/skills/agent-bus"
   python3 - "$plugin_stage/package/.codex-plugin/plugin.json" "$PLUGIN_VERSION" "$plugin_stage/baseline.zip" <<'PY'
   import json, pathlib, re, sys, zipfile
   def unique(pairs):
       result = {}
       for key, value in pairs:
           if key in result:
               raise ValueError("duplicate manifest key")
           result[key] = value
       return result
   def numeric_version(value):
       if not isinstance(value, str) or not re.fullmatch(
           r"(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)", value
       ):
           raise SystemExit("Expected a numeric major.minor.patch version; stop.")
       return tuple(int(part) for part in value.split("."))
   def reject_constant(_):
       raise ValueError("invalid JSON constant")
   path, version = pathlib.Path(sys.argv[1]), sys.argv[2]
   manifest = json.loads(path.read_text(), object_pairs_hook=unique, parse_constant=reject_constant)
   if (manifest.get("apps") != "./.app.json" or
       manifest.get("skills", "./skills/") != "./skills/" or
       numeric_version(version) <= numeric_version(manifest.get("version"))):
       raise SystemExit("Unexpected manifest or version; stop.")
   manifest.update(version=version, skills="./skills/")
   path.write_text(json.dumps(manifest, indent=2, ensure_ascii=False, allow_nan=False) + "\n")
   with zipfile.ZipFile(sys.argv[3]) as baseline:
       mode = (baseline.getinfo(".codex-plugin/plugin.json").external_attr >> 16) & 0o777
   if not mode:
       raise SystemExit("Manifest mode unavailable; stop.")
   path.chmod(mode)
   PY
   cp "$plugin_stage/baseline.zip" "$plugin_stage/candidate.zip"
   if unzip -Z1 "$plugin_stage/candidate.zip" | grep -q '^skills/agent-bus/'; then
     zip -qd "$plugin_stage/candidate.zip" 'skills/agent-bus/*'
   fi
   (cd "$plugin_stage/package" &&
     zip -q "$plugin_stage/candidate.zip" .codex-plugin/plugin.json &&
     zip -qrD "$plugin_stage/candidate.zip" skills/agent-bus)
   )
   ```

   Expected: a protected, digest-pinned baseline and one candidate at `"$plugin_stage/candidate.zip"`, with the selected skill and a newer version. Stop on any command failure. *The reviewed live update used a separately built candidate; this procedure has synthetic coverage.*

3. Inspect the candidate's inventory, modes and CRC as in step 1 before extracting it. Then recheck the pinned baseline and compare the mapping, selected skill, manifest and other members without printing their contents:

   ```sh
   unzip -Z1 "$plugin_stage/candidate.zip"
   zipinfo -l "$plugin_stage/candidate.zip"
   unzip -t "$plugin_stage/candidate.zip"
   ```

   Stop before extraction if the inventory or modes are unsafe or unexpected. Otherwise continue:

   ```sh
   (
   set -e
   shasum -a 256 -c "$plugin_stage/baseline.sha256"
   unzip -qq "$plugin_stage/candidate.zip" -d "$plugin_stage/verify"
   cmp "$plugin_stage/original/.app.json" "$plugin_stage/verify/.app.json"
   diff -rq "$BUS_SKILL_ROOT" "$plugin_stage/verify/skills/agent-bus"
   diff -qr "$plugin_stage/original" "$plugin_stage/verify" || [ "$?" -eq 1 ]
   python3 - "$plugin_stage/original/.codex-plugin/plugin.json" \
     "$plugin_stage/verify/.codex-plugin/plugin.json" "$PLUGIN_VERSION" <<'PY'
   import json, pathlib, sys
   original, candidate = (json.loads(pathlib.Path(p).read_text()) for p in sys.argv[1:3])
   original.update(version=sys.argv[3], skills="./skills/")
   if original != candidate:
       raise SystemExit("Unexpected manifest change; stop.")
   print("Manifest fields match the intended update.")
   PY
   shasum -a 256 "$plugin_stage/candidate.zip" > "$plugin_stage/candidate.sha256"
   )
   ```

   Expected: `cmp` and the skill comparison are silent; the directory comparison reports only the intended manifest and skill changes, and the final message confirms the manifest fields. Compare the inventory and modes with step 1, including unchanged members, and stop on any unexpected difference. A digest pins the candidate for upload. *The independently reviewed live candidate preserved the mapping and matched every selected skill file; this procedure has synthetic coverage.*

4. Recheck the candidate digest. Choose one update route for the **existing** Personal definition. If a save is uncertain, reread the original before attempting another write.

   ```sh
   shasum -a 256 -c "$plugin_stage/candidate.sha256"
   ```

   **Codex app-server**

   - **Identify.** With an already signed-in client, call `plugin/list` with `marketplaceKinds: ["created-by-me-remote"]` and `forceRefetch: true`. Take the existing entry's `remotePluginId`. Call `plugin/read` with `remoteMarketplaceName: "created-by-me-remote"` and that exact ID in `pluginName`, not the package name. Match the backend `version`, declared app and skill to the approved baseline. Do not substitute `localVersion` or proceed on a missing or ambiguous match.
   - **Save once.** Confirm the expanded directory still contains exactly the verified candidate files, including the unchanged `.app.json`. Call `plugin/share/save` with only `pluginPath` (absolute path to the verified expanded directory, **not** the ZIP) and `remotePluginId` (that existing ID). Omit `discoverability` and `shareTargets`; never drop the ID to get past a refusal. Require the returned ID to match. On a timeout or unexpected response, reread before considering another write.
   - **Verify.** From an independent signed-in installation, force a fresh list and read the same remote ID. Check the backend version, enabled state, same app and skill, and the previously recorded settings. Compare `plugin/skill/read` (`remoteMarketplaceName`, `remotePluginId`, `skillName`) with the selected root `SKILL.md`. This checks that file, not all references. Use the existing authenticated connector for a separate bounded tool check. Keep uninspectable settings unknown. *Verified live 2026-11-27 on one Personal definition.*

   **Personal editor**

   If the app-server route is unavailable, verify the original identity and unchanged baseline in the signed-in owner’s web UI. Stop if either is uncertain. Use the controls the original definition offers.

   - **Upload new version.** Select the verified ZIP under **More actions**. *Observed live 2026-11-15.*
   - **Edit > Advanced.** If the picker cannot select the ZIP, use the file tree for text-only edits. Check each original against the baseline. Copy only the changed files from the verified package, including the manifest. Leave `.app.json` and sharing settings unchanged. Check the modified paths against the reviewed diff before publishing once. *Verified live 2026-12-27 on one definition.*

   Reload the original detail. Verify the version, app identity, settings and saved connection. Download a fresh ZIP, repeat the inventory and safety checks from step 1 and extract it into a separate empty private directory. Set `export_dir` to that directory. Run `diff -qr "$plugin_stage/verify" "$export_dir"`. Expect no output and exit zero. ZIP packaging can change even when every file matches. A preview can truncate a long reference. On any mismatch, keep both archives and the error for [recovery](#if-it-fails). *Full file comparison verified live 2026-12-27 after an Advanced edit. Recovery through the upload control remains unverified.*

   **Check conversation use after either route.** Open a fresh conversation with only that app. Allow the client to consult the skill and its bundled references. Ask about a changed detail without supplying the answer. Check the answer and look for the original skill in **Sources**. Record missing attribution separately from an incorrect answer. Verify authenticated tool access in a separate bounded call. *Skill attribution and reference content observed live 2026-12-27 in Personal.*

5. After a successful check, set `PLUGIN_BACKUP_DIR` to a **new** absolute directory in the owner's protected backup area, outside the staging directory. Retain both archives and their digests, then remove only this procedure's extracted staging:

   ```sh
   (
   set -e
   umask 077
   shasum -a 256 -c "$plugin_stage/baseline.sha256"
   shasum -a 256 -c "$plugin_stage/candidate.sha256"
   mkdir -m 700 "$PLUGIN_BACKUP_DIR"
   cp "$plugin_stage/baseline.zip" "$PLUGIN_BACKUP_DIR/baseline.zip"
   cp "$plugin_stage/candidate.zip" "$PLUGIN_BACKUP_DIR/candidate.zip"
   cmp "$plugin_stage/baseline.zip" "$PLUGIN_BACKUP_DIR/baseline.zip"
   cmp "$plugin_stage/candidate.zip" "$PLUGIN_BACKUP_DIR/candidate.zip"
   shasum -a 256 "$PLUGIN_BACKUP_DIR/baseline.zip" "$PLUGIN_BACKUP_DIR/candidate.zip" > "$PLUGIN_BACKUP_DIR/SHA256SUMS"
   )
   ```

   Expected: the new protected backup directory holds byte-equal archives and their digests. Before cleanup, verify that `plugin_stage` still names this invocation's private temporary directory, that it is not a link, and that the retained archives are outside it. Only then remove its known entries:

   ```sh
   (
   set -e
   rm -r "$plugin_stage/original" "$plugin_stage/package" "$plugin_stage/verify"
   if [ -d "$plugin_stage/previous-skill" ]; then rm -r "$plugin_stage/previous-skill"; fi
   rm "$plugin_stage/baseline.zip" "$plugin_stage/baseline.sha256" \
      "$plugin_stage/candidate.zip" "$plugin_stage/candidate.sha256"
   rmdir "$plugin_stage"
   )
   ```

   Expected: only the owned staging directory is gone; `rmdir` refuses unexpected leftovers. On a failure, keep the remaining files and inspect them before retrying. *The extraction and retention commands have synthetic coverage; cleanup and rollback through the upload control remain unverified.*

## If it fails

| Symptom | Action |
| --- | --- |
| Hosted plugin update or fresh-client skill check fails | Stop and preserve the baseline and candidate, saved connection and observed error. Follow [the hosted plugin update](#update-the-existing-hosted-plugins-skill); a listed skill, healthy server or passing fixture alone does not establish client use. |
| Anything else | Diagnose with [operate](operate.md) and [recover](recover.md). |
