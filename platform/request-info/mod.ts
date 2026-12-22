/**
 * `@spy4x/platform/request-info` — request metadata for a log line or an error report, built
 * from a Hono context.
 *
 * {@link requestInfoFromContext} reads the client IP through `platform/rate-limit/client-ip.ts`'s
 * trust boundary rather than trusting `X-Forwarded-For` unconditionally.
 *
 * @module
 */

export {
  type RequestInfo,
  requestInfoFromContext,
  type RequestInfoOptions,
} from "./request-info.ts"
export { type TrustedProxyHeader } from "../rate-limit/client-ip.ts"
