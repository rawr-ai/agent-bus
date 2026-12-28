import type { ViewerClient } from "@agent-bus/viewer-contract/rpc";
import { createORPCClient } from "@orpc/client";
import { RPCLink } from "@orpc/client/fetch";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { ViewerErrorBoundary } from "./ViewerErrorBoundary";
import { ViewerRoute } from "./ViewerRoute";

const client: ViewerClient = createORPCClient(
  new RPCLink({ origin: location.origin, url: "/rpc" })
);
createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ViewerErrorBoundary>
      <ViewerRoute client={client} />
    </ViewerErrorBoundary>
  </StrictMode>
);
