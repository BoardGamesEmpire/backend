// BetterAuth does not export this, but we need it for our custom PoliciesGuard
export const IS_PUBLIC_KEY = 'PUBLIC';
export const IS_OPTIONAL_KEY = 'OPTIONAL';

export const TRACEPARENT_HEADER = 'traceparent' as const;
export const CORRELATION_ID_HEADER = 'x-correlation-id' as const;

/**
 * The response headers a page on another origin may read, beyond the few a
 * browser always shows a script. `Date` lets a page measure its clock against
 * the server's (#202), the two `Retry-After` headers say how long to wait
 * before asking again, and the rest let a download resume (#62).
 *
 * The api's CORS options take this list. A handler that writes its own
 * `Access-Control-Expose-Headers` replaces theirs, so it must include it too,
 * as the tus server does (#1507).
 */
export const CORS_EXPOSED_HEADERS: readonly string[] = [
  'Date',
  'Retry-After',
  'X-Retry-After',
  'Accept-Ranges',
  'Content-Range',
  'ETag',
];

/**
 * Metadata key carrying the serialized {@link Actor} between BGE services
 * over gRPC. Set by the outbound actor-metadata interceptor on the
 * caller side, consumed by the trusted-internal inbound interceptor on
 * the receiver side. Value is base64-encoded UTF-8 JSON.
 *
 * Trust model: the gRPC channel itself is the boundary (mTLS / network
 * policy in production, loopback in dev). No signing or HMAC at this
 * layer — receivers structurally validate but do not authenticate the
 * payload cryptographically.
 *
 * This metadata is NOT propagated to OTel spans. PII filtering for
 * spans happens in `@bge/otel`'s `ActorSpanProcessor`; the actor
 * carried here remains the source of truth for audit log entries on
 * the receiver side.
 */
export const BGE_ACTOR_HEADER = 'x-bge-actor' as const;

/**
 * Metadata key naming the plugin DataGateway a call is for. A call to the
 * coordinator over the gateway gRPC protocol carries it, so the coordinator
 * knows which plugin's driver answers the call (#1083).
 */
export const BGE_GATEWAY_ID_HEADER = 'x-bge-gateway-id' as const;
