# Habitat installation

This frame records the operator process and first-use handoff on 2026-12-23.
The [CLI reference](../architecture/interfaces.md#the-cli) owns the current
contract. The [writer frame](habitat-writer.md) covers the resident store.

## Decision

The CLI parser chooses a single topic. Participants get the loopback client.
The installation process gets the files provider with filesystem and HTTP access
from the launcher. It opens a store only when its operation requires one.
Verification accepts either the paired recovery anchor or an explicit check for
an unspent first-create reservation. The latter requires no Fluree request.

The [launcher](../../apps/agent-bus/src/serve.ts) uses a saved binding directly. If it is
missing, the launcher supplies the intended installation and store to the
installation profile and invokes the internal admission command. Only this
profile can complete an interrupted publication or spend a targeted grant.
The [storage operations](../../services/installation/src/service/modules/binding/model/policy/admission.ts) retain exclusive
spending before creation and refuse an uncertain result. The command returns
the admitted incarnation. Configuration and credentials stay with the provider.

After application stop, the launcher compares the reread record with the exact
first-use binding derived from that incarnation and the original target.
The writer opens the existing store and independently checks history, binding
and configuration before admitting tools or delivery. A failed command cannot
start the writer. There is no new network service or public admission verb.

## Evidence

- [Initialization](../../test/installation.test.ts) checks concurrent publication,
  stable identity, silent success and refusal to replace invalid state.
- [Bootstrap CLI](../../test/mailbox-bootstrap-cli.test.ts) checks exact
  verifier stdout, empty success stderr, no provider requests for a reservation,
  explicit attachment, missing evidence, lost replies, conflicts and restart.
- [Writer lifecycle](../../test/habitat-writer.test.ts) exercises a subscribed
  wait, shutdown and an unrelated unread message after reopening.
- A disposable verification run held the first HTTP request open. Interrupting
  the invoking Effect aborted that request, left the binding byte-identical
  and issued no second request. This exercise concerns an outstanding read.
  A lost creation response still requires recovery.

## Moved into current docs

- [x] Interfaces describes CLI selection and first-use sequencing.
- [x] The public command grammar and installer capabilities are unchanged.
- [x] No MCP description or agent guidance changes.
- [x] The existing installation and recovery procedures still apply.
- [x] No installed platform guarantee changes.
