# Lyraora Cloudflare Workers

This workspace is the actively maintained Cloudflare Workers reconstruction
of the backend. The Java/Spring Boot version is no longer maintained and is
retained as historical reference only. New backend features and fixes target
Workers; this maintenance status does not imply that every migration or
production deployment step has been completed.

## Production Split-Account Topology

Production Workers are intentionally split across two Cloudflare accounts to
distribute free-tier quota. Do **not** deploy all seven services into a single
account:

| Cloudflare Account | Wrangler Profile | Workers & D1 Databases |
|---|---|---|
| `dinqor` | default | `dinqor-gateway`, `dinqor-core`, `dinqor-agent`, `dinqor-payment` |
| `dinqor-web` | `aural-target` | `dinqor-platform-integration`, `dinqor-content-automation`, `dinqor-bloghtml-preview` (+ Pages `xiaod`) |

- Use `pnpm deploy:all` (configured with `CLOUDFLARE_ACCOUNT_ID` and
  `CF_WEB_ACCOUNT_ID` in git-ignored `.deploy.env`) to deploy each service to
  its designated account automatically.
- Same-account Service Bindings are only used within the same account
  (`gateway/agent/payment ↔ core` on `dinqor`; `content-automation ↔
  platform-integration` on `dinqor-web`). Cross-account calls use explicit
  `*_SERVICE_URL` HTTPS vars (`*.dinqor.workers.dev` /
  `*.dinqor-web.workers.dev`) authenticated via `CLUSTER_INTERNAL_SECRET`.

## D1 capacity rehearsal (local only)

Run from `workers/` in a fresh PowerShell session. This builds the current mappers
before running the optional workload tests. The D1 fixtures use disposable local
workerd storage, not remote SQL, model calls, or customer balances.

```powershell
$env:D1_ACCEPTANCE = '1'
try { pnpm check } finally { Remove-Item Env:D1_ACCEPTANCE }
```

Read the row totals in `scripts/agent-d1-budget.test.mjs` diagnostics:

- **Production application account:** add the five-user Agent workload (20 turns
  each, 60 persisted chunks and a full replay per turn) and Core billing (one
  precheck, one charge and a duplicate delivery per turn). These are separate
  mapper/handler simulations, not an end-to-end HTTP load test. Budget extra
  model calls, tool approvals, image jobs, exports, and other traffic separately.
  A separate short-answer test connects HTTP handlers, the queue consumer, SSE
  reconnects, and Core settlement on two local databases. It substitutes identity,
  queue transport and model output. Compare these totals with the high-chunk
  scenario; do not add both for the same 100 turns.
- **Content account:** the simulated day covers 1,440 scheduler attempts, 144
  successful refreshes of 15 boards, one view per refresh, and a saturated
  cleanup backlog. Allow another 28,800 writes for legacy cascades even if local
  counters miss them. Forced refreshes bypass the interval and are extra.
- **Management account:** budget logs and configuration independently. Unused
  quota in another account cannot be counted as application capacity.

Before acceptance, record UTC date, active versions, and each account's D1 Daily
usage. Do not substitute rolling 24-hour figures or top-query samples. For reads
and writes separately add used rows, remaining background work through UTC
midnight, and remaining scenario load. Avoid double-counting an entire simulated
day as *remaining* background. Stop if any account exceeds 80% of its confirmed
limit or if measurements are missing. Verify actual five-user flows and check
for quota errors and post-run totals before signing off. A local pass does not
authorize a migration; follow `services/agent/ISOLATION.md` for any cutover.

## Start locally

From this directory:

```powershell
pnpm install
pnpm generate:routes
pnpm dev
```

`pnpm dev` applies pending local D1 migrations and starts Wrangler's local
runtime for the seven target Workers. It generates temporary service tokens and a
local JWT secret in
ignored `.dev.vars` files and removes files it created when stopped with
Ctrl+C. Each Worker exposes `/healthz` and `/readyz`.
With the stack running, `pnpm smoke:agent` creates and removes a temporary local
identity and verifies the Agent Gateway conversation CRUD/share path without
calling a model provider. `pnpm smoke:payment` creates and removes a temporary
local admin identity, then checks that Gateway routes virtual-pay settings and
product reads to Payment, applies a signed WeChat delivery callback twice, and
checks the owner-scoped order plus Core's one-time entitlement ledger.
With the stack running, `pnpm smoke:preview` checks Gateway creation, Preview
D1 metadata, the public raw page, and its CSP headers. `pnpm smoke:publication`
creates and removes a local
test user and draft through the Gateway, retries the same idempotency key,
calls Content Automation's internal publication route through Platform
Integration, and verifies the failed-attempt record in Content D1 when the
synthetic user has no Juejin credential.
The Gateway reads its route and access-policy manifests from the Java route
inventory and `docs/auth-policy.yaml`. It verifies Java-compatible access JWTs,
asks Core to confirm the account is active before forwarding a private request,
enforces the ADMIN policy, strips caller-supplied identity/forwarding headers,
and adds trusted identity, service-authentication, and correlation headers.
It supports HTTPS service URLs across Cloudflare accounts and streams upstream
responses without buffering. CORS defaults to `https://dinqor.cn`; set
`CORS_ALLOWED_ORIGINS` to a comma-separated origin list for each deployment.
The Gateway's Cloudflare Rate Limiting binding applies a coarse limit of 120
requests per route and actor per minute. It uses the verified user ID when
available and the Cloudflare edge IP for anonymous traffic. This limit is
eventually consistent and location-local, so it is not used for billing or
other exact accounting. Wrangler's local development runtime simulates the
binding; local counters do not represent production Cloudflare locations.
The Workers do not depend on Redis; durable application state belongs to the
owning service's D1 database.
For local Agent-to-Core and Agent-to-Content calls, the runner injects loopback
HTTPS-contract URLs and starts Core and Content before Agent. Production calls
use HTTPS URLs and service tokens, so the services can be deployed to different
Cloudflare accounts without Worker Service Bindings.
Content Automation serves public blog listing/recent and category/tag reads,
owner-scoped article creation, idempotent external publication, and view counts
from its own D1. Article detail reads inline text from D1 or fetches an OSS-backed
body through the configured public HTTPS base URL. A scheduled cleanup expires
view-dedup records. Owner-scoped notifications support list, unread count,
read acknowledgements, internal creation, and cursor-based SSE replay from
Content D1. Private article management and status/stat routes are owner-scoped,
and large article bodies remain in OSS. The Core admin diagnostic persists a
two-minute live-broadcast event for active Content SSE connections and reports
their leased connection count without adding a durable user notification.
The private media library stores owner metadata in Content D1 and uploads image
bytes up to 20 MiB to Aliyun OSS under `CONTENT_MEDIA_OSS_OBJECT_PREFIX` (default
`photos/blog`). New images are served through Content's public media proxy at
`CONTENT_MEDIA_PUBLIC_BASE_URL`; the OSS bucket can stay private. Existing image
URLs remain as stored. For this account migration, new objects use
`ALIYUN_OSS_BUCKET=dinqor`, while `ALIYUN_OSS_LEGACY_BUCKET=food-cinder` lets
workers read and clean up older objects. Local `pnpm dev` points the media URL
to its local Content Worker when OSS is configured.
Scheduled plan CRUD, owner-scoped run-history reads, and timezone-aware next-run
preview use a separate Content D1 schema; referenced Core
recitation material IDs are checked through `CORE_SERVICE_URL` and the protected
`CORE_SERVICE_TOKEN`. Blog plans also support Core-backed topic-series
generation, batch creation of one-shot schedules, scheduled and manual model
execution, review and compliance gates, local article creation, optional CSDN/
Juejin publication, usage billing, run history, and owner notifications. The
durable BlogAgent task/session API and email reminders use D1 and the same
Controller → Service → Interface → Mapper structure. Configure `MAIL_FROM`;
Content sends due reminders through Platform's authenticated Resend contract
and charges successful sends through Core. Knowledge, Studio, and
Components are outside this migration target.

