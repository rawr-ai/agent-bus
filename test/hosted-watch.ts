import { bindWatchAuthority } from "@agent-bus/hosted/client";
import { SqliteWatchStore } from "@agent-bus/watches/providers/sqlite";

export function openWatch(options: { readonly eventsPath: string; readonly resource: string }) {
  const store = new SqliteWatchStore(options);
  return { ...bindWatchAuthority(store, options.resource), close: () => store.close() };
}
export type OpenWatch = ReturnType<typeof openWatch>;
