import { impl } from "./impl";
import { router as commands } from "./modules/commands/router";

export const router = impl.router({ commands });