Core serves password/code login, registration, email verification, password
reset/change, profile updates, access-token validation/revocation, QR login,
WeChat mini-program login/binding, administrator user listing/status, model
provider and feature-model configuration, and WeChat credential routes. It also
serves personal recitation material CRUD, filtered lists, archive/restore,
attempt uploads and history from its own D1 database. When explicitly enabled,
audio bytes go to Aliyun OSS and the scheduled DashScope ASR worker stores
transcripts, alignment reports, and mastery updates in D1; audio bytes never
enter D1. Configure OSS access and the `recitation_asr` model feature before
setting `RECITATION_ENABLED=true`. Model-provider management defaults off; enable it with
`ADMIN_MODEL_GATEWAY_ENABLED=true` and configure the `MODEL_PROVIDER_ENCRYPTION_KEY`
secret. Admin-managed WeChat credentials use the
`WECHAT_CREDENTIAL_ENCRYPTION_KEY` secret. Both Core keys must be Base64-encoded
32-byte AES keys and remain stable while encrypted values are stored. The local
runner forwards optional legacy WeChat `WECHAT_MINIAPP_APP_ID` and
`WECHAT_MINIAPP_APP_SECRET` shell variables without writing them to tracked
files when no D1-managed credential is set. Cross-account WeChat linking
returns a conflict when completing it would require moving records in another
Worker's D1; those services remain outside this migration slice.

Core owns points accounts, registration grants, the idempotent points ledger,
public balance/history/price reads, administrator model-price writes, and the
private `/internal/agent/billing/*` contract. Balances and prices use
milli-points. Registration grants default to 2,000,000 milli-points. Agent text
turns now precheck balance through Core and submit provider-reported token usage
after a successful turn using a deterministic idempotency key. The bounded
`delegate_subtask` child loop charges each model subcall and the parent synthesis
with distinct idempotency keys.

Core also exposes Agent-only material create/search/count/get and quiz open/record
contracts under `/internal/agent/recitation/*`. They use Core's recitation D1
tables, scope reads and writes by owner, bind quiz sessions to a conversation,
and write score evidence plus mastery changes in an atomic D1 batch. The local
smoke verifies ownership, scoring, retries, and cross-conversation rejection
with `pnpm smoke:core-recitation`. Agent now has owner-scoped
`query_knowledge` and user-requested `create_knowledge` tools over Core's
protected HTTPS contract; `pnpm smoke:agent-approvals` verifies both through
the local Gateway and D1. `start_knowledge_quiz` opens a Core-owned session
bound to the current conversation, then asks the configured model to generate
questions from the returned material; `record_knowledge_quiz` stores per-question
  answers and scores through Core's atomic grading contract. The same local smoke
  checks the generated session, conversation ownership, and D1 attempt. Structured
  quiz cards are persisted as replayable Agent messages/events; multi-file artifact
  cards validate paths and content limits before persistence. The local Agent
  smoke verifies both card types through Worker and D1.

Core also accepts owner-authenticated recitation audio uploads when
`RECITATION_ENABLED=true`. It stores recordings in Aliyun OSS, stores attempt
and provider state in D1, runs a scheduled DashScope ASR queue, and atomically
records deterministic transcript alignment and mastery updates. Configure
Core's OSS secrets and an enabled `recitation_asr` DashScope model before
turning the feature on. The default remains disabled.

Core and Agent verify Java-compatible access tokens;
production `JWT_SECRET` must match the Java identity service's secret. The
local runner creates one ephemeral secret shared by these Workers; local
authenticated requests need a token signed with that local value. POST
`/api/auth/refresh` uses Java-compatible stateless refresh JWTs while
`AUTH_REFRESH_PROTOCOL_ENABLED=false`. Setting it to `true` enables D1-backed
opaque refresh sessions with 25-second idempotent replay, 24-hour reuse
detection, and AES-GCM encrypted successor tokens. Provide a stable
Base64-encoded 32-byte `AUTH_REFRESH_ENCRYPTION_KEY`; password changes, admin
status changes, and logout revoke sessions. The local runner forwards these
settings from the shell for isolated local verification. `pnpm
smoke:core-refresh` starts an isolated Core Worker and D1 database to exercise
rotation, concurrent replay, reuse revocation, and logout through HTTP.

