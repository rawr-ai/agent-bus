import { service } from "../../impl";
import { makeObservations } from "./model/policy";
export const module = service.observations.use(({ context, next }) =>
  next({ context: { observations: makeObservations(context.deps.pages) } })
);
