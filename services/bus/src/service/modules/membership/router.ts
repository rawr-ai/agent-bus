import { join } from "./router/join";
import { leave } from "./router/leave";
import { ownedAddresses } from "./router/owned-addresses";
import { takeover } from "./router/takeover";

export const router = { join, takeover, ownedAddresses, leave };
