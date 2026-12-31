# Station service

Own the decisions taken on an enrolled installation. Keep the mailbox, the
authority to act and its durable predecessor with the Bus service. The station
does not read Fluree. It holds the selected local route and the private
authority port for their shared lifetime.

Consumers enter through `@agent-bus/station/client`. Put external interfaces
in `src/service/model/ports` and build them in the app. Keep the shared wire
types in the protocol package. Use native Effect procedures and a single
Habitat bridge import in the service implementation. A module receives only
its selected dependencies and scope.

Use `bun run check:fast` at the workspace root for the shared compiler and
lint checks. Run `bunx --no-install habitat check --owner @agent-bus/station --json`
to inspect the service rules. Finish with the repository's full check.
