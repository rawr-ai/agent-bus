import { sealService } from "@habitat-ai/sdk/service";
import { definition } from "./service/base";
import { router } from "./service/router";

export const participantService = sealService(definition, { view: router });
