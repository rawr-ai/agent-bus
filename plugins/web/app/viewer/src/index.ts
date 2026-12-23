import { defineWebAppPlugin } from "@habitat-ai/sdk/plugins/web";
import { defineWebEffect } from "@habitat-ai/sdk/plugins/web/effect";
import { Effect } from "effect";

export interface ViewerAsset {
  readonly body: Uint8Array;
  readonly contentType: string;
}
export type ViewerAssets = ReadonlyMap<string, ViewerAsset>;

/** Only the build manifest supplies paths. No request path reaches the filesystem. */
export const viewerWeb = defineWebAppPlugin.factory<ViewerAssets>()((assets) => ({
  capability: "viewer",
  routes: Array.from(assets, ([path, asset], index) => ({
    id: `asset-${index}`,
    path,
    effect: defineWebEffect({
      effect: ({ input }) =>
        Effect.sync(
          () =>
            new Response(input.method === "HEAD" ? null : new Uint8Array(asset.body), {
              headers: { "content-type": asset.contentType, "cache-control": "no-store" },
            })
        ),
    }),
  })),
}));
