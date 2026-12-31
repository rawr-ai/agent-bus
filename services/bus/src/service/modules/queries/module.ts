import { service } from "../../impl";

export const module = service.queries.use(({ context, next }) => {
  const { history, stationHistory, peers, stationPeers, ...shared } = context.scope.queries;
  const station = context.invocation.installation !== undefined;
  return next({
    context: {
      queries: {
        ...shared,
        peers: station ? stationPeers : peers,
        history: station ? stationHistory : history,
      },
    },
  });
});