Agent tool execution continues across intermediate results, with a maximum of
20 calls per turn and duplicate-write protection. Ordinary memory, image resend,
and quiz-recording results do not finish the whole request. Quiz delivery waits
for user answers; approval pauses and the durable image task retain their own
execution boundaries. Coordinator tool events carry a persisted invocation ID,
also used during live delivery. Argument-dependent executor factories resolve
each call separately; two blog generations receive distinct Content request
keys. Web and Mini Program restore the latest result per invocation in its
original turn rather than appending repeated delivery snapshots.

Queued multi-step turns stream public progress as `commentary` events. An update
contains a model-written `message` or a verified presentation `stage` (`draft`,
`submitted` or `inspecting`), page `count` and available `title`. Draft counts require
complete page objects. The Agent writes the replay event and assistant message in
one owner- and run-scoped D1 batch, then restores recent updates on handoff to
suppress repeats. A short public summary heading may update `activity_title`
while the turn is running. It has no entry in message history. Direct chat
streams its answer independently. An explicit `client_not_allowed` refusal can
skip the same user's denied model route when another route is available. This
lasts for the current call sequence and up to two minutes in a warm isolate.

Agent owns D1-backed conversation creation, listing, detail and message
history reads. New message requests accept optional `locale` (`zh` / `en`) and
`replyLanguage` (`auto` / `zh` / `en`). Explicit user language or translation
requests take priority, followed by a fixed reply preference, or automatic
language selection from the current question and conversation context. Ambiguous
first turns fall back to `locale` (Chinese for legacy clients). These preferences
are captured for each turn and never rewrite persisted message content or restart
an existing stream. Agent also owns
pin/read state, public sharing, model turns, SSE and WebSocket streaming,
cancellation, replayable events, and versioned personal Skills. An enabled
Skill may expose the registered `publish_post` tool. Agent records its canonical
arguments and fingerprint in D1, waits for the owner to approve, and only then
calls Content Automation; ambiguous publication outcomes are kept as `UNKNOWN`
and are not automatically retried. `remember` and `recall_memory` use a
user-scoped Agent D1 table and inject related memories into later turns. This
first tool set supports one-file upload up to 20 MiB to Aliyun OSS. Agent D1
stores only owner/object metadata; turns accept attachment IDs, enforce owner
scope, and refresh short-lived OSS URLs before model calls. Responses API models
receive image and document blocks; Chat Completions models receive image blocks.
Image uploads register an owner-scoped media asset in Content Automation over
its authenticated HTTPS contract; Agent D1 stores the returned media ID and
uses compensating cleanup if its attachment row cannot be saved. The
`image_generate` tool reads Core's `blog_agent_image` feature candidates,
registers the generated image in Content's OSS-backed gallery, and charges
reported image usage through Core. For local fallback configuration, pass
`AGENT_IMAGE_MODEL_BASE_URL`, `AGENT_IMAGE_MODEL_API_KEY`,
`AGENT_IMAGE_MODEL_NAME`, and `AGENT_IMAGE_MODEL_API_STYLE` to `pnpm dev`.
Responses API models receive document attachments as file blocks. Chat
Completions models receive image blocks; local document extraction/OCR is not
implemented.
Outbound MCP servers are owner-scoped in Agent D1, use AES-GCM encrypted
headers, cache a bounded tool catalog, and reject insecure/private destinations
and redirects. Every third-party MCP invocation waits for owner approval;
ambiguous outcomes are recorded as `UNKNOWN` and are not retried. Enable the
feature with `AGENT_MCP_CLIENT_ENABLED=true` and a stable Base64 32-byte
`AGENT_MCP_CREDENTIAL_ENCRYPTION_KEY`. `schedule_plan` and `email_reminder`
create Content-owned records only after an immutable owner approval. Their
create requests use the approval invocation ID as an idempotency key. Plan
pause/resume/edit and reminder pause/resume use owner-projected Content HTTPS
calls; plan cancellation/deletion and reminder deletion require approval.
`delegate_subtask` uses only owner-scoped read-only tools and returns bounded
findings to a parent synthesis call. Child and synthesis model usage are billed
separately. Disconnecting SSE does not cancel a turn. Ordinary chat streams directly from the request, including transient answer previews.
With `AGENT_RUNS` bound, the Agent queue consumer owns background work (attachments,
explicit tools, artifact requests and likely continuations). A scheduled handler
re-dispatches missed deliveries. The initial SSE `accepted` event carries
`background: true` for these turns. Clear the queue indicator on `started`.
HTTP 403 diagnostics use `agent.model.forbidden` with a provider ID and a bounded
error category hint. No upstream error body is logged. Recovery uses D1 checkpoints, never a blind replay of writes.
An inline turn has no queue recovery. See the [Agent rollout and recovery notes](services/agent/migrations/README.md#turn-recovery-and-metering).
The deployment needs the same
`JWT_SECRET` as Core, a private Core URL/token, and a Content Automation
URL/token. Core supplies decrypted managed model candidates only over the
service-token-protected `/internal/agent/model-config` contract. For local
approval verification, start `pnpm dev` with the four `AGENT_MODEL_*` variables
set to the deterministic mock configuration used by `pnpm smoke:agent-approvals`;
the mock never contacts an external model provider.

```powershell
$env:AGENT_MODEL_BASE_URL = "http://127.0.0.1:49871/v1"
$env:AGENT_MODEL_API_KEY = "agent-approval-smoke-only"
$env:AGENT_MODEL_NAME = "agent-approval-smoke"
$env:AGENT_MODEL_API_STYLE = "CHAT_COMPLETIONS"
pnpm dev
```

In another terminal, run `pnpm smoke:agent-approvals`. The runner exposes
these optional mock values only to the local Agent process; they are not
production-required secrets.

Payment owns virtual-pay settings, products, and orders in its D1. Its
`PAYMENT_SETTINGS_ENCRYPTION_KEY` is a Base64-encoded 32-byte AES key, stable
per deployment, and the admin API never returns the AppKey. Order creation asks
Core to validate the one-time WeChat login code against the account's bound
OpenID, then returns the WeChat HMAC signatures. Core's protected entitlement
contract extends a subscription once per trade number without downgrading an
existing tier. Payment status is owner-scoped. Reconciliation queries WeChat and
checks the paid amount before granting; the signed XML delivery callback is
idempotent and matches the local order before granting. The local runner creates
temporary Payment keys and uses a loopback Core URL; production uses HTTPS and
separate service tokens, including when the Workers run in different Cloudflare
accounts. Local delivery smoke tests use a synthetic pending order; live WeChat
login and query-order calls still need configured credentials.

Platform Integration now owns per-user CSDN/Juejin credential metadata and the
shared Juejin category/tag catalog in D1. The catalog sync command uses the
stored Juejin cookie and CSRF token, preserves provider IDs as text, and is
bounded to ten 100-tag pages per run. Its protected internal Juejin publisher
accepts an ownership-checked content projection, creates a provider draft, and
publishes it; Content Automation remains the owner of publication idempotency
records.
The protected internal CSDN publisher signs the legacy CSDN API requests,
converts Markdown while escaping raw HTML and unsafe links, uploads remote
Markdown images, and marks expired per-user cookies. Content Automation keeps
the idempotency record, a 30-second per-user cooldown, and a five-successful-
publications-per-UTC-day limit in D1. Mocked tests cover the provider adapter;
live CSDN requests still need credentials.
Public CSDN/Juejin post-sync routes take the Gateway-projected owner and call
Content's protected publication contract. Content checks ownership and keeps
the durable, fenced idempotency record. OAuth 2.1 supports dynamic client
registration, PKCE consent, one-time codes, rotating refresh tokens, and
replay-family revocation. Streamable HTTP MCP blog and publishing tools use
those OAuth grants and enforce the granted scope for every call. MCP servers
and provider tools stay disabled unless their per-deployment feature variables
are enabled. Platform connections are authorized from the website through the
browser extension; the worker holds no browser driver and never drives one.

Imported browser credentials are AES-GCM encrypted with
`PLATFORM_CREDENTIAL_ENCRYPTION_KEY`, bound to both provider and user, and never
returned by status APIs. The public status and disconnect routes are
owner-scoped; trusted service calls can import credentials during staged data
transfer. The public `POST /api/publishing/juejin/catalog/sync` command requires
the Gateway-projected owner and that user's Juejin credential. Catalog freshness defaults to 24 hours and can be changed with
`JUEJIN_CATALOG_FRESHNESS_HOURS`. Its verification-mail and catalog endpoints
follow the Controller → Service → Interface → Mapper layering.

Content Automation exposes the owner-authenticated `POST /api/blog/posts`
create route. Idempotency keys are stored with a request fingerprint in Content
D1; bodies up to 256 KiB stay inline and larger Markdown bodies use signed OSS
PUT/DELETE requests under the `article-content/posts/` prefix. The service
returns 409 if a key is reused with a different request. Content also exposes
the internal contract for Agent-initiated external publication attempts.
`POST /internal/agent/publications/{postId}/sync/{platform}` reads an
owner-scoped post from Content D1, loads OSS-backed text when needed, calls
Platform Integration over an authenticated service URL, and stores a fenced
attempt/result record in Content D1. Repeated successful requests return the
stored result; an active D1 lease rejects concurrent retries. Juejin and CSDN
are wired through the Platform Worker. CSDN publication has an atomic per-user
cooldown and UTC daily limit in Content D1.
The public blog list, detail, taxonomy, view-count, and Core managed-count
contracts now compose through `BlogPublicController` and `BlogPublicService`
with D1 and OSS adapters in the Mapper layer. Agent's Skill-gated
`publish_post` tool calls this contract only after a durable owner approval in
Agent D1.

For local text-model calls, either enable Core's admin model gateway, add an
enabled Agent feature-model configuration and set its encryption key, or set
`AGENT_MODEL_BASE_URL`, `AGENT_MODEL_API_KEY`, and `AGENT_MODEL_NAME` in the
shell before `pnpm dev`. The latter values are copied only into Agent's ignored
temporary `.dev.vars`. Use `AGENT_MODEL_API_STYLE=CHAT_COMPLETIONS` for that
protocol; the default is the OpenAI Responses API. Production model credentials
belong in Core's encrypted provider configuration or Agent Worker Secrets, never
in tracked Wrangler variables.

BlogHTML Preview now creates public, rate-limited preview sessions and serves
the isolated sandbox page with the legacy CSP, no-store, and nosniff headers.
Production mode writes the HTML body to a private `blog-html-preview/` OSS
prefix; D1 stores only its key, byte count, checksum, and expiry. Expired
objects and metadata are removed by a 15-minute cron. Local `pnpm dev` uses
`local-inline` mode and serves preview URLs through the Gateway.

For production, set a distinct `INTERNAL_SERVICE_TOKEN` Secret on each business
Worker and set the matching outgoing token Secret on Gateway (`AGENT_SERVICE_TOKEN`
for Agent, for example). Gateway, Core, and Agent need the Java
issuer's `JWT_SECRET`. Gateway also needs `CORE_SERVICE_URL` and
`CORE_SERVICE_TOKEN` so it can check that private-route callers are still
active. Configure each `*_SERVICE_URL` variable with that service's HTTPS base
URL; local Gateway URLs use `127.0.0.1` only for Wrangler development.
Configure each Secret on the Worker in every target Cloudflare account; these
bindings are per Worker and are not copied from another account.

```sh
pnpm exec wrangler secret put INTERNAL_SERVICE_TOKEN --config wrangler.jsonc
pnpm exec wrangler secret put JWT_SECRET --config wrangler.jsonc
```

Run the commands from each service directory. Add `JWT_SECRET`,
`CORE_SERVICE_TOKEN`, and each corresponding `*_SERVICE_TOKEN` Secret from the
Gateway directory. Agent and Payment also need `CORE_SERVICE_URL` and
`CORE_SERVICE_TOKEN` configured to reach Core across accounts; each outgoing
Core token must match Core's `INTERNAL_SERVICE_TOKEN`. Agent additionally needs
`CONTENT_AUTOMATION_SERVICE_URL` and `CONTENT_AUTOMATION_SERVICE_TOKEN`; that
token must match Content Automation's `INTERNAL_SERVICE_TOKEN`. Payment also needs
`PAYMENT_SETTINGS_ENCRYPTION_KEY` and `WECHAT_VIRTUAL_PAY_MESSAGE_TOKEN` as
Worker Secrets. Configure the same message token in the WeChat platform and set
its delivery URL to `https://<gateway-host>/api/virtual-pay/notify`. The Core
Worker must have its WeChat Mini Program credentials configured. These Secrets
are set separately on each target Worker/account. Internal contracts are not
included in the public Gateway route manifest.
Platform Integration needs its own stable `PLATFORM_CREDENTIAL_ENCRYPTION_KEY`
Secret in each target Cloudflare account; rotating it requires re-encrypting
that account's credential rows. Run `pnpm smoke:platform` with the local stack
to check encrypted import, Gateway status ownership, and disconnect.
Platform Integration also needs its Content and Core service URLs and matching
service tokens. Public post-sync requests delegate to Content's protected
publication endpoint; MCP publication billing calls Core's protected billing
contract. Set `MCP_OAUTH_PUBLIC_BASE_URL` to the public OAuth origin and
`MCP_OAUTH_ENABLED=true` to enable OAuth. Enable each tool surface with
`MCP_BLOG_ENABLED`, `MCP_CSDN_ENABLED`, `MCP_DUAL_ENABLED`,
`MCP_JUEJIN_ENABLED`, and `MCP_WECHAT_MP_ENABLED`. Platform account linking uses the
`browser-extension` Manifest V3 package: the extension opens a normal local
platform tab and submits credentials through a five-minute, one-use task. This is
the only authorization flow; no remote browser endpoint is configured or needed.
The unified `/mcp` endpoint exposes `notify_task_completed` with the separate
`mail:notify` OAuth scope. Reauthorize existing clients to grant it. When the
user requests notifications, have the agent call this tool after success with
`{"taskId":"report-42","title":"Weekly report","summary":"Report is ready."}`.
Use a unique taskId per run and reuse the same arguments on retry. The tool
resolves the active account's linked email through Core and uses Content's
immediate plain-text mail delivery and billing. Only SENT counts as success.
The MCP server cannot observe external task completion on its own.

Apply new local D1 schemas with
`pnpm exec wrangler d1 migrations apply dinqor-platform-integration-local --local --config wrangler.jsonc`
from `workers/services/platform-integration`.
For CSDN publishing, configure `PLATFORM_CSDN_API_KEY` and
`PLATFORM_CSDN_WEB_CONSOLE_SECRET` as Worker Secrets on Platform Integration in
each target Cloudflare account. From that service directory, run:

```sh
pnpm exec wrangler secret put PLATFORM_CSDN_API_KEY --config wrangler.jsonc
pnpm exec wrangler secret put PLATFORM_CSDN_WEB_CONSOLE_SECRET --config wrangler.jsonc
```

Content Automation also needs a `PLATFORM_INTEGRATION_SERVICE_URL` Worker
variable and a `PLATFORM_INTEGRATION_SERVICE_TOKEN` Secret whose value matches
Platform Integration's `INTERNAL_SERVICE_TOKEN`. Set the URL to the Platform
Worker's HTTPS endpoint in each deployment account; the contract supports the
Workers being in different Cloudflare accounts. Local `pnpm dev` generates a
temporary token pair and uses `http://127.0.0.1:8790`.

For local reads of legacy public OSS-backed article bodies without OSS keys, set
`CONTENT_OSS_PUBLIC_BASE_URL` to the old bucket's HTTPS base URL. Object keys are
appended by the service; do not include credentials or query strings in this
value. With OSS keys configured, article reads check `ALIYUN_OSS_BUCKET` first
and use `ALIYUN_OSS_LEGACY_BUCKET` only when the object is absent.

For private OSS objects, set `ALIYUN_OSS_ENDPOINT` to the OSS endpoint and, when
it is a regional endpoint such as `oss-cn-beijing.aliyuncs.com`, set
`ALIYUN_OSS_BUCKET` to the bucket name. The region is inferred from standard
regional endpoints; set `ALIYUN_OSS_REGION` explicitly for a custom endpoint.
Then provide `ALIYUN_OSS_ACCESS_KEY_ID` and `ALIYUN_OSS_ACCESS_KEY_SECRET` in
the shell before `pnpm dev`. The runner places these values only in ignored,
temporary `.dev.vars` files for Core, Agent, Content Automation, BlogHTML
Preview, and Platform Integration, then removes files it created on shutdown.
Each Worker reads them from its `env` binding (`env.ALIYUN_OSS_ACCESS_KEY_ID`
and `env.ALIYUN_OSS_ACCESS_KEY_SECRET`).
In Cloudflare, configure the AccessKey values as Worker Secrets on each of those
five Workers; endpoint, `ALIYUN_OSS_BUCKET=dinqor`,
`ALIYUN_OSS_LEGACY_BUCKET=food-cinder`, and region can be ordinary variables.
Set Content's `CONTENT_MEDIA_PUBLIC_BASE_URL` to
`https://dinqor-content-automation.dinqor.workers.dev/api/public/blog/media`.
Workers sign private object requests server-side, so credentials never reach
the Gateway response or browser. If neither AccessKey value is configured,
article reads use the configured public HTTPS base URL. Give the OSS RAM
principal the object read/write permissions required by the enabled service
prefixes.
The default private-object prefix is `article-content/`; override it with
`CONTENT_OSS_OBJECT_PREFIX` only when the bucket uses a different prefix.

Platform Integration also uses these bindings for file upload and download.
Set `PLATFORM_OSS_PREFIX` to the `platform-files` prefix (the default) and
grant that Worker `oss:PutObject`, `oss:GetObject`, and `oss:DeleteObject`
only under `platform-files/*`. Its files are delivered through the public
`/api/download/{filename}` route; the signed OSS request remains server-side.

BlogHTML Preview uses the same OSS endpoint, bucket, region, and Secret bindings
when it is deployed. Configure `ALIYUN_OSS_ACCESS_KEY_ID` and
`ALIYUN_OSS_ACCESS_KEY_SECRET` separately on the BlogHTML Preview Worker in each
Cloudflare account. Its RAM principal needs `oss:PutObject`, `oss:GetObject`,
and `oss:DeleteObject` only for the `blog-html-preview/*` prefix. Keep the
checked-in production storage mode set to `oss`; the local runner selects
`local-inline` unless `BLOG_HTML_PREVIEW_STORAGE_MODE=oss` is explicitly set.
Add an OSS lifecycle rule for this prefix so orphaned objects left by a failed
database write are eventually removed.
`BLOG_HTML_PREVIEW_PAGE_URL_PATTERN` and
`BLOG_HTML_PREVIEW_FRAME_ANCESTORS` must match the isolated preview domain and
the front-end origins allowed to embed it.

From the BlogHTML Preview service directory, add both AccessKey values as
Worker Secrets in each target account:

```sh
pnpm exec wrangler secret put ALIYUN_OSS_ACCESS_KEY_ID --config wrangler.jsonc
pnpm exec wrangler secret put ALIYUN_OSS_ACCESS_KEY_SECRET --config wrangler.jsonc
```

From the Content Automation service directory, add each production secret
separately while authenticated to each target Cloudflare account:

```sh
pnpm exec wrangler secret put ALIYUN_OSS_ACCESS_KEY_ID --config wrangler.jsonc
pnpm exec wrangler secret put ALIYUN_OSS_ACCESS_KEY_SECRET --config wrangler.jsonc
```

| Service | Local URL |
|---|---|
| Gateway | `http://127.0.0.1:8787` |
| Core | `http://127.0.0.1:8788` |
| Agent | `http://127.0.0.1:8789` |
| Payment | `http://127.0.0.1:8794` |
| Platform Integration | `http://127.0.0.1:8790` |
| Content Automation | `http://127.0.0.1:8791` |
| BlogHTML Preview | `http://127.0.0.1:8792` |

Run `pnpm check` to verify the generated public route manifest and TypeScript
types. Local D1 databases are emulated by Wrangler; Docker is not required for
this Worker runtime. Docker Desktop remains available for integrations that
need a separate container later.

The Content Automation D1 schema is in
`services/content-automation/migrations/`. `pnpm dev` applies all pending
migrations automatically, including publication fencing, CSDN rate limits, and
article creation idempotency, owner-scoped notifications, and blog plans. To apply
them manually, run this from
`services/content-automation`:

```powershell
pnpm exec wrangler d1 migrations apply dinqor-content-automation-local --local --config wrangler.jsonc
```

Production deployment is intentionally not configured yet: each service still
needs a real D1 database in its target account, production service URLs and
secrets, and migrated domain schemas/handlers.

CSDN account verification uses PLATFORM_CSDN_ACCOUNT_API_KEY and PLATFORM_CSDN_ACCOUNT_API_SECRET as Worker Secrets. Use the current mp console's account-request signing pair; account reads and legacy publishing need not share a signing configuration. Migration 0008 persists verified account display details. Authorization time is the credential's original authorized_at, while repeated connection checks update last_validated_at only.
# Public API notice language

Web and Mini Program clients send `Accept-Language: zh-CN` or `en` using
their current interface language. The public Gateway localizes the top-level
`message` in `{ code, message, data }` responses for every `/api/` service.
Missing or unsupported languages default to Chinese; regional variants and
quality weights are supported. Responses include `Content-Language` and
`Vary: Accept-Language` so caches distinguish the representations.

HTTP status, business codes and `data` remain unchanged. Streams, WebSocket
frames, downloads, internal service contracts and protocol endpoints are not
rewritten. Agent reply language remains a separate per-turn preference.
Known API/business notices retain their specific meaning; unknown notices use
a localized status-based fallback. Add translations for new business notices
in the Gateway catalog; its tests check existing literal error notices across
all services. No translation service or additional network request is used.


## Agent message streaming contract

Web and WeChat clients submit new turns through `POST /api/agent/conversations/:id/messages/stream`.
Clients generate `clientTurnId` before sending (16–100 letters, digits, `_` or `-`).
The optional ID is unique per conversation and returned by its owner-only detail endpoint.
A duplicate submission is a conflict, not a second turn. After the durable claim the stream
emits `accepted` with `runVersion`; generation does not delay this acknowledgement.
`POST /cancel` takes `{ runVersion }`, `{ clientTurnId }` or both, relative to that
conversation. Both must match when supplied. An obsolete target or an unscoped stop on
`runVersion > 1` returns 409. Use the acknowledged version, not a client-side turn count.

SSE comments provide a 15-second heartbeat. Web reconnects from an owner snapshot and
`GET /events?runVersion=…&afterEventId=…` (`Last-Event-ID` takes precedence). Full pages
of 100 are drained immediately; a terminal status triggers a final drain. An approval
pause is not a new turn. WeChat reads UTF-8 chunks via `onChunkReceived` and H5 uses
Fetch ReadableStream; the mini-program retains WebSocket replay for existing turns.
Clients reconcile interrupted submissions without replaying the POST. The non-streaming
`/messages` endpoint remains synchronous. Usage is metered at each model response, not
when a tool handler closes the stream. A missed Core acknowledgement is retried separately.

Web edits use `POST /fork` with `{ messageId, requestId, content }`, then send the replacement
on the returned branch. A retry reuses the branch key. The source remains untouched on a
failed submission. Only the prefix, its result events and remapped summary anchors are copied;
approval authority and execution leases are not. Legacy `/rewind` archives plain-text history
before editing and returns 409 on conflicting turns or a tail containing tool/approval records.

### Agent context and memory (Agent D1 migration `0028`)

`AGENT_MODEL_CONTEXT` is an optional Agent runtime setting, a JSON map by **exact model name**
for both Core-managed and local candidates. `*` supplies inherited defaults. Example (not a
provider specification):

```json
{"*":{"window":128000,"output":8192,"semantic":false},"small-editor":{"window":32768,"output":4096,"semantic":true}}
```

- The example wildcard values are the built-in defaults. Window range: 4,096–2,000,000;
  output range: 256–half the window. Missing/invalid output falls back to the smaller of
  8,192 and one quarter of the window. Invalid JSON uses built-in defaults. Configure
  actual provider limits before rollout. No tokens or URLs belong in this setting.
- Conversation, continuation, delegated, approval and reflection requests account for
  instructions, tool schemas, history, text, attachments, calls and observations. Background
  learning uses the same estimator. Dedicated image/audio generation and transcription
  are separate tool protocols. Input ceiling = window minus output and 5% safety margin.
  At 85% of that ceiling project stale results and remove old attachments. Under pressure
  compact executed arguments and omit disposable history before reducing the latest result.
  System instructions, the user goal, original call/result IDs, uncertainty and unfinished
  plan items are protected. Nothing rewrites pending calls or execution journals. Candidates
  start from the same original input; an irreducible overrun skips that candidate before fetch.
- `agent.model.context` reports numerical estimates before/after projection, the raw
  breakdown, correction factor, ceiling and provider usage. `agent.model.timing` reports
  upstream latency; `agent.context.compaction` reports compression mode, sizes and elapsed
  time. The estimate is **not** a tokenizer: weighted Latin/CJK and approximate image/PDF
  costs are adjusted using a bounded moving average (25% weight, sample ratio 0.9–2,
  per provider/model/protocol, at most 128 in-memory entries per isolate). Cold starts
  reset calibration. Only provider usage is billable. No prompt content is logged here.
- Rolling history uses the first candidate's calibrated token budget as well as legacy
  count/character caps. Rules pin the initial goal and prioritize explicit user constraints
  over generic numbered messages. Optional semantic extraction is **off by default**:
  enabling it authorizes one extra, separately metered request per automatic compression
  (`compaction:<last covered message ID>`, 5 s request deadline, at most 1,536 output tokens).
  Only archived text and the previous summary are supplied. No tools, search, attachments,
  or recursion. The four arrays `goals`, `constraints`, `decisions`, `pending` must contain
  verbatim user excerpts. Bad, empty, ungrounded or unavailable output falls back to rules.
  An archived statement is never proof of approval or a successful action.
- `recall_history` searches prior raw messages and answers on the owned branch only, using a
  literal keyword (100 characters max, up to six 520-character excerpts). It is not offered
  to delegated agents. Excerpts go to the main model as untrusted observations, not into
  result cards or durable receipts. They can still appear if quoted in a final answer.
  A legacy conversation without a summary keeps its first request and most recent messages
  within the 40-row read limit; intervening text remains searchable, not silently deleted.
- Explicit saved memories (including legacy entries and portrait references) remain global
  to their owner. New automatic reflections and quiz weaknesses stay in their source branch
  (40 topics max); duplicates or older updates cannot overwrite newer corrections. Explicit
  writes take precedence and clear conflicting local inferences. Rewinding removes local
  memories tied to removed user messages. A fork receives no inferred memories from its parent.

Owner API: `GET /api/agent/conversations/{id}/context` and `POST` at the same path.
The Web and mini-program **+ → Conversation context** sheet loads on demand. `usage` is
nullable and describes the **last main call**, not the next request or a live bill; `actual`
can be null. Auxiliary calls do not replace it. `summary`, `coversUntilId`, `busy`,
`canCompact` and `compacted` describe the archive. POST uses rules only and preserves all
raw rows and the latest exchange. Active turns/approvals or lost snapshot races return 409;
no work is a successful no-op. There is no shared-link context API.

#### Agent task reliability and the article edit contract

**Rollout order:** apply Content Automation migration `0023_article_body_revision.sql`
(on the Content account, not Agent D1), deploy the compatible Content service, then
roll out Agent with its existing `0025`–`0028` migrations. Do not run old, unguarded
writers alongside version-aware writers. No new secrets or paid model settings are needed.

- `get_blog_post` calls the owner-scoped `GET /api/blog/posts/mine/{id}?edit=v1`.
  `offset` and `nextOffset` are UTF-16 positions in stored text, not rendered or signed HTML.
  `limit` is 2–4,000 units (default 2,000); optional `locate` searches at or after the offset.
  A shorter latest tool observation can retain a 384-unit excerpt with a corrected cursor.
  An ID-only receipt is **not** a readable draft. Re-read before editing.
- `update_blog_draft` can change metadata without rewriting the body. Body edits require
  `postId`, `bodyVersion`, `before` (unique exact passage, up to 4,000 units) and `after`
  (literal replacement, up to 12,000 units). The mapper sends `bodyEdit: { version: 1,
  bodyVersion, before, after }` on the existing owner PUT. Unversioned model `content`
  is rejected. A missing/ambiguous passage or stale revision returns 409. Re-read and
  re-evaluate the user's request; do not retry a write upon an uncertain receipt.
- `restorePrevious: true` is a separate approval for the exact article and body version.
  Recovery restores **one previous body**, not metadata. A normal full-body editor save
  invalidates it. The editor's normal GET and full-content PUT contracts remain available.
- The tool catalog is filtered by plugin grants, then projected by task and first-candidate
  budget. `load_tools` can request an eligible group (and optionally prioritize a single
  tool) for the **next** step. Loading is not an approval. Hidden calls are rejected before
  the batch starts. Resumes revalidate checkpointed calls against current permissions.
  A very large schema, attachment, or pinned history may still need a larger model.
- Repeated user statements retain their latest position. Rules coalesce a limited set of
  clear standalone corrections (budget, deadline, language and article publication), not
  unrelated project facts. Incomplete or stale semantic excerpts fall back to rules. This
  is not a general natural-language contradiction solver; archives never grant permission.

#### Repeatable offline acceptance

From `workers/services/agent`, run `pnpm eval:offline`. The same test files also run in
`pnpm check` from `workers`. The local tests use in-memory SQLite, fake storage and model
streams. No provider configuration, production account or real publication is needed.

| Check | Evidence required |
| --- | --- |
| `BUD-01`, `BUD-02` | Cold greeting fits 4,096–128,000 windows on Chat and Responses; large optional skill/memory context is bounded. |
| `ROUTE-01`–`04` | A missing capability can be loaded; blocked tools stay blocked; mixed workflows retain their tools; undeclared writes cannot run. |
| `EDIT-01`–`03` | A usable segment reaches the model; 61,000/110,000-character bodies preserve untouched text; duplicate/stale writes, rejection and approval races are covered. |
| `CMP-01`, `CMP-02` | Three facts remain in actual outbound request bodies after 25/85 turns. This measures model input, not its understanding. |
| Compaction, recovery and approval suites | Latest correction, negation, uncertain writes, idempotency, lease recovery and approval continuity. |

With the default service graph, a fresh `你好` request went from 39 function schemas and
16,557 estimated input tokens (Responses) to 4 schemas and 2,297 (Chat: 2,296). This
is a cold-start estimator comparison, **not** a measured bill or network latency.
`evals/scenarios.json` remains the separate staging quality checklist; offline checks do
not certify live model behavior, external delivery, or every veto scenario.

#### Offline comparison

From `workers/services/agent`, run:

```sh
node --no-warnings --experimental-transform-types --import ./tests/support/register.mjs --test tests/context-engine.test.ts tests/context-storage.test.ts tests/compaction.test.ts
```

`tests/support/context-benchmark.ts` replays deterministic proofreading turns. Baseline:
`agent-compaction.ts` at `6908dbf7`, same estimator and corpus. Each row sums projected
history input over **all** requests; no constant system/schema, output, cache discounts or
provider prices. The three distinct constraints were inserted at turns 1, 33 and 77.
Local elapsed times include the measurement loop (Node 24, median of nine runs after one
warm-up, whole milliseconds); they are not network latency or a guaranteed speedup.

| Turns | Baseline → new estimated input | Facts retained | Total local ms |
| --- | ---: | ---: | ---: |
| 100 | 1,052,195 → 955,042 | 3/3 → 3/3 | 3 → 4 |
| 300 | 4,166,662 → 3,145,234 | 2/3 → 3/3 | 10 → 13 |
| 500 | 7,287,962 → 5,337,334 | 2/3 → 3/3 | 18 → 22 |

A separate 12-step tool simulation (32,768 window, 4,096 reserved output) compares
uncapped input to the projection: 1,420,074 → 232,074 cumulative estimated tokens,
20,401 peak after projection, 7 ms total local preparation. All 12 call IDs stayed paired
and the target post ID survived. Uncapped requests are hypothetical, not actual charges.
The long replay measures **rule mode**; semantic behavior is tested with synthetic streams,
not a quality or billing claim for any deployed provider.

### Request latency diagnostics

The Gateway returns `Server-Timing` durations in milliseconds: `auth` covers its
identity/rate-limit stage, `upstream` covers the downstream response headers, and
`gateway` covers processing through JSON localization. These overlapping timings
are not additive and exclude client DNS/TLS and final body delivery. No token or
user information is included. WebSocket upgrades remain untouched.

`GET /api/profile/overview?includeBlogCount=false` returns authenticated profile
and live points without a Content-service count request (`blogCount: null`). The
Mini Program uses this lightweight form; the default endpoint retains its full
statistics contract. A missing count must never be presented as zero.

Gateway and Content run in `aws:ap-southeast-1` to keep the service-binding hop
near the Content D1 primary observed in SIN. Production category probes after
co-location measured 19–87ms of Gateway processing, excluding client network and
connection setup; this does not establish latency guarantees for other routes.

Public article pagination reads the count and page records in a single D1 batch
transaction. Independent parallel reads are insufficient for a consistent page
under concurrent publication or deletion. This guarantees one response snapshot,
not a frozen snapshot across separate pagination requests.

Agent image generation emits durable `tool_start` (`outputType: image`, `invocationId`, `startedAt`), `tool_progress` (`progress`, `estimated`, `stage`), then `tool_result` or `tool_error`. Estimated progress starts at 5%, slows toward 90%, and reaches 100% when provider image bytes are ready. A transient `image_preview` event (id 0, never persisted) delivers the inline raster image before OSS upload, media registration and billing. `tool_result` replaces it with the durable asset URL after saving. The existing Worker execution context keeps the remaining save work alive after client disconnect; failed saving retains the client preview until navigation or reload. Progress timers are cleared on success and failure.

Generated-image public URLs use `CONTENT_MEDIA_PUBLIC_BASE_URL` on Content. Set
`AGENT_MEDIA_PUBLIC_BASE_URL` to the same custom-domain media base to rewrite legacy
Workers media links when reading conversation messages and workspace results. The
Gateway exposes anonymous GET `/api/public/blog/media/*/*/*/*` through Content;
object validation and media existence checks remain owned by Content.

Image presentation uses 24-hour signed OSS URLs. Content signs media responses at
read time; D1 retains durable keys. Agent re-signs owned generated-image links in
private/shared conversation history and workspace outputs using local Web Crypto,
without downloading images. Legacy public media URLs validate the existing asset
and redirect to OSS with `Cache-Control: no-store`. Immediate inline generation
preview and background media registration remain unchanged.


### Agent streaming latency diagnostics

Agent context setup starts model configuration, history, skills and MCP discovery
concurrently; optional memory lookup starts as soon as history is available.
Live `answer_preview` frames use ID 0 and `{offset,text}` (UTF-16 offsets).
They are provisional and never advance a reconnect cursor. Ordered `answer_delta`
checkpoints retain the existing string payload and durable IDs, so replay and
WebSocket subscribers remain compatible. Clients accepting previews deduplicate
checkpoint overlap by text position. One checkpoint write is in flight at a time;
new text coalesces, with a 120ms idle flush / 512-character threshold. Pending
checkpoints drain before tool/terminal events and final answers remain atomic.
A checkpoint failure aborts generation and emits a failed turn, never completion.

`agent.turn.timing` logs context, first delivery, checkpoint, drain, final save,
terminal and total durations; `agent.model.timing` logs each attempt's response
headers, first text and total durations, model/API style and HTTP status.
Neither log includes prompts, answers, credentials or provider URLs. Timing
starts at turn execution (authentication and claim happen earlier). Browser
Performance mark `agent.answer.first-frame` records the delay from starting the
client run to scheduling the first answer render; it is not a paint measurement.
Production comparisons must use the same model, prompt and conversation context;
provider generation time is outside the platform's control.

### Saved assistant portraits

Requests to view the assistant's own portrait use `image_resend` with
`source: assistant_portrait`; they do not authorize image generation. Portrait
memory stores a verified media reference under `assistant-portrait` (for example,
`assetId: 123`). Reads are scoped to the current user's memory and re-check media
ownership. A name or appearance description alone is not a saved photograph.
Missing/deleted references produce a normal explanatory reply; lookup failures
produce a retry message, never a generated replacement. Explicit requests to
create a new image continue to use `image_generate`.

## Optional management plane

See [rollout and rollback](../docs/migration/control-plane-rollout.md). The compatibility deployment remains the default. The management gateway uses the existing gateway implementation with a restricted entry point in account A. The optional config-center and its own D1 live with the admin Pages project in account C. Neither new Worker is part of the legacy seven-service deployment. Do not switch Core to an unseeded configuration center.
