import { ORPCError, ResponseError } from "@orpc/client";

/** The status is on the response for both plain refusals and decoded oRPC errors. */
export const rpcStatus = (error: unknown): number | undefined => {
  const responseError = error instanceof ORPCError ? error.cause : error;
  return responseError instanceof ResponseError ? responseError.response.status : undefined;
};
