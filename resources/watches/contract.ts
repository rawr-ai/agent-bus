import type { WatchAuthority } from "../../src/private-web/watch-authority.ts";
export type Watches = Pick<WatchAuthority, "prepare" | "resolve">;
