import { SqliteWatchStore } from "@agent-bus/watches/providers/sqlite";
import { bindWatchAuthority } from "../services/hosted/src/service/modules/access/model/policy/authority.ts";

export function openWatch(options: { readonly eventsPath: string; readonly resource: string }) {
  const store = new SqliteWatchStore(options);
  return { store, ...bindWatchAuthority(store, options.resource), close: () => store.close() };
}
export type OpenWatch = ReturnType<typeof openWatch>;
