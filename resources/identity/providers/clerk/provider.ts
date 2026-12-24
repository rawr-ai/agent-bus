import { Effect, Schema, Stream } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

const Text = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024));
export const Provider = Schema.Struct({
  issuer: Text,
  userInfo: Text,
  authorizationEndpoint: Text,
  tokenEndpoint: Text,
});
const Discovery = Schema.Struct({
  issuer: Text,
  userinfo_endpoint: Text,
  authorization_endpoint: Text,
  token_endpoint: Text,
});
const UserInfo = Schema.Struct({ sub: Text });
const denied = () => new Error("Peer access denied.");
const MAX_IDENTITY_BYTES = 16_384;
const IDENTITY_TIMEOUT = "5 seconds";

const canonicalHttps = (value: string) => {
  const url = new URL(value);
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.href !== value && url.origin !== value)
  )
    throw denied();
  return url;
};

/** No redirects, retries, identity cache or raw provider error text. The scope owns the response body. */
const json = (request: HttpClientRequest.HttpClientRequest) =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient;
    const response = yield* HttpClient.withScope(client).execute(request);
    if (response.status !== 200) return yield* Effect.fail(denied());
    const body = yield* response.stream.pipe(
      Stream.runFoldEffect(
        () => ({ chunks: [] as Array<Uint8Array>, size: 0 }),
        (state, chunk) => {
          state.size += chunk.length;
          if (state.size > MAX_IDENTITY_BYTES) return Effect.fail(denied());
          state.chunks.push(chunk);
          return Effect.succeed(state);
        }
      )
    );
    return yield* Effect.try({
      try: (): unknown =>
        JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(body.chunks))),
      catch: denied,
    });
  }).pipe(
    Effect.scoped,
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual", cache: "no-store" }),
    Effect.timeout(IDENTITY_TIMEOUT),
    Effect.mapError(denied)
  );

/** Pin discovery to the approved issuer and endpoints before the host binds. */
export const discoverProvider = (provider: typeof Provider.Type) =>
  Effect.gen(function* () {
    yield* Effect.try({
      try: () => {
        const issuer = canonicalHttps(provider.issuer);
        if (issuer.origin !== provider.issuer) throw denied();
        for (const value of [
          provider.userInfo,
          provider.authorizationEndpoint,
          provider.tokenEndpoint,
        ]) {
          if (canonicalHttps(value).origin !== issuer.origin) throw denied();
        }
      },
      catch: denied,
    });
    const document = yield* json(
      HttpClientRequest.get(`${provider.issuer}/.well-known/openid-configuration`)
    ).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Discovery)), Effect.mapError(denied));
    if (
      document.issuer !== provider.issuer ||
      document.userinfo_endpoint !== provider.userInfo ||
      document.authorization_endpoint !== provider.authorizationEndpoint ||
      document.token_endpoint !== provider.tokenEndpoint
    )
      return yield* Effect.fail(denied());
    return provider;
  });

/** UserInfo attests the accepted provider token and subject, not MCP audience or application scope. */
export const identifyOwner = (provider: typeof Provider.Type, accessToken: string) =>
  json(
    HttpClientRequest.get(provider.userInfo).pipe(
      HttpClientRequest.setHeader("authorization", `Bearer ${accessToken}`)
    )
  ).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(UserInfo)),
    Effect.map((identity) => identity.sub),
    Effect.mapError(denied)
  );
