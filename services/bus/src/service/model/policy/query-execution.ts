import { carrierBytes } from "@agent-bus/protocol/carrier";
import { InvalidQuery, LedgerError, QueryCapacity } from "@agent-bus/protocol/errors";
import { SAVED_QUERY_DEADLINE_SECONDS } from "@agent-bus/protocol/limits";
import {
  DEFAULT_HISTORY_LIMIT,
  type HistoryInput,
  MAX_ENVELOPE_BYTES,
  type Peers,
  type SavedQueryInput,
  type SparqlInput,
} from "@agent-bus/protocol/query";
import { QueryGateway } from "@agent-bus/store/contract";
import { withRequestOrigin } from "@agent-bus/store/observation";
import { Effect, type Semaphore } from "effect";
import {
  byName,
  type EntryRow,
  history as historyQuery,
  listing,
  peers as peersQuery,
  search as searchQuery,
} from "./catalogue.ts";
import { conversationMessage } from "./message-projection";
import { OrientationRecords } from "./orientation-store";
import {
  callScoped,
  createSelections,
  PROCESS_POLICY,
  RankedSelections,
} from "./ranked-selections.ts";
import { runSparql } from "./sparql.ts";

const PRESET_PAGE = 200;

/**
 * bus_history: without query, history backward from head (the newest window);
 * with query, search's best matches. Either pages at one t until limit, then
 * shows the messages newest last. A search pages one ranking of its own, held only for this
 * call and sized to the limit; when that ranking was cut and still yields fewer readable messages
 * than the limit, the call fails rather than return a short answer as if it were complete.
 */
export const historyPreset = (input: {
  readonly query?: string | undefined;
  readonly participant?: string | undefined;
  readonly limit?: number | undefined;
}) =>
  Effect.gen(function* () {
    const wanted = input.limit ?? DEFAULT_HISTORY_LIMIT;
    const limit = Math.min(wanted, PRESET_PAGE);
    const participants =
      input.participant === undefined ? {} : { participants: [input.participant] };
    const rows: Array<EntryRow> = [];
    let cursor: string | undefined;
    do {
      const page =
        input.query === undefined
          ? yield* historyQuery.run(
              { ...participants, direction: "backward", limit },
              { cursor },
              undefined
            )
          : yield* searchQuery.run(
              { ...participants, text: input.query, limit },
              { cursor },
              undefined
            );
      rows.push(...page.rows);
      cursor = page.next;
      if (cursor === undefined && rows.length < wanted && page.selection?.truncated === true) {
        return yield* new QueryCapacity({
          message: `The search ranked ${page.selection.entries} matches, the most one call holds, and fewer than ${wanted} of them could be read. Narrow the search or lower limit.`,
        });
      }
    } while (cursor !== undefined && rows.length < wanted);
    const kept = rows.slice(0, wanted);
    const ordered =
      input.query === undefined
        ? kept.reverse()
        : // Ids break ties between messages sent in the same millisecond. A caller's operation id
          // carries its own clock, so such a tie follows the ids, not the order of sending.
          kept.sort((a, b) => a.ts.localeCompare(b.ts) || a.id.localeCompare(b.id));
    return { messages: ordered.map(conversationMessage) };
  }).pipe(
    Effect.provideServiceEffect(RankedSelections, callScoped(input.limit ?? DEFAULT_HISTORY_LIMIT))
  );

// Leave 64 KiB of the station's 8 MiB response for JSON-RPC framing and metadata.
const STATION_PEERS_BYTES = 8 * 1024 * 1024 - 64 * 1024;
const emptyRosterBytes = carrierBytes({ peers: [] });

