export type AgentImageProviderReason =
  | "content_policy_violation"
  | "rate_limit_exceeded"
  | "insufficient_quota"
  | "authentication_failed"
  | "model_not_found"
  | "invalid_image"
  | "invalid_request"
  | "payload_too_large"
  | "upstream_timeout"
  | "upstream_unavailable";

/** Carries only allowlisted diagnostics; never includes provider bodies or credentials. */
export class AgentImageProviderError extends Error {
  constructor(
    readonly stage: "request" | "http" | "response" | "image" | "usage",
    readonly providerStatus?: number,
    readonly networkReason?: "timeout" | "connection",
    readonly providerReason?: AgentImageProviderReason,
  ) {
    super(`Image provider failed at ${stage}`);
    this.name = "AgentImageProviderError";
  }
}
