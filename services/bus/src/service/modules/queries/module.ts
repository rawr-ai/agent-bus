import { service } from "../../impl";

export const module = service.queries.use(({ context, next }) => {
  const { peers, stationPeers, ...shared } = context.scope.queries;
  return next({
    context: {
      queries: {
        ...shared,
        peers: context.invocation.installation === undefined ? peers : stationPeers,
      },
    },
  });
});
