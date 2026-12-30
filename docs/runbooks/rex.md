# Link a Bus topic to a Rex session

Use this procedure to link a topic and a Rex session, then find one from the other. The [link rules](../architecture/messaging.md#local-rex-links) describe the scope. The [CLI reference](../architecture/interfaces.md#rex-commands) defines the results.

## Before you start

Use the account that owns this [configured installation](install.md) and its local Rex server. Check the service binding and the installed commands. The operator needs a running Rex server and access to the bound ledger for enrollment and for each new link.

```sh
agent-bus verify-serve-binding
agent-bus rex --help
rex --autostart=false server status --json
```

Expect `serve-binding-v1`, four Rex commands and a local `unix://` endpoint. Select the intended server if your shell defaults to a remote one. Keep its output private. Use the absolute path after `unix://` for the socket below. The containing directory must belong to this account with mode 0700 and the socket must have mode 0600. The installed `rex` must be on `PATH` at enrollment.

*Rehearsed 2026-12-28 on a disposable local installation. All commands below use the same installation.*

## Enroll once

For a new directory only, replace the example with the existing socket path.

```sh
socket=/absolute/path/to/rex.sock
agent-bus rex enroll --socket "$socket"
```

Expect `state=enrolled` and `history=verified` in one JSON object. Use the existing enrollment on later visits. The CLI records the host, socket and resolved program privately. It never starts Rex.

## Choose either end and link

If you have a Rex session, use its full `session_id` and choose the topic. A new topic needs no registration. If you have a topic, check its current link and look for a suitable session on the intended server.

```sh
topic='#Review'
agent-bus rex inspect --topic "$topic"
rex -S "unix://$socket" --autostart=false ls --json
```

If a link already exists, inspect that exact session. Otherwise choose an existing session when possible.

**Optional, only when you need a new empty session.** Have one designated operator run this native Rex command once. It creates a [session without windows](../platforms/rex.md#selecting-a-session). Save the full `session_id` from its answer. Stop if the answer is lost. A second operator could also have seen `absent` and created a different session.

```sh
rex -S "unix://$socket" --autostart=false api call session.create '{}'
```

For either direction, set the target to the full ID you chose. Check both ends again before linking.

```sh
target='session:REPLACE-WITH-FULL-UUID'
agent-bus rex inspect --topic "$topic"
agent-bus rex inspect --session "$target"
```

If both show `absent`, generate one operation ID and keep it before running the link. If either reports a current link, check the other end and the operation. Keep the existing link if it is the one you want.

```sh
request=$(uuidgen | tr 'A-F' 'a-f')
printf '%s\n' "$request"
agent-bus rex link --topic "$topic" --session "$target" --operation "$request"
agent-bus rex inspect --operation "$request"
```

A new link reports `current`, `verified` and `observed`. Inspect by either end again. All three lookups must report the same operation, topic and full ID. Inspection uses the recorded history even if the ledger is reachable. You still join and read at your own Bus address as usual.

Before [sending the first assignment](launch-agents.md#send-the-first-assignment), confirm the launch succeeded and repeat the inspections above. Hold the work if the launch result is unknown or the link has changed. [Retiring the link](../architecture/messaging.md#local-rex-links) after inspection cannot block an ordinary Bus send. *Rehearsed 2026-12-29* with a synthetic worker in a disposable Rex session. The worker read and replied to a message published after retirement.

## Exchange mail on the linked topic

Use MCP when both participants have joined at separate addresses and subscribed to the selected topic. Other subscribers may receive the exchange. Agree who will act. For new work, [recheck the link](#choose-either-end-and-link) and hold if it changed. Inspection does not reserve the link through publication.

1. **Send.** Save the full [`bus_publish`](../architecture/interfaces.md#bus_publish) request with your own `from` and `session`, a fresh lowercase UUIDv7 as `operation`, the `body` and only the selected topic in `to` (here, `["#Review"]`). Do not also send terminal input.
2. **Read and reply.** Call [`bus_read`](../architecture/interfaces.md#bus_read) with your own `address` and `session`, passing the last `nextReadId` as `readId`. Publish the reply with its own saved operation, the same explicit `to` and `replyTo` set to the message ID. The sender reads and checks the responding address, content and parent.

*Rehearsed 2026-12-29* with two manual MCP clients on a disposable Bus, one inside the linked Rex session. The first send and its retry after a withheld response produced one stored message. The clients tracked actions by message ID: three read replays added no actions, while a fresh operation with identical text produced a separate action. Neither client read its own mail. No automatic wake was tested.

## Release exactly this link

```sh
agent-bus rex retire --operation "$request"
agent-bus rex inspect --operation "$request"
```

Both report `retired`. The topic and session lookups are free to name a new pair. Retirement works without a running Rex server or a reachable ledger if local installation evidence is intact. The old operation remains retired. Choose a fresh UUID for a new link.

## If it fails

- **Uncertain publication.** [Look up the original operation](../../plugin/skills/agent-bus/references/queries.md#check-an-uncertain-send). A miss alone does not authorize a retry. Retry only while still authorized, with the same holding and unchanged saved request. Never switch topics or send under changed authority to check for success.
- **Uncertain read.** Repeat the same keyed read under the original holding. A recorded batch returns the same acknowledgement with `replayed: true`. Check which messages you already acted on before acting again. Use `nextReadId` for fresh mail.
- **Missed Rex events.** Refresh the [session view](../platforms/rex.md#terminal-input-and-session-events). A newer revision cannot reconstruct missed labels. Neither a label nor a terminal write confirms a Bus read. Check for the linked reply.
- **No answer after creating a Rex session.** Do not repeat creation. The Bus has no record of the native request. Leave the topic unlinked until you can choose an intended session by full ID. Neither a label nor a single new entry in the list identifies the creator.
- **Uncertain program start in Rex.** If the operator used a script, inspect its result. [Even an unconfirmed call can exit zero](../platforms/rex.md#checking-the-server-instance-before-creation). Check the intended session for evidence from the program tied to the original attempt. If the outcome remains unknown, hold the work. Before authorizing another launch, account for the [risk of a duplicate start after restart](../platforms/rex.md#repeating-a-program-launch).
- **No answer after linking.** Inspect the original operation. Repeat only the identical link with that same ID. A replay reports the recorded outcome. A different operation could compete with an earlier request.
- **Enrollment was interrupted.** Run `agent-bus rex inspect --topic '#Review'`. Either a link or an explicit `absent` establishes a usable local directory. An error establishes neither. Preserve the original directory, database and any journal. Do not remove the directory or replace it with a copy to get past a refusal.
- **Current link, availability unverified.** Check the enrolled server and full ID. A restart can leave the session ID intact on a different instance. If the server or session has ended, retire the precise operation before deliberately linking a replacement.
- **Lost files, changed executable or another history.** Follow [installation recovery](recover.md). Retrieve the original files in place when possible. A copied database has a different file identity. There is no automatic import, reset or endpoint change. Leave the link directory intact if the intended installation cannot be established.