/** bus_peers: every page of peers at head, joined addresses only. */
const peersPreset = Effect.fnUntraced(function* (station: boolean) {
  let bytes = emptyRosterBytes;
  const peers: Array<(typeof Peers.Type)["peers"][number]> = [];
  let cursor: string | undefined;
  do {
    // The catalogue also serves ranked queries. Peers never retains a ranking.
    const page = yield* peersQuery
      .run({ limit: 500 }, { cursor }, undefined)
      .pipe(Effect.catchTag("QueryCapacity", Effect.die));
    for (const row of page.rows) {
      const peer = {
        address: row.address,
        runtime: row.runtime,
        topics: row.topics,
        ...(row.host === undefined ? {} : { host: row.host }),
        ...(row.note === undefined ? {} : { note: row.note }),
        ...(row.wake === undefined ? {} : { wake: row.wake }),
        activity: row.activity,
        ...(row.activeSince === undefined ? {} : { activeSince: row.activeSince }),
        ...(row.activityReason === undefined ? {} : { activityReason: row.activityReason }),
        mutes: row.mutes,
      };
      if (station) {
        // Both copies add a comma after the first peer. Charge the escaped text
        // and the structured row without serializing the accumulated list again.
        bytes += carrierBytes({ peers: [peer] }) - emptyRosterBytes + (peers.length ? 2 : 0);
        if (bytes > STATION_PEERS_BYTES) {
          return yield* new InvalidQuery({
            message:
              "The joined peer list exceeds the station response limit. Use bus_run_query with name peers and follow each next cursor at the same commit.",
          });
        }
      }
      peers.push(peer);
    }
    cursor = page.next;
  } while (cursor !== undefined);
  return { peers };
});

/** Construct once per writer. The saved-query deadline includes waiting for a permit. */
export const makeQueryExecution = (
  gateway: QueryGateway["Service"],
  pool: Semaphore.Semaphore,
  records: OrientationRecords["Service"]
) => {
  const selections = createSelections(PROCESS_POLICY);
  const queries = <A, E>(
    effect: Effect.Effect<A, E, QueryGateway | RankedSelections | OrientationRecords>
  ) =>
    effect.pipe(
      Effect.provideService(QueryGateway, gateway),
      Effect.provideService(RankedSelections, selections),
      Effect.provideService(OrientationRecords, records),
      pool.withPermits(1)
    );
  const peers = (station: boolean) =>
    queries(peersPreset(station)).pipe(withRequestOrigin("bus_peers"));
  const operations = {
    peers: () => peers(false),
    stationPeers: () => peers(true),
    history: (params: typeof HistoryInput.Type) =>
      queries(historyPreset(params)).pipe(
        withRequestOrigin(params.query === undefined ? "bus_history" : "bus_history_text")
      ),
    sparql: ({ query, t }: typeof SparqlInput.Type) =>
      queries(runSparql(query, t)).pipe(withRequestOrigin("bus_sparql")),
    run: ({ name, args, ledger, t, cursor, maxPageBytes }: typeof SavedQueryInput.Type) => {
      const query = queries(
        Effect.suspend(() => {
          const operation = byName(name);
          if (operation === undefined) {
            return Effect.fail(new InvalidQuery({ message: `No saved query is named ${name}.` }));
          }
          return operation.invoke(
            args ?? {},
            { ledger, t, cursor },
            maxPageBytes ?? MAX_ENVELOPE_BYTES
          );
        })
      );
      return query.pipe(
        withRequestOrigin(
          name === "search"
            ? "bus_search"
            : name === "history"
              ? "bus_saved_history"
              : "bus_saved_query"
        ),
        Effect.timeoutOrElse({
          duration: `${SAVED_QUERY_DEADLINE_SECONDS} seconds`,
          orElse: () =>
            Effect.fail(
              new LedgerError({
                message: `The saved query did not finish within ${SAVED_QUERY_DEADLINE_SECONDS} seconds.`,
              })
            ),
        })
      );
    },
    list: () =>
      queries(
        Effect.map(
          Effect.flatMap(QueryGateway, (gateway) => gateway.pin),
          listing
        )
      ),
  };
  return operations;
};
