import { defineApp } from "@habitat-ai/sdk/app";
import { viewerRpc } from "../../plugins/server/internal/viewer/src/index.ts";
import { type ViewerAssets, viewerWeb } from "../../plugins/web/app/viewer/src/index.ts";

export const viewerApp = (assets: ViewerAssets) =>
  defineApp({ id: "viewer", plugins: [viewerWeb(assets), viewerRpc] });
