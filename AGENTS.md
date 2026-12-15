# DinQorAI Backend Rules

## Active implementation

- The backend is the TypeScript Cloudflare Workers reconstruction in `workers/`.
  Runtime, deployment, and testing rules live in `workers/AGENTS.md` and
  `workers/README.md`.
- The former Java/Spring Boot services were removed from the repository. Nothing in
  this tree builds with Maven; historical Java designs survive only in git history and
  in `docs/`.

## API and authentication

- Return the shared `{ "code": number, "message": string, "data": null }` error shape.
- Keep every error code aligned with a real HTTP status; custom business codes need an
  explicit semantic status mapping.
- Authentication failures use HTTP 401 and the canonical login-expired response; never
  return HTTP 200 for a missing, expired, or invalid token.
- Authorization checks include resource ownership, not only authentication.
- Preserve JSON field names and HTTP routes unless the task explicitly changes the
  public contract.
- Do not catch broad errors merely to return an empty object or generic success.
  Intentional degradation must be logged with a normalized reason.

## Module boundaries

- Transport layers map and validate only. They must not contain persistence queries,
  remote orchestration, retries, or domain state transitions.
- Domain state must not depend on framework or vendor types; keep CSDN, OSS, mail,
  model, and MCP details out of core article and plan models.
- Cross-module calls target a documented contract. Avoid circular dependencies;
  introduce a port or move the shared concept to the module that owns its lifecycle.

## Transactions, concurrency, and idempotency

- Keep AI, CSDN, OSS, SMTP, MCP, and other network calls outside database transactions.
- Persist intent first, call remotely, then persist the result separately.
- Retryable mutations require a stable idempotency key backed by a unique constraint.
- State transitions use conditional updates containing the expected previous state; a
  zero-row update means a lost race, not success.
- Multi-platform publication is not one distributed transaction; persist each platform
  attempt independently.
- Keep compensation explicit; do not silently delete durable task or publication
  history after a partial failure.

## External integrations

- Put each vendor or protocol integration behind a local interface and translate
  payloads and errors at the adapter boundary.
- Configure timeouts for every outbound call; no production call may be unbounded.
- Retry only classified transient failures. Do not retry authentication or validation
  errors, and do not retry non-idempotent publications without reconciliation.
- Never surface raw vendor exceptions, response bodies, or credential-bearing request
  details through public APIs — but do keep the actionable reason (such as a missing
  signing configuration) visible instead of replacing it with a generic message.
- Automated tests never publish real articles, send real mail, or upload to production
  storage.

## Credentials and security

- Store platform credentials per user and platform; global credential keys are
  forbidden for multi-user capabilities.
- Encrypt cookies, refresh tokens, and platform credentials at rest with authenticated
  encryption; keep keys outside source control and version encrypted data for rotation.
- Never log passwords, verification codes, JWTs, cookies, API keys, authorization
  headers, or credential blobs.
- Rate-limit login, registration, verification codes, authorization handoff,
  publication, and expensive AI generation.
- Every private task, plan, media, and publication query scopes by the current user
  unless the resource is explicitly public.

## Configuration

- Secrets and environment-specific endpoints come from runtime configuration, never
  from source control.
- Features with credentials, schedulers, or external side effects stay disabled by
  default until their configuration is present.
- Removing a field from a runtime-settings catalog is a breaking change: stored values
  still carry the retired key, so readers must tolerate it.

## Testing

- Cover idempotency, duplicate delivery, stale claims, retry exhaustion, partial
  multi-platform failure, and restart recovery for durable workflows.
- Tests must not need network access, production credentials, a real mailbox, or a real
  publication account.
- Do not weaken or delete a failing test to make the build pass. Bug fixes include a
  regression test.

## Implementation safety

- Preserve user changes in a dirty worktree and avoid rewriting unrelated files.
- Prefer small, behavior-preserving batches. Preserve routes, tables, serialized
  fields, config keys, and security behavior unless explicitly changing them.
- Never commit local credentials or runtime configuration.

## 定时发文计划（blog-content-plan）要点

- 计划状态语义：ACTIVE=待执行、RUNNING=运行中、FINISHED=一次性计划成功终态、FAILED=失败终态；
  前端多语言文案与徽标需同步（`blogPlans.status*` key）。
- 一次性计划终态会把 `next_run_at` 置 NULL：该列必须保持可空，改回 NOT NULL 会让一次性计划
  卡死在 RUNNING。
- 调度器默认关闭，需在运行时配置里显式打开。
- 崩溃恢复必须区分成败：stale 一次性计划若已有成功 run 则补记 FINISHED，否则标记 FAILED 并
  失败其 in-flight runs，避免把已发布成功的内容报成失败。
