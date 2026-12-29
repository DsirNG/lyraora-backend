# Backend Architecture

Private conversation detail and message reads distinguish HTTP 403 (an existing conversation owned by another user) from 404 (missing conversation). Ownership is checked before reading messages, workspace outputs, or refreshing attachment URLs; an owner miss uses a separate existence-only query. Sharing creation enforces the same distinction. Public token reads remain independent of account ownership and do not expose private workspace results.

## Administrator conversation diagnostics

Agent owns the read-only `GET /api/admin/agent-conversations` list and
`GET /api/admin/agent-conversations/:id` support view. The list filters by optional
`userId`, literal title `keyword` (up to 100 characters), and `status`
(`ready`, `running`, `awaiting_approval`, `failed`). `page` (1–10000, default 1)
and `size` (1–50, default 25) bound reads, ordered by descending conversation ID.
Only metadata, bounded error summaries and message counts are returned; list
reads never mark conversations as read or change run state. List queries use
parameter binding and share the diagnostic redaction, audit and no-store policy.
Gateway authenticates ADMIN sessions and replaces projected identity headers;
Agent checks that role again behind service authentication. This explicit support
endpoint can inspect another user's conversation; ordinary conversation APIs keep
their ownership checks. No database migration is required.

The response includes conversation status and plan, counts, captured upper record
IDs, and one cursor-paginated section (`messages`, `invocations`, or `events`).
`afterId`, `untilId`, and `limit` (1–50, default 25) bound reads. Text fields are
limited to 65,536 characters and truncation is marked. Share tokens are never
selected. Recognized structured credentials, bearer/JWT tokens and signed URL
credentials are redacted; arbitrary user-written private content is retained for
diagnosis. Responses use `Cache-Control: no-store`. Reads log administrator ID,
conversation ID and section without logging content.

The Web admin page `/admin/agent-conversations?id=275` accepts an ID or conversation
link and exports all three sections up to captured upper IDs (20 MiB maximum).
The export records redaction and truncation, and failed exports produce no file.
Upper IDs freeze record membership, not mutable invocation results or live run
state; exports from an active run can contain subsequent updates to those rows.
Deploy Agent, Gateway and Web together before using this route in production.

## Web payment handoff to the mini program

Core owns `/api/payment-handoffs`: a five-minute Redis navigation intent bound to
the authenticated user, product, quantity, and optional existing order number.
The WeChat QR mapper targets `pages/scan-payment/index`; QR codes carry only an
opaque ticket, never login tokens or payment signatures. Both reading and attaching
an order require the creator account. Atomic first-order attachment preserves the
original expiry and allows mobile retries to reuse the same pending order.

The Payment Worker remains the owner of catalog validation, purchase eligibility,
orders, payment signatures, reconciliation, delivery, and proportional refunds.
An attached order number is advisory metadata: Web confirms delivery only through
the authenticated Payment API before refreshing account and wallet information.
The mini program uses a fresh `Taro.login` code and the existing virtual payment
flow. Publish its new scan-payment page before enabling the Web QR entry, and
deploy Core and Gateway together. No D1 schema migration is required.

## Workers immediate email

Agent's `send_email` tool persists the exact recipient, subject and body in the
owner-scoped approval. Approval dispatches to Content's service-authenticated
`POST /internal/content-automation/mail/send`; the public Gateway does not expose
this route. Content owns the durable email task and atomically claims that task.
The owner and approval invocation ID bind retries to the same task; changed
payloads with the same key are rejected. Cron recovers unclaimed immediate tasks,
but an attempted immediate delivery is never automatically resent. Stale claims
stop for reconciliation. Platform Integration remains the mail-provider adapter.
Results identify this exact request and distinguish queued, sending, accepted by
the mail service, and unknown outcomes; acceptance is not an inbox delivery receipt.
Deploy Content migration `0016` before the Content and Agent workers.

## Workers image task execution

Agent image generation is owned by an `AgentImageTaskObject` Durable Object alarm,
keyed by conversation and run version. HTTP/SSE clients relay the D1 event log;
disconnecting a subscriber does not cancel the image job. A persisted start marker
prevents alarm retries from issuing a second paid generation after an uncertain
interruption. Such retries record a terminal failure instead. Owned conversation
reads recover image runs with no durable progress for ten minutes. Terminal failure
events and conversation state changes are committed atomically and fenced by run
version. Deployment requires the `IMAGE_TASKS` binding and `image-task-v1` SQLite
Durable Object migration from the Agent Wrangler configuration.

The current backend runtime remains Java/Spring Boot, with business capabilities
grouped by feature and existing MySQL/Redis deployment topology. The proposed
Cloudflare Workers + D1 target is documented separately in
[`migration/cloudflare-workers-d1-plan.md`](./migration/cloudflare-workers-d1-plan.md);
that target has a local seven-Worker runtime, public content reads, Agent
conversation APIs including approval-gated publication, plan and email-reminder
operations, and initial Core flows on D1, but is not a
production replacement. The Worker target has no Redis dependency. Keep
current-state ownership below distinct from the Worker deployment boundaries
until each service is migrated and cut over. The Worker route inventory has
been reviewed against the seven dispatchers, and cross-service contracts have
local regression coverage; account-specific data transfer, provider checks,
and production cutover remain. Content Automation now creates
owner-scoped blog posts with D1 idempotency; article bodies over 256 KiB are
stored in Alibaba OSS and D1 keeps only their object key.

The Worker target follows Controller → Service → Interface → Mapper: HTTP
controllers validate and map transport data, services own use cases, interfaces
define D1 and service-call ports, and mappers implement D1 or remote adapters.
Core's active-token, account/password, profile-update, profile-overview,
administrator user-management, model-provider, feature-model, credential, and
virtual-pay settings and billing slices follow this structure. Core billing
reads and writes now go through `BillingService` and `D1BillingMapper`.
QR login follows the same layers through `QrLoginService`, a Redis state mapper,
and the WeChat QR provider mapper; WeChat code exchange, verification mail, and
Content notification diagnostics also use remote-contract mappers. Login,
registration, password recovery, profile, session, QR, WeChat, and Agent-auth
routes now live in dedicated controllers; WeChat account-binding decisions use
`WechatAccountBindingService`. The Core composition entry delegates persistence
and remote calls to mappers and has no direct D1 queries or fetches. Core's
route inventory and cross-service contracts have local regression coverage.

## Business Modules

The active Workers Payment service also owns Alipay website-payment orders,
signed notifications and full-refund intents in its own D1. It uses the official
Node SDK with a native-fetch transport adapter, and calls Core's idempotent
entitlement contract rather than writing Core data. The feature and admin refund
actions default to disabled. Refund entitlement reversal requires an operator
process because Core has no reversal contract. Merchant onboarding and real
sandbox/notification tests remain external activation gates. See
[`workers/docs/alipay-webpay.md`](../workers/docs/alipay-webpay.md).

- `identity` (migrated): owns users, login, token refresh, JWT validation and request authorization. It also owns the WeChat Mini Program login channel: the jscode2session client, the `sys_user.openid` binding column (`sys_user_wechat_openid_migration.sql`), and the admin-managed login credential (`wechat_credential` single-row table, `wechat_credential_migration.sql`). WeChat AppID/AppSecret no longer come from environment variables: they are written once through the admin console, stored AES-GCM-encrypted under `WECHAT_CREDENTIAL_ENCRYPTION_KEY`, and never returned by any API; without a stored row the channel stays closed with a clear "not configured" business error. The channel uses a "bind-first, create-later" policy: an unknown openid is issued a short-lived bind token and is not auto-registered; the user either binds an email (`wechat-bind`, merging into a pre-existing PC account with that email) or skips binding to get a temporary WeChat account (`wechat-skip`). Binding or rebinding later (`wechat-bind-existing`) migrates a temporary account's business records to the target account and transfers its points balance. Because email binding makes mini-program and PC accounts one user, `identity` is the exclusive owner of this account-merge lifecycle and `AccountMergeMapper` is the single sanctioned cross-table reparenting point: it reparents rows owned by `agent`/`blogagent`/`publishing`/`automation`/`studio`/`components` and to no other mapper does `identity` write.
- `virtualpay` (new): owns personal-entity Mini Program virtual-payment products, orders, XPay signing, delivery notifications, and active order reconciliation. It uses a fresh `wx.login` code per checkout; `identity` exchanges and verifies the resulting openid/session_key, and session_key is never persisted. Delivery changes `sys_user` subscription fields only through `SubscriptionEntitlementService`; client payment callbacks never grant benefits. Apply `virtual_pay_migration.sql` and configure the MP delivery URL before enabling it.
- `agent` (new): owns durable orchestration conversations, messages, replayable SSE events, model decisions, execution journals (`agent_run`, `agent_step`, `agent_tool_invocation`), and the registry of user-scoped tools. `AgentRunLifecycle` owns fenced run claims, cancellation, lease renewal, terminal transitions and stale-run recovery; `AgentEventProjector` owns active-run message fencing and legacy event projection; `AgentTurnCoordinator` owns claimed-turn lease and terminal-failure coordination. The compatibility conversation facade delegates these boundaries. A `done=true` model decision is delivered directly: the module does not run a generic plan/card/failure self-check loop that issues hidden retry calls. The module does not own the business state created by a tool. When enabled, its CSDN/Juejin publication ports use the explicit-id Agent → platform-integration → Core internal bridge; the default remains fail-closed with no external credentials.
- `blogagent` (migrated): generates and revises content, stores evidence and versions. During
  Wave 2, `dinqor-content-automation` owns the task/session JDBC boundary, task creation,
  non-stream execution, local publication, and the BlogAgent run/revise/event-replay SSE boundary;
  Agent consumes the token-protected BlogAgent create/run/query/publish boundary over HTTP,
  including the stage-event SSE stream;
  core-host exposes only the stateless model-stage compatibility API while admin-managed model
  credentials remain there. Core's old stream handlers remain as a drain-only compatibility bridge
  until their traffic reaches zero. Content-automation also maintains its own per-instance
  security deny cache and connection registry; when explicitly enabled, it bootstraps from core-host
  security snapshot/change APIs and closes local SSE connections on account disable. Revision and
  long-running streams are therefore no longer hosted by core, even though the compatibility routes
  remain temporarily available.
- `publishing` (migrated): owns blog posts, categories, tags, view records, publication commands, generic publication contracts, durable publication records, and blog media uploads. The media library implements `content.api.MediaAssetPort`; its MyBatis entity `BlogMediaAsset` stays inside `publishing.domain` and is mapped to `content.api.MediaAssetRef` at the port boundary, so `agent`/`blogagent`/`studio` no longer import it. `BlogService` remains the Core compatibility implementation of `content.api.ContentPostPort`, while `ContentAgentPostService` is now the Content-Automation implementation used by both the public create route and the protected Agent article boundary; it owns the JDBC write, cover-image persistence, and Redis-backed publish idempotency. `PublicationService` implements `content.api.PublicationPort` during the compatibility drain and the Content-owned external ledger records Agent/Content vendor results. `BlogService` keeps its old public signatures as thin shells that read `UserContext` and delegate to private overloads that take the caller id explicitly, which leaves all 17 same-domain call sites in `BlogController` untouched. `publishing.api.BlogPostVO` / `BlogPostDTO` stay here: they are the frontend HTTP contract, a different audience from the service-to-service one, and `BlogPostVO` is simultaneously the MyBatis projection target of `BlogPostMapper`.
- `automation` (migrated): owns email reminders, recurring content plans (`blog_content_plan`), durable plan runs (`blog_plan_run`), the plan poller with atomic claiming and stale-claim recovery, and user notifications (`blog_notification`). The Wave 2 drain has moved the notification SSE and BlogAgent task boundary to `dinqor-content-automation`; its content-owned manual and scheduled run paths are feature-gated while the legacy core scheduler/executor drains. The content path owns run/notification persistence, generation, fail-closed compliance, local publication, and knowledge-material reads through the explicit recitation internal contract. External publication is now an independent, feature-gated bridge through `platform-integration`: CSDN and Juejin attempts are recorded per platform and never share a distributed transaction with local publication. The notification table is the durable fallback for offline users.
- `integration` (migrated): owns MCP protocol adapters, OSS/file/mail delivery adapters, and vendor-specific integrations such as the complete CSDN MCP flow and the Juejin MCP flow. `dinqor-platform-integration` hosts the public compatibility proxy plus the token-protected internal publication bridge, including idempotency reads. The actively maintained Workers reconstruction owns CSDN/Juejin user account linking through `workers/browser-extension`: it creates a one-use task, accepts credentials from the user browser, encrypts them, and supports owner-scoped cancellation and disconnect. The Java browser authorization flow is historical and no longer maintained. The Platform CSDN and Juejin vertical slices now also own their vendor write adapters: Content/Agent send an ownership-checked article projection, Platform performs credential/signature/catalog resolution and the vendor write, and Content persists the result. The switches remain off until the Selenium endpoint, credential Secrets, database grant, and Gateway route are staged; Core retains the legacy vendor paths as a rollback drain until cutover.
- `studio` (migrated): owns FlowCraft projects, canvases and snapshots, plus the image-to-3D task pipeline and model client.
- `components` (migrated): owns the UI component library catalog, detail pages, and community-shared submissions.
- `bloghtml` (new): owns short-lived blog HTML preview sessions. Session creation (`POST /api/blog-html/previews`) is public with per-IP Redis fixed-window rate limiting; code is stored in Redis with a TTL and served as a standalone sandbox page (`GET /blog-html/{id}/raw`) outside `/api` so iframes load it without auth, CORS or cookies. The page runs on an independent origin (per-session subdomain in production, a different port locally) and carries a strict CSP with `frame-ancestors` restricting embedders; this is the preview isolation pattern used by ChatGPT for its artifact pages.
- `billing` (new): owns the points account (`sys_user_points`), the append-only points ledger (`points_ledger`) with a unique `(biz_type, biz_key)` idempotency key, priced model-usage charges, flat-price charges, balance pre-checks, and the `/api/points` endpoints. It must not own generation tasks, conversations, articles, reminders, or publications; every other domain charges through the `payment.api.BillingPort` contract and never through its mappers. `BillingService` implements that port and additionally exposes the frontend views (`pageLedger` / `overview` / `priceList` / `listModelPrices` / `upsertModelPrice` / `deleteModelPrice`), which only its own two controllers call and which are deliberately not on the port.
- `profile` (new): owns the read-only `/api/profile/overview` composition used by the mini-program profile screen. It owns no persistence and reads account identity, point balance, and managed-blog count only through `identity`, the `payment.api.BillingPort` contract, and `publishing`.
- `recitation` (new): owns user-scoped Chinese recitation materials, durable audio transcription attempts, and deterministic source/transcript alignment reports. Audio is stored through `integration.oss`; the background worker calls only the admin `ModelGateway` contract for the `recitation_asr` feature and keeps external model calls outside transactions. Submission and polling use conditional state transitions plus run tokens so multiple backend instances cannot overwrite one another.
- `admin` (new): owns the backend admin console. It manages model providers (`model_provider`, AES-GCM encrypted API keys via `MODEL_PROVIDER_ENCRYPTION_KEY`), per-feature model routing (`feature_model_config` with primary + fallback endpoints), and exposes the read-side API for user bans; it never writes users or login sessions itself. `ModelGateway` is the shared contract that model clients consult for endpoint candidates; when the gateway is disabled (default), clients fall back to environment variables so existing behavior is preserved, but once the gateway is enabled every feature is driven solely by `feature_model_config` — an unconfigured feature fails with a clear "not configured" business error (HTTP 400) instead of falling back. User ban/enable mutations go through the `identity` application service (`UserAdminService`), which owns session revocation; the WeChat login credential is likewise managed through the `identity` application service (`WechatCredentialService`, via `/api/admin/wechat-credential`); `admin` owns neither identity tables nor Redis login keys.
- `knowledgebase` (new): owns the knowledge-base file center — the folder tree (`knowledge_folder`, materialized `path`), the user-private tag vocabulary and its file links (`knowledge_tag`, `knowledge_file_tag` with a `MANUAL`/`AUTO` source column), files and their extracted text (`knowledge_file`, `knowledge_file_content`), detected chapters (`knowledge_chapter`), generated knowledge-structure graphs (`knowledge_structure_node`), and resumable chunked uploads (`knowledge_upload_session`, `knowledge_upload_chunk`). Routes live under `/api/knowledge-base/**` and `AuthInterceptor` requires login for the whole prefix; there is no public route. The root folder holds folders only — uploading into it is rejected. Object storage goes through `integration.oss`; user notifications go through the `automation` application service (`BlogNotificationService.notifyResource`) and never through its mappers; `recitation`'s quiz/knowledge-mirror tables are a different capability and are not touched. Apply `knowledge_base_schema.sql` (fresh) or `20260901_knowledge_base_file_center_migration.sql` (existing databases; marker key `20260901_knowledge_base_file_center`), which also adds the generic `resource_type`/`resource_id` pair to the shared `blog_notification` table. Chunk staging writes to a local directory, so the expired-session reaper is disabled by default (`knowledge-base.reaper-enabled`). The HTTP contract is documented in `docs/KNOWLEDGE_BASE_API.md`.

## Module Documentation

Each business module has a root `package-info.java` that defines ownership and
allowed dependencies. Its `api`, `application`, `domain`, `infrastructure`, and
optional `security` package descriptions explain the internal roles. Public
business types require responsibility-oriented JavaDoc; state transitions,
authorization, idempotency, retries and external side effects require method or
block comments when they are not obvious from the signature.

## Dependency Direction

API adapters call application services. Application services coordinate domain
state through infrastructure adapters. Scheduling and publishing may invoke the
blog-agent application API, but the blog agent must not own schedules or
platform credentials.

Cross-domain calls follow two standing decisions, both recorded in
[`docs/migration/adr-contract-boundaries.md`](migration/adr-contract-boundaries.md):
contract modules must stay serialization-framework agnostic (Jackson belongs to
inbound/outbound adapters), and cross-domain communication must use
consumer-owned contracts — a domain entity must never cross a bounded-context
boundary. In practice that means a cross-domain caller depends on a
`contracts/*-api` port and a `*Ref`/DTO value type, while the owning module
keeps its entity and maps explicitly at the boundary (for example
`publishing.domain.BlogMediaAsset` → `content.api.MediaAssetRef` behind
`content.api.MediaAssetPort`, and `billing.application.BillingService` →
`payment.api.BillingPort` with `payment.api.TokenUsage` as its usage DTO).
There is deliberately no `common-model` / `shared-dto` module.

ADR-1 has a real cost and it is paid at the boundary: a contract may not import
`libs/xander-model`, because that library declares `jackson-databind` for
`ModelUsage.fromJson(JsonNode)`. So the seven domains that charge for something
convert the gateway's `ModelUsage` into `payment.api.TokenUsage` themselves —
`new TokenUsage(u.inputTokens(), u.cachedTokens(), u.outputTokens())`. The
alternative was to widen `CONTRACT_ALLOWED_IMPORT_PREFIXES`, which would have
made a contract depend on a framework-bearing library and put §19's
super-`common.jar` back on the menu. See
[`docs/migration/adr-contract-boundaries.md`](migration/adr-contract-boundaries.md)
§4 for the measured outcome.

`agent` invokes business capabilities only through `AgentTool` adapters. Every
turn exposes the full registered tool set: skills change how the model works,
never what it can call. A turn renders one thin catalog of skill names and
when-to-read lines into the tool surface, and the model calls `load_skill` to
pull back the one body it decides to follow. The offered catalog and the turn's
tool names are stored on `agent_run`; the step snapshot also records which
loaded bodies that step is actually following. Tools run through
`AgentToolExecutionPipeline`, which re-asserts the turn's tool set and checks
basic required arguments before a durable invocation exists; approval, not tool
visibility, is the boundary that holds external effects. The pipeline
records an invocation UUID before execution. `email_reminder` and
`schedule_plan` pass that UUID into owning-service, database-unique create
keys; `AgentToolInvocationReconciler` later performs read-only lookups for
their interrupted calls and settles proven effects. A stale `RUNNING`
invocation is otherwise marked `UNKNOWN`, never replayed automatically.
`publish_post` reconciles local publication and CSDN/Juejin synchronization
only from durable records in the owning modules; it never probes a vendor or
re-publishes to infer an outcome. The Content-owned Agent publication boundary
records CSDN/Juejin results in `blog_publish_record` before returning; a remote
success that was never persisted by a legacy compatibility bridge remains
`UNKNOWN`. `blog_generate` persists its
invocation UUID as a per-user task-create key and may recover only a durable
`ready` task; created, running, failed, or missing tasks remain `UNKNOWN` and
are never restarted automatically. Recognized remote uncertainty (timeouts,
connection-access failures, and HTTP 5xx responses) is likewise persisted as
`UNKNOWN` for read-only reconciliation; validation and other determinate
business failures remain `FAILED`. Approval and idempotency for other mutating
tools remain pending. `agent_approval` owns user decisions for
high-impact invocations: publishing, scheduled mail/content plans, and
destructive plan/reminder actions pause the conversation as
`awaiting_approval`. Approval atomically reopens the same fenced run, executes
the same invocation UUID on the agent worker, records its result, and resumes
the next model step; rejection cancels the invocation and closes the run.
`delegate_subtask` is deliberately read-only because child loops do not yet own
an independent invocation journal or approval lifecycle, so all mutations stay
in the parent execution pipeline. Built-in skills are
compiled Spring beans; a user-authored skill is a text body in `agent_skill`
that the model may load and follow, and it can neither relax approval nor change
tool rules. Uploaded executable skills are not supported. The
`blog_generate` adapter calls the `blogagent` application service and returns a
durable blog task ID; ownership of the generated task, sources, versions, and
publication hand-off remains in `blogagent`. Additional adapters delegate to
the owning modules without duplicating their state: `image_generate` renders an
illustration through the blog-agent image client and persists it via the
`content-api` `MediaAssetPort` implemented by `publishing`; `publish_post` hands a task or post to the
`publishing`/`integration` sync services and charges the platform flat rate;
`query_posts` and `query_unsynced_posts` read the user's own posts through the
`content-api` `ContentPostPort` implemented by `publishing`; `schedule_plan` and
`email_reminder` create durable records in `automation`. Agent tools never
own schedules, platform credentials, or publication records, and they must not
rely on a request thread context: every tool receives an explicit user id, which
is why the `content-api` ports take the caller id as a parameter — a
`ThreadLocal` cannot cross a process. Tools that still reach a service which
reads the thread (`automation`, and `blogagent`'s publish path) establish the
`UserContext` explicitly. The orchestration UI may link to a tool result for review, but the blog
generation workflow is not a second agent or a source of orchestration
conversation state.

The personal knowledge mirror is part of the same orchestration surface rather
than a second chatbot. `create_knowledge` and `query_knowledge` delegate to the
`recitation` application service with the explicit conversation user id. The
agent may create user-confirmed knowledge and read mastery/review projections,
while `recitation` remains the owner of source content, tests, scores, review
history, and scheduling. Both the web and mini-program clients consume these
tools through the existing conversation event contract.

Agent turns also accept up to five user attachments. The agent application
uploads supported images and documents through `integration.oss`, stores an
immutable attachment snapshot on the owning `agent_message`, and sends recent
attachments to the configured Responses-compatible model as native
`input_image` or `input_file` items. The model provider remains stateless
(`store=false`); attachment history stays in the local agent conversation.

`automation` consumes `publishing` only through application services
(`PublicationService` for publishing, `BlogService` for reading back titles of
published posts) and never through publishing mappers. `automation` owns
schedules, runs, and notifications; `publishing` owns articles.

The migration is incremental. Existing public HTTP routes, tables and runtime
configuration must remain compatible during package moves.

`integration.mcp.security` owns OAuth 2.1 discovery, PKCE authorization,
bearer-token validation, consent, and MCP request identity. It is distinct from
both browser JWT sessions and platform credentials (CSDN, Juejin). The `blog`,
`csdn`, `dual`, and `juejin` MCP modules own only their transport contracts and
application flows. The juejin module also keeps a globally-shared category/tag
catalog (`juejin_category` / `juejin_tag`) synced from `tag_api` by
`JuejinCatalogService`; the publisher resolves local category/tag names to
Juejin-side IDs against it and falls back to defaults when unmatched.

`billing` is charge-on-success only: model clients return business payloads
together with token usage (`ModelCallResult`), and the owning application
service records the charge at its success sentinel (durable ready/failed
transition, successful publish, or completed send) with a unique biz key.
There is no refund flow because a charge is never recorded before success.
Balance pre-checks (`ensureAvailable`) sit at the start of a new consumption
request and fail fast with HTTP 402 until the user obtains points. All billing
I/O is app-service-scoped; `identity` grants the registration bonus through
`BillingService.grantRegister` and must not touch ledger tables.

`admin` routes live under `/api/admin/**`. `AuthInterceptor` enforces login plus
a JWT `role=ADMIN` claim for the whole prefix (403 for non-admin roles),
making it the single authorization point; unparseable tokens are treated as
logged out (401), never 403. `identity` owns JWT parsing and session
revocation; `admin` reads users only through `UserAdminService` (which bans by
flipping `sys_user.status`, forbids self-bans and ADMIN targets, and revokes
every Redis session of the banned user).

`ModelGateway.candidates(featureKey)` returns an ordered list of
`ModelEndpoint` (base URL, API key, model name, API style). Feature keys are stable
constants (`agent`, `blog_agent`, `blog_agent_image`, `img2three_vision`, `recitation_asr`). API
style is configured per
slot in `feature_model_config` (`primary_api_style` / `fallback_api_style`):
`IMAGES_GENERATIONS` (/images/generations, legacy),
`CHAT_COMPLETIONS` (/chat/completions with messages+modalities, official OpenAI),
`CHAT_PROMPT` (/chat/completions with top-level prompt, aggregator gateways like okinto),
`RESPONSES` (text features), `DASHSCOPE_ASR` (DashScope asynchronous recorded-audio transcription). `ModelGatewayService`
resolves blanks to per-feature defaults (`blog_agent_image`→`CHAT_COMPLETIONS`,
text features→`RESPONSES`, `recitation_asr`→`DASHSCOPE_ASR`).
Clients dispatch on the style; today
`BlogAgentImageClient` consumes `IMAGES_GENERATIONS`, `CHAT_COMPLETIONS` and
`CHAT_PROMPT` (responses accepted from both `choices[0].message.content` and
`data[0]`), text clients still use `/responses`. The
`20260816_feature_model_config_api_style_migration.sql` marker key is
`20260816_feature_model_config_api_style`. The
gateway is disabled by default and requires
`MODEL_PROVIDER_ENCRYPTION_KEY` (Base64 32 bytes) when enabled; the
`admin_model_gateway_migration.sql` marker key is `20260815_admin_model_gateway`
and must be applied before production enablement. When enabled, an unconfigured
feature throws `FeatureModelNotConfiguredException` (HTTP 400, no environment
fallback): configure all five features in the admin console before users rely
on them. Admin API key values are
never returned to clients; views expose only `apiKeyConfigured`.

## Migration Order

The migration is complete. Business code is grouped by capability and the
global `controller`, `service`, `entity`, `mapper`, and `dto` packages are
empty except for shared infrastructure:

1. `identity` and `blogagent` establish the feature-first package pattern.
2. Blog posts, categories, tags, view records, and media moved into `publishing`; the publication port and local adapter are in place.
3. MCP, CSDN, model, OSS, file, and mail adapters moved into `integration`.
4. Recurring content plans, durable runs, and the daily trigger pipeline live under `automation`; the poller claims due plans atomically and recovers stale claims so multiple instances cannot double-execute. During Wave 2, the content-automation drain has the same durable scheduler semantics behind a disabled-by-default flag. Content-owned local publication is followed by separate CSDN/Juejin calls through platform-integration; each result is persisted independently, and Core remains the vendor implementation drain until the integration route/credential cutover is complete.
5. FlowCraft and Img2Three live under `studio`; the UI component library lives under `components`.
6. Shared cross-module code is split by technology, not collected in one `common`
   jar: `Result` and the model call/usage types in `libs/xander-model`, the
   pagination response `PageData` and the MyBatis-Plus interceptor in
   `libs/xander-mybatis-support`, the trusted identity model (`UserContext`) and
   token verifier (`JwtUtil`) in `libs/xander-auth-core`, and framework-neutral
   correlation headers and identifier validation in `libs/xander-observability-core`.
   The operational health endpoints still stay on the application module
   (`apps/core-host`). The split is deliberate, not cosmetic: a WebFlux gateway can
   depend on `xander-model`, `xander-auth-core` and `xander-observability-core` but
   must never pull in MVC or MyBatis, so they cannot share one jar.
    The auth lib also keeps `HandlerInterceptor` out on purpose — `AuthInterceptor`
    stays in `xander-webmvc-support`, where the Servlet-side wiring lives.
    Wave 1 also has separate runtime boundaries: `apps/gateway` is WebFlux-only, while
    `apps/migration-runner` is the only executable with Flyway enabled and loads the immutable
    `migrations/versioned` resources. `apps/core-host` exposes health/Prometheus metrics but
    explicitly disables Flyway. The production Gateway fallback is `lb://dinqor-core-host`,
    with a local direct URI available through configuration.
 7. Types that cross a future *service* boundary live in `contracts/`, not in
   either domain. `contracts/content-api` holds the publish SPI (`BlogPublisher`)
   and its data (`PublishCommand`, `PublishResult`, `PublishingLimits`), because
   the CSDN and Juejin adapters implement that port from the `integration` domain
   while `PublicationService` consumes it from `publishing`. Leaving the port in
   `publishing.domain` would make `integration` implement an interface owned by
   another service once the split happens. The same module also holds the
   media-library port (`MediaAssetPort` / `MediaAssetRef` / `StoredImage`) and the
   post-read/write ports (`ContentPostPort` / `PublicationPort`) with their data
   (`ContentPost` / `ContentPostPage` / `ContentPostInput` / `ContentPostQuery` /
   `ContentPostStatus`). `ContentPost` and `ContentPostPage` are *mirrors* of
   `publishing.api.BlogPostVO` and `common.PageData` — same names, types and
   order — so that swapping the type leaves the wire JSON byte-identical and the
   extraction is provably a pure refactor; the mirror is pinned by
   `ContentPostShapeTest` in `apps/core-host`, which the contract module itself
   cannot host because it cannot see `BlogPostVO`. Contract modules are
   **dependency free** (JDK imports only, no compile/runtime dependency): every service depends
   on them, including the WebFlux gateway, so a contract that grows a framework
   dependency has become the super-`common` jar in a different folder. The
   frontend-facing DTOs (`publishing.api.BlogPostDTO` / `BlogPostVO`) deliberately
   stay with the domain until its api layer is split, because `BlogPostVO` is also
   the MyBatis projection target of `BlogPostMapper`.
8. `contracts/integration-api` holds the object-storage port (`OssPort`) and its
   result (`UploadResponse`), because four domains in four different deployment
   units (`agent`, `knowledgebase`, `publishing`, `recitation`) all injected the
   concrete `integration.oss.OssService`. Unlike item 7 this was not a *move*: none
   of the seven cross-domain types in `integration` is an interface, so the port had
   to be **introduced**. `OssPort` takes `byte[]` rather than Spring's
   `MultipartFile` — a contract is depended on by every service including the
   WebFlux gateway, and a `MultipartFile` cannot be sent over a network call
   anyway. `OssService.upload(MultipartFile, String)` survives as an in-domain
   convenience for `FileController`. This module has grown since, always by the same
   rule: an `integration` type that a *different* deployment unit injects gets a
   port. `OssPort` came first; then `CsdnBlogSyncPort` / `JuejinBlogSyncPort` with
   `BlogSyncResult` for the off-site sync services; and now `MailPort`, which also
   let `MailService` shed its reminder-rendering half — the
   `automation.domain.EmailReminderMailTemplates` import and the
   `email-reminder.display-zone` key it was reading out of another domain's
   configuration. That removal is what deleted the last `integration → automation`
   statement. Then `CsdnCredentialPort` / `JuejinCredentialPort` for the credential
   query surface — each declares exactly **one** method (`isAuthorized`), because
   that is the whole cross-domain surface: the two implementations have six public
   methods each, and the other five have no cross-domain caller at all, so putting
   them on the port would force the consumer's adapter to implement four members it
   never calls. ⚠️ These two ports have **identical method names and signatures**, so
   a receiver swap compiles — unlike `CsdnBlogSyncPort` / `JuejinBlogSyncPort`, whose
   differing parameter lists catch that at compile time, this one is caught only by
   an asymmetric-stub behavioural test. That deleted the last `automation →
   integration` statement, so **nothing in `integration` is crossed by another
   deployment unit any more**. The last cross-unit implementation edge in the
   whole repo — `admin → automation`, where `AdminNotificationController` injected
   the concrete `BlogPlanSseService` only to call `broadcast` — is now gone too,
   deleted by `NotificationBroadcastPort` in `automation.spi`. The class itself
   cannot be moved (`subscribe` returns `SseEmitter`, `push` takes blog-plan ids),
   but the *edge* carried nothing but three `String`s and returned an `int`, so the
   port takes exactly those three: a **narrow port**, not a relocated class. It also
   drops the implementation's `planId` / `runId` parameters, because the sole caller
   always passed `null` and a parameter the caller must fake on every call does not
   belong on a contract. **Cross-deployment-unit implementation edges are now
   zero** — the 17 implementation statements / 7 edges that remain are all inside a
   single deployment unit. ⚠️ Zero is an **unguarded** invariant today: a new
   one-way cross-unit edge reddens no gate, because `deployment-unit-coupling` only
   judges shape (a one-way edge joins no component and creates no mutual pair) and
   `cross-domain-import-baseline`'s baseline is the scanner's own output. Each cut is
   recorded in `docs/migration/lib-extraction.md`.

9. `contracts/core-api` holds the runtime model-routing SPI (`ModelGateway`), its
   `ModelEndpoint` record, and `FeatureModelNotConfiguredException`. Like item 7
   this is a *move*, not an introduced port: the type was already an interface.
   The implementation (`ModelGatewayService`, which reads `model_provider` and
   `model_feature_config`) stays in the `admin` domain of `dinqor-core-host`, while
   the consumers sit in three future deployment units — `dinqor-agent`,
   `dinqor-content-automation` and `dinqor-core-host` — so an interface owned by the
   provider but depended on across a service boundary points the wrong way. The
   exception travels with the interface rather than the implementation: it is
   documented SPI behaviour ("the gateway is on and this feature has no usable
   endpoint"), `BlogAgentImageClient` catches it and `GlobalExceptionHandler` maps
   it to HTTP 400. With this extraction `admin` has **zero** inbound implementation
   imports; the only remaining edge is `virtualpay → admin` on the `admin.api` layer,
   which is contract surface rather than backlog. The `FEATURE_*` and `API_STYLE_*`
   constants are persisted as `model_feature_config` column values, so
   `ModelGatewayTest` pins each literal — a rename would not break the build, it
   would silently orphan existing rows.

10. `contracts/payment-api` holds `BillingBiz`, the charging catalogue whose values
    are persisted as `points_ledger.biz_type`. Another *move*, not a port: it is a
    final constants class with a private constructor and no imports at all. The
    criterion is the one used throughout — the type crosses a deployment unit,
    because **every charging call site has to name what it is charging for**, and
    those call sites live in six domains across three future deployment units
    (`dinqor-agent`, `dinqor-platform-integration`, `dinqor-content-automation`,
    `dinqor-core-host`). It is not an internal enum of `billing`: after the split the
    other services would each need a copy (which would drift) or a dependency on
    another service's internals (which reverses the boundary). The catalogue is
    named for the *capability* (`payment`) rather than the current module
    (`billing`), which is why its package is `com.xander.lab.payment.api` — the §18
    module list is deliberately not a mirror of today's directory names. Renaming a
    catalogue value does not break the build, it silently orphans existing ledger
    rows, so `BillingBizTest` reflects over every `public static final String` field
    and compares the whole map rather than asserting field by field — a per-field
    test would miss "a new charging item was added and nobody added an assertion",
    which is the likeliest change of all.

    The same module now also holds `BillingPort` and `TokenUsage`, the second cut.
    `BillingService` — the other cross-domain type in this domain, a concrete
    `@Service` over three MyBatis mappers, imported by seven domains across four
    future deployment units — needs a port rather than a move. Its
    `chargeTokens(...)` takes `com.xander.lab.common.ModelUsage`, which carries
    Jackson, so ADR-1 forced the contract to own an equivalent DTO rather than
    widening the import allow-list. The port covers exactly the seven methods the
    other domains call; `pageLedger` / `overview` / `priceList` / `listModelPrices` /
    `upsertModelPrice` / `deleteModelPrice` stay on the implementation because only
    `billing`'s own controllers call them. Because `TokenUsage`'s accessors are named
    identically to `ModelUsage`'s, the implementation body did not change at all —
    only the parameter type. `BillingPortTest` pins the *full signatures*, not just
    the method names: `chargeTokens`' first four parameters are
    `(Long, String, String, String)`, and reordering the three adjacent `String`s
    would silently write the idempotency key into the `biz_type` column.

11. `contracts/core-api` also holds `UserLookupPort`, a one-method port that answers
    "what is this user's display name". Before it existed, two domains injected
    `identity.infrastructure.UserMapper` — a MyBatis mapper — and
    `identity.domain.User`, the `sys_user` entity, purely to render an author name:
    `BlogService.resolveAuthor` and `ComponentService.shareComponent`. That is what
    identity's own package-info forbids ("feature modules ... must not parse tokens
    or query the user table directly"), and for `publishing` it crossed a deployment
    unit as well — `dinqor-content-automation` reaching straight into
    `dinqor-core-host`'s tables. The port returns `null` when it cannot answer rather
    than a fallback string, because the two callers have *different* fallbacks
    (`"User {id}"` versus `"匿名用户{id}"`) and a fallback is display policy, not
    identity data. Two things about this port are worth remembering. First, it
    replaced a *behavioural* difference nobody had noticed: the old `BlogService`
    treated a blank nickname as absent, while the old `ComponentService` used
    `nickname != null` and would display an **empty author name** — and neither path
    had a single test, so nothing would have caught a change either way. Second, a
    port's *width* is an invariant nothing else guards: adding a `default` method
    compiles, moves no metric, and trips no gate, yet each method is another way
    around the boundary. `UserLookupPortTest` therefore reflects over the declared
    methods and asserts there is exactly one — verified by injection, where a second
   `default` method left the build green and every other test passing.

    The same contract module now owns `SecurityEventPubSubApi`: the stable JSON message
    shape and the persisted `AccountDisabled` / `AccountEnabled` / `RefreshTokenReuse`
    event vocabulary used by the Core Redis fast path and Gateway deny-cache subscriber.
    Keeping this vocabulary in `core-api` is deliberate: the publisher lives in
    `dinqor-core-host`, while the subscriber lives in the WebFlux Gateway. Neither side
    may copy the event literals or depend on the other's domain classes; a contract test
    pins the field order and values because a mismatch would be a silent runtime failure.

12. `contracts/integration-api` also holds `MailPort` — three methods, and the most
    useful thing about it is what it does *not* carry. It replaces
    `integration.mail.MailService`, a concrete `@Service` that three callers in two
    other deployment units injected (`identity.AuthService` sends login verification
    codes; `automation.EmailReminderScheduler` sends due reminders). The direction is
    what made this cut interesting: `MailService` had
    `sendReminderMail(to, subject, userMessage, scheduledAt, contentType, templateId)`,
    and the last four parameters existed only to **render** — normalise PLAIN/HTML,
    format the send time in the display zone, choose a branded layout, build a
    plain-text fallback. Rendering needs `automation.domain.EmailReminderMailTemplates`
    (another domain's business type) and the `email-reminder.display-zone` key, whose
    `owner` in `docs/config-ownership.yaml` is `content-automation`. The provider
    therefore depended on the consumer *and* read the consumer's configuration: that
    was the entire `integration → automation` edge, and the last leg of the last cycle
    in the deployment-unit graph.

    The split criterion is "what does this reminder look like" versus "put it in the
    mail". The first is an `automation` concept (`EmailReminderTask`,
    `EmailReminderService` and `EmailReminderScheduler` all live there), so rendering
    moved back as `automation.domain.EmailReminderMailRenderer` — a pure function that
    takes the display zone id as a `String` and resolves it *inside* the HTML branch,
    so a bad `display-zone` cannot kill plain-text reminders. `MailPort.sendHtmlMail`
    then takes two **finished** bodies, and `MailPort` has no time parameter at all.

    Two smaller things came out of the same cut. `MailService` had **no test class** —
    it implemented no contract, so its body was only ever exercised as a mock inside
    its callers' tests; `MailServiceTest` now asserts that both finished bodies reach
    the MIME tree verbatim. And the port deliberately takes no `userId`, which
    `MailPortTest` pins as a *negative* assertion: the verification code is sent before
    login, and delivery does not need to know who the recipient is, so "add the caller
    id for consistency" is exactly the change that would write a false signal into the
    contract.

    Effect: cross-unit implementation statements 8 → 5, cross-unit edges 4 → 2, and
    every Wave 2 unit became a singleton component — the remaining graph is the chain
    `core-host → content-automation → platform-integration`, which admits a
    topological extraction order where the cycle admitted none.

## Agent HTTP, SSE, and WebSocket Contract

Authenticated orchestration routes live under `/api/agent/conversations`.
Creating a conversation and reading its snapshot use the shared `Result`
envelope. A turn is delivered by `POST /{id}/messages/stream`; clients that cannot read SSE (WeChat mini-program) use the non-stream trigger `POST /{id}/messages` (claims the turn, runs it in background, and returns the run version immediately). Live streaming for those clients uses the WebSocket endpoint `/ws/agent?conversationId=&runVersion=` (token via `Authorization` header or `token` query), which replays the same durable event stream frame-by-frame and closes after the terminal event. Non-terminal WebSocket disconnects are reconnected with backoff; the client deduplicates replayed frames by durable event ID and reads one final conversation snapshot after `complete` or `error`, without periodic snapshot polling. Browser SSE recovery uses
`GET /{id}/events` with `Last-Event-ID` or `afterEventId`. The durable event ID
is the resume cursor and clients must ignore an event ID they have already
applied.

SSE text events (`thought`, `answer`, and incremental answer events) carry
literal text, even when the text happens to be valid JSON. Tool and lifecycle
events (`tool_start`, `tool_progress`, `tool_end`, `tool_error`, `complete`)
carry JSON objects. Every response disables proxy transformation/buffering and
keeps the connection alive with comments; disconnecting a subscriber never
cancels committed agent or blog work.

The blog generation pipeline remains independently durable under
`/api/blog-agent/tasks`, but is exposed to orchestration as the
`blog_generate` tool. Its `stage` and `delta` events are tool progress/output,
not orchestration ownership. A generated `taskId` is the stable hand-off for
review and publication.

Each claimed conversation turn carries a monotonically increasing
`run_version`. Messages, events, terminal transitions, cancellation checks,
stale recovery, and replay all fence on that immutable generation so a delayed
worker cannot write into a newer turn. The worker renews its database lease on
a background interval even while an external model or tool is silent; client
SSE heartbeats are connection liveness only and never own the durable job.

## Agent Database Migration Order

Agent SQL is applied manually after the tables it references. For a fresh
database use this order:

1. `blog_schema.sql` (creates `sys_user` and publishing tables).
2. `blog_media_schema.sql`, then `blog_agent_schema.sql` (the baseline files
   already contain the current media and blog-generation columns/events).
3. `agent_conversation_migration.sql` (orchestration conversations, messages,
   replayable events, and the current `cancel_requested` baseline column).
4. `agent_cancel_request_migration.sql`. This remains in the deployment order
   for upgrades, but checks `information_schema` and is therefore a no-op on a
   fresh baseline instead of adding `cancel_requested` twice.
5. `agent_run_version_migration.sql`. This fences delayed workers and scopes
   resumable events to one execution generation; its guarded column/index
   checks are no-ops after the current fresh baseline.
6. `20260824_agent_message_attachment_migration.sql`. This adds the nullable
   attachment snapshot used by web and mini-program multimodal turns.
7. `20260903_agent_harness_journal_migration.sql`, then
   `20260903_agent_harness_invocation_unknown_migration.sql`. These create the
   Harness run/step/invocation journal and document `UNKNOWN` as the required
   reconciliation state for a side effect interrupted by a worker crash.
8. `20260903_blog_content_plan_invocation_idempotency_migration.sql`. This
   adds the per-user create key used by the `schedule_plan` tool; the matching
   fresh-install column and unique index live in `blog_content_plan_schema.sql`.
9. `20260903_agent_harness_approval_migration.sql`. This adds durable approval
   records plus the waiting-approval run, invocation, conversation, and event
   vocabularies required to resume the original invocation safely.
10. `20260903_blog_agent_task_invocation_idempotency_migration.sql`. This adds
    the per-user creation key used to prove a completed `blog_generate`
    invocation without restarting model work.

The older `blog_agent_*_migration.sql` files are upgrade-only deltas for a
database that predates the current `blog_agent_schema.sql`; do not apply those
column-add migrations after the current fresh baseline. Migration markers are
audit records, while the guarded column check is the source of truth for the
cancel-request and execution-generation upgrades.

The list above is the fresh-install path: the baseline files already contain
every current column, so the remaining migrations are no-ops on a new database.
An **upgrade** of an existing database must additionally replay the card and
dictionary migrations — `20260825_agent_autonomy`, `20260827_agent_conversation_pin_unread`,
`20260831_agent_quiz_card`, `20260901_agent_plan_message`, `20260902_agent_artifact_card`,
`20260903_agent_context_compaction`, `20260909_agent_memory_media_asset`, and the
`20260914_*` pair — **in date order**. Two reasons that order is not optional:

- `20260901_agent_plan_message` is the only migration that adds
  `agent_message.run_version` and `idx_agent_message_conversation_run_kind`. The
  plan card upserts by `(conversation_id, run_version, kind)` and
  `AgentMessageMapper.insertForActiveRun` lists `run_version` in its column list,
  so a database that skips this migration fails the first time the agent updates
  its plan.
- The `kind` / `event_type` column comments are rewritten by several migrations,
  each restating the whole vocabulary. **The last writer wins**, so applying them
  out of order silently drops values from the operator-facing dictionary — which
  is exactly how `plan` went missing once.

## Blog HTML Preview Deployment

Production serves preview pages on a dedicated wildcard domain so every session
is an independent origin. Example nginx server block (DNS must map
`*.blogHTML.dinqor.cn` to the host):

```nginx
server {
    listen 443 ssl;
    server_name ~^(?<sid>[0-9a-f]{16})\.blogHTML\.dinqor\.cn$;
    # existing TLS config ...

    location /raw {
        proxy_pass http://127.0.0.1:30003/blog-html/$sid/raw;
        proxy_set_header Host $host;
    }
}
```

The checked-in deployment template is [`infrastructure/nginx/bloghtml-preview.conf`](../infrastructure/nginx/bloghtml-preview.conf).
Preview page traffic goes directly to `dinqor-bloghtml-preview`; only
`POST /api/blog-html/previews` remains an API route handled by the Gateway.

The blog site must allow embedding the preview origin, e.g. CSP
`frame-src 'self' https://*.blogHTML.dinqor.cn`; the sandbox page
itself restricts embedders via its own `frame-ancestors` header
(`BLOG_HTML_FRAME_ANCESTORS`).

CSDN connection verification is owned by Workers platform-integration: authenticated POST /api/publishing/csdn/connection/test resolves the Gateway user, decrypts only that user's saved credential, and signs a bounded GET to CSDN /blog-console-api/v1/user/info without a target username. It returns only username, nickname, avatar URL and verification time. Platform expiry returns HTTP 409 so it cannot log the user out of DinQor; signing, network and provider errors remain failures and never count as successful verification. This check does not publish content or validate the image-upload/publication endpoints.

The same private connection-test command is available for Juejin at POST /api/publishing/juejin/connection/test. PlatformConnectionService reads the owner's platform credential; JuejinCatalogMapper calls GET /user_api/v1/user/get with aid and no user_id. Juejin's err_no=0 with null data is an unauthenticated result, not successful verification; account IDs are preserved as decimal strings.

Verified CSDN/Juejin account display data is persisted in Platform-owned platform_credential.account_profile (migration 0008). Credential authorization status returns only the owner's verified profile, authorized_at and last_validated_at. Fresh bindings clear previous profile data; profile updates compare the encrypted credential snapshot to fence reauthorization/disconnect races. The frontend restores stored details and requests verification once when a newly bound account has no profile. Current CSDN account API signing is configured separately through PLATFORM_CSDN_ACCOUNT_API_KEY and PLATFORM_CSDN_ACCOUNT_API_SECRET; publishing keeps its existing signing configuration.

### Workers 对话停止契约

停止先按用户和执行代次持久化取消标记，阻止执行器继续及写入结果；关联子任务确认终止后，
Agent D1 在同一事务保存 `complete {status:"ready",cancelled:true}`
与 ready 状态，保留 `cancel_requested=1` 表示该代次已取消，下一轮领取时清零。
执行器不存在、连接断开或请求重复均不妨碍终止；旧代次不能追加事件、答案或特殊消息，也不能覆盖新代次。
模型请求、备用模型及只读子任务每次继续前重新检查执行权，正在等待的模型连接通过 AbortSignal 退出。
图片服务可完成已经发出的供应商请求，但返回后不再重试、保存图片、扣费或发布结果。

对话启动的博客任务通过属主隔离的内部 `/internal/agent/blogagent/cancel` 命令撤销 Content 执行权；
停止接口等待该命令成功，失败时返回错误并允许重复停止。Content 在阶段请求前后校验 running 状态，
阻止调研结束后继续写作或审校。此类任务在 Core 中禁用脱离 Content 状态检查的内部重试和备用模型，
独立博客任务保留原策略。已发出的远端请求及已提交的副作用不能由停止回滚。

### 对话图片附件存储

Workers 对话图片由 Content 媒体库单次上传并持有 OSS 对象，Agent 只保存 mediaAssetId 和 content-media/{id} 引用；刷新时通过属主校验的内部媒体查询取地址。旧附件继续使用原 Agent OSS 签名与旧桶兼容路径。非图片附件继续由 Agent 存储。Content 上传失败不创建 Agent 副本或附件记录，Agent 元数据创建失败补偿删除新媒体资产。

Agent 与 Content Workers 使用香港区域 Placement Hint（aws:ap-east-1），避免随洛杉矶客户端入口执行时至北京 OSS 的连接长期无响应。入口仍为全球网络；执行位置由 Cloudflare 根据区域提示选择，上传保持原 OSS 桶、鉴权与对象路径。

订阅与积分：Core 管理带到期日的套餐积分批次和永久积分，Payment 校验收款并通过幂等契约发放，详见 [套餐积分方案](migration/subscription-points.md)。

Payment 管理最多三个积分道具卡的配置与启停，在订单创建时固化单价、数量和积分；Core 继续独占永久积分发放与幂等账本，配置修改不改变既有订单权益。

## 小程序订单退款

Payment 管理订单列表、7天退款窗口、比例金额与退款状态；Core 管理订单积分批次、冻结及会员权益回收。新增服务鉴权合同 `/internal/v1/payment/points/refund`，不共享 D1。详见 [退款迁移说明](migration/virtual-pay-refunds.md)。

### 会话编辑分支与重命名（Workers Agent）

- `POST /api/agent/conversations/{id}/fork` 接收 `messageId`、`requestId`、`content`；只接受当前用户所属会话中的用户消息。D1 原子批次创建私有分支并复制锚点前的完整消息记录（含附件、工具调用配对），不复制锚点及后续内容、不继承分享令牌或运行状态，不改动原会话。
- 分支请求以 `(user_id, fork_key)` 唯一约束去重；重试返回同一分支。返回历史快照后，小程序对新会话调用现有流式发送接口；编辑取消不调用分支接口，分支阶段停止不会取消原会话。
- `POST /api/agent/conversations/{id}/title` 接收 1–100 字符的非空标题，数据库更新按当前用户隔离。Gateway 路由清单同步登记，沿用会话私有鉴权策略。
- 部署前执行 Agent 迁移 `0011_agent_conversation_forks.sql`；新增字段为可空兼容字段。
## Agent public web research

Agent owns `agent_web_settings` in its D1 and the admin-only
`/api/admin/agent-web-search` settings/test routes. Gateway enforces ADMIN; Agent
checks administrator identity again. Tavily adapters implement a local research
port, while the Agent service owns validation, per-turn budgets and evidence.
Keys are write-only and AES-GCM encrypted. Main and delegated tools share the
existing execution pipeline and durable invocation events. The Web frontend
renders the same source cards for live and restored owned conversations.
An explicit admin disable suppresses both custom tools and upstream native search.
See `../workers/services/agent/WEB_RESEARCH.md` for deployment and runtime limits.
# Agent presentation production

Agent PPT production uses the existing tool pipeline and a per-presentation Durable Object for owner-scoped task state, versions and durable alarms. The Agent authors a 1280×720 canvas of native text and shapes, owned raster images and self-contained SVG. It can choose a chart and its emphasis on creation or revision. The Worker compiles those choices into the canvas while retaining the data. `prepare_presentation_image` reuses the image service without terminating the Agent loop. Owner-scoped asset resolution occurs in the Worker. The Python renderer never fetches URLs.

The editable PPTX, on-demand PNGs and temporary JPEGs share the same measured scene. SVGs retain vector data with a PNG fallback. Only the PPTX and source are uploaded for a new version. With visual review enabled, `get_presentation` can request temporary review images of this turn’s completed draft through the private `review-pages` action. The task checks ownership, conversation and version. The Agent records actual review coverage separately from structural findings. There is no ppt-master runtime dependency. See `../ppt-renderer/README.md`.

WeChat QR target environment is managed alongside Core WeChat credentials.
Core owns migration 0014; environment-only updates preserve the encrypted secret.
QR failures log request trace ID, stage, normalized reason, environment, page,
HTTP status, numeric WeChat error code, and allowlisted exception/transport codes.
Stages distinguish credential resolution, access-token Redis reads/writes, token
requests/responses and QR requests/responses. Each handled failure logs once;
upstream messages, URLs, request tickets, stack traces and credentials stay private.

A WeChat QR response with error 40001, 40014 or 42001 bypasses the cached
access token and retries once with a newly fetched token. A second failure is
logged normally; no unbounded retry or credential change occurs.

Presentation delivery now defers one task card until after the turn answer. Native scene text supports contextual Noto sans/serif/mono fonts shared by measurement, preview and PPTX. Turn-scoped image search candidates can be imported through an isolated, bounded normalization endpoint with provenance and owner checks. The web editor manipulates scene elements directly and saves through version-checked revisions; legacy pages remain compatible.

## Admin operations and configuration

`/api/admin/operations/overview` and `/ledger` belong to Core; `/agent`,
`/payment` and `/content` belong to their respective services. The frontend
loads each independently and shows an unavailable state for a failed service.
No admin report reads another service's D1. Gateway's admin-prefix policy checks
access and removes forged identity headers. Core resolves the live account;
other services consume the Gateway identity only behind service authentication.

Periods are 1/7/30/90 UTC calendar days including the current day. Registration
counts use creation time. Agent active users count distinct owners with a user
message during the period. Billed operations count consumption ledger entries;
credits, transfers, purchases, expiry and refund holds/releases are excluded.
These metrics are not app-wide DAU, all API requests, or retention. Subscription
counts and wallets represent the current effective state. Paid order value uses
order creation time, includes later refunds, and is not net revenue. Alipay
reports exclude sandbox orders. Report responses contain operational metadata,
not prompts, task bodies, upstream payloads, cookies or payment identity data.

Core user details expose the available_points view, including expired-lot
exclusion. Admin point grants are positive permanent credits, require a reason,
and write the operator ID into the existing ledger. The unique admin/request
business key and balance trigger apply once; reuse with changed arguments is a
409. Browser retries retain the intent ID until success or an explicit edit.
Global billing defaults are read-only environment configuration in the admin UI;
model pricing remains editable through the existing model-price API.

Platform Integration owns encrypted Resend settings and attempt metadata.
Explicit disable/key removal never falls back to environment credentials.
MAIL_CREDENTIAL_ENCRYPTION_KEY is a base64 32-byte AES-GCM key, falling back to
PLATFORM_CREDENTIAL_ENCRYPTION_KEY. Encrypted v1 values bind to mail:resend:v1.
The API never returns keys. Verification and reminder sending both resolve the
managed configuration and journal actual attempts. Logs retain kind, masked
recipient domain, HTTP status and timestamps only. ACCEPTED means provider API
acceptance, not inbox delivery; transport errors are UNKNOWN and are not retried
from this UI. PENDING can represent an interrupted Worker. No historical log
backfill, delivery webhook, supplier quota API or live test mail is added.

Apply migrations before deploying the changed services: Core 0015, Agent 0013,
Payment 0006, Content Automation 0014 and Platform Integration 0010. Earlier
migrations remain prerequisites. Mail migration is required before the new
sending runtime; a missing/corrupt configuration fails closed with a safe 503.
No migrations or production deployment are performed by this implementation.

## 对话图片与动画

Agent 的 `image_generate` 按输出能力读取 Core 的普通生图或 GIF 主备模型配置；原生 GIF 的参数校验、动画容器检查和原始文件保存见 [agent-image-generation.md](agent-image-generation.md)。服务边界与素材所有权保持由 Core / Agent / Content 分别负责。

Agent document previews read `GET /api/agent/conversations/attachments/{id}/content` through Gateway authentication. Agent checks attachment ownership, bounds OSS reads to stored size (at most 20 MB), and returns private non-cacheable bytes. Web creates local Blob URLs for preview/download and revokes them on close; browser OSS CORS is not required.

Word preview adds owner-scoped POST /api/agent/conversations/attachments/{id}/preview. AgentAttachmentService resolves metadata/ownership before reading storage and invokes AgentDocumentConverter through HttpDocumentConverterMapper. An isolated self-hosted LibreOffice service receives bounded bytes with a server-only credential, converts DOC/DOCX to PDF, and keeps a disposable content-hash cache; it never fetches storage URLs. Runtime settings DOCUMENT_CONVERTER_URL and DOCUMENT_CONVERTER_TOKEN configure the HTTPS origin and credential. The original content/download route is unchanged. See ../document-converter/README.md for deployment, limits and Linux font validation.

Generated document delivery retains successful files when another format fails. The artifact result records failed paths and safe error codes; its persisted summary identifies incomplete formats. Generation and OSS PUT share cancellation and an 80-second delivery budget inside the tool pipeline's 90-second limit, leaving time to save the partial card. No successful file means a typed tool failure, not a success card. Document tools persist start/error events; generation/upload logs record format, byte count, elapsed time and safe status without document content or credentials. Converter networking and OSS placement are unchanged.
Fresh uploads sign download URLs directly against the current OSS bucket after a successful PUT. Legacy-bucket existence probes remain limited to resolving previously stored attachments; a fresh upload does not require another network round trip to discover its bucket.
# OSS storage service and admin storage center

The domestic Docker service in storage-service/ owns encrypted OSS spaces, purpose rules,
immutable file locations and audit history. Agent owns attachment authorization and stores
stable storage:<owner>:<fileId> references while retaining legacy OSS reads. With
STORAGE_SERVICE_URL configured and STORAGE_SERVICE_ENABLED=true, generated documents are rendered through the storage
service's private converter connection and uploaded locally; Worker receives metadata only.
Converter remains offline. Nonimage attachment uploads also use the service; Content images
and other existing OSS mappers have not been migrated. Directory rule edits affect new files
only. Admin APIs are explicitly routed to Agent and require both Gateway and Agent admin
checks, then a separate private storage admin token. See storage-service/README.md for
schema initialization, network placement, rollout, privileges and reconciliation boundaries.


### Dynamic service directory and health monitoring

Core owns `admin_registered_services` and `admin_service_probe_history` (migration
0019). Administrator-only `/api/admin/services/registry` CRUD and per-registration
history routes follow Controller → Service → Repository → D1 Mapper; an HTTP
probe adapter implements the health port. The existing Core minute scheduler
claims bounded due batches atomically with expiring leases. Revision and lease
checks prevent edits, unregister operations and recovered claims from being
overwritten by late results. Health policy uses exact operator-allowed HTTPS
hosts, no redirects or credentials, and bounded requests. The frontend service
console merges registrations into the built-in overview and provides dedicated
registration and history management. Registrations are monitoring metadata;
they never create bindings, deploy services, or change Gateway business routes.

## Administrator domain register

Content Automation owns `managed_domain` and `/api/admin/domains` (GET/POST) plus `/api/admin/domains/{id}` (PUT/DELETE). Gateway admin policy and projectedAdmin enforce ADMIN access. The React admin console exposes `/admin/domains`. Controller parses transport, DomainService validates domain and calendar policy, DomainRepository abstracts persistence, and D1DomainMapper owns atomic SQL. Existing Platform Integration mail transport delivers plain-text opening-window reminders.

Renewal dates are manually entered; there is no registrar integration or automatic renewal. The scheduler sends at 09:00 Asia/Shanghai on the configured opening date and catches up after downtime. Conditional claims and ten-minute leases prevent concurrent sends; delivery retries at most three times. Provider acceptance followed by a process crash can still produce duplicate email because this transport has no provider idempotency contract. Revision checks reject stale updates and changes during delivery. Saving rearms the current reminder; after renewal update both dates. Apply Content migration 0019 before deployment and configure existing platform mail credentials.

The domain register also owns `domain_provider` and credential-read audit events.
`/api/admin/domain-providers` lists/saves registrar login accounts; per-ID PUT/DELETE
use optimistic revisions. Explicit POST `/api/admin/domain-providers/{id}/password`
is ADMIN-only, audited and no-store. DomainProviderService coordinates validation and
the credential cipher port; AesDomainCredentialCipher derives an isolated AES-GCM
key from MASTER_ENCRYPTION_KEY and binds ciphertext to the provider ID using AAD.
Passwords are optional, absent from normal API responses, and excluded from reminders.
Domains reference registrar account records in the same D1 database; the current
console URL is resolved for listing and reminder delivery. Existing unlinked domains
remain editable. The browser opens a plain HTTPS console link and never attempts
cross-origin credential injection or automatic registrar login.


## 服务运行参数与业务管理设置

运行参数与业务规则通过不同的管理接口暴露，持久化继续使用各服务自己的加密记录，以保留所有已生效值、AAD、密钥派生、共享继承、审计与并发修订号。没有搬表、清空旧值或切换存储读写模式。

- `/api/admin/runtime-settings/{owner}` 仅返回与接受运行参数（服务连接、技术限制、超时和批次）。
- `/api/admin/settings/{owner}/{section}` 为业务管理页面提供字段白名单；`section` 包括 billing、payment、wechat、mail、models、search、platform、storage。owner 仍决定服务归属，Gateway 按 owner 转发，Core 校验实时管理员身份，其余服务使用已验证的投影身份。
- `settingsSection()` 为每个允许字段定义唯一编辑域；服务端对 PUT values 和 reset 使用相同限制。完整历史字段目录仍供解密与运行时覆盖使用，修改一个域不会丢弃其他域的值。
- billing 管理注册赠送、计费开关、默认费率与最低余额；已保存值继续覆盖部署值，业务执行与管理页共享 `BILLING_DEFAULTS`。单模型价格表仍由原模型定价接口管理。
- shared 的 mail 和 storage 域仍由 Core 保存、Gateway 同步至原下游服务。Gateway 在返回管理员之前移除内部 `_fanoutValues`，不将同步用明文密钥暴露给浏览器。
- models、search、mail、wechat 的旧部署回退与已有领域数据库记录保留原优先级；回退编辑页不改变已保存的领域策略。存储中心管理新空间、凭据和目录，storage 域只维护尚未接管的直连配置和旧文件位置。
- `STORAGE_SERVICE_URL/TOKEN/ENABLED` 为服务连接参数，仍在服务运行参数中。OSS AK、bucket、region、prefix 等移出运行参数；只有全部相关服务完成接管并验证历史读写后，才可清理部署中的旧直连值。

上线顺序：先部署对应 Workers 与 Gateway 的新分类接口，再部署前端。无需新增 D1 migration，也不需要改写已有加密配置。原运行配置接口不再接受业务字段；旧管理页面链接由前端重定向至集中控制台。

### Phone SMS authentication
Core owns `/api/auth/sms/config`, `/send` and `/login`. Workers signs Alibaba PNVS RPC requests with Web Crypto; no Node SDK or AURAL backend dependency. D1 holds HMAC phone identities, claimed one-use challenges and durable send budgets. Phone accounts receive ordinary USER sessions through the existing issuer and are not implicitly merged with email users. Core platform settings store PNVS credentials encrypted; missing credentials or HTTPS policy URLs disables the public entrance. Keep AUTH_PASSWORD_PEPPER stable: changing it without a migration changes phone identity digests. Paid sends are never automatically retried.


### Administration-only business configuration
Workers remove deployment values for every editable field in SETTINGS_FIELDS before resolving the encrypted local/shared administration profiles. Unconfigured credentials and addresses are empty and feature switches are false, even if runtime management is disabled. Legacy empty switches normalize to false. Clearing local settings may inherit a saved shared administration profile, but never deployment credentials. Gateway CORS and rate-limiter switches also use its persisted Core profile; a cold isolate loads it before processing CORS. Encryption/signing roots and infrastructure bindings remain deployment-owned.

### 统一云凭证中心

云凭证继续由独立 storage-service 的 SQLite `credential_profiles` 加密保管，schema v4 新增修订号及 `credential_bindings` 固定用途引用。Agent 代理管理员元数据和写入操作，Core 的 CloudCredentialService 经 PhoneCredentialRepository / HttpPhoneCredentialMapper 读取号码认证绑定；各 Worker 不直连存储数据库。Gateway 将凭证 CRUD、空间导入交给 Agent，旧号码凭证导入交给 Core，浏览器永远不读取 AccessKey。存储中心只管理空间、目录规则、文件并选择凭证。上线迁移及部署顺序见 `storage-service/README.md` 的“云凭证中心”。


## 管理端公共连接与服务选择

全局 shared 配置新增 STORAGE_SERVICE_URL 与 STORAGE_SERVICE_TOKEN，由 Core 加密持久化并通过现有服务认证同步到五个存储使用方。地址和业务令牌成组继承或覆盖，任何本地连接字段都会使整个连接采用本地值，缺失部分不混用全局凭据。清除两个本地字段恢复全局连接。接管开关保持各服务独立，STORAGE_ADMIN_TOKEN 只由 Agent 保存，不在共享目录中分发。OSS 与邮件继续支持共享字段和服务覆盖；所有可编辑业务参数仅来自管理端数据库。

动态服务探测白名单 SERVICE_REGISTRY_ALLOWED_HOSTS 由 Core 管理端 runtime 设置持久化；管理请求与定时探测均读取已解析设置，不使用环境默认。


## Agent Runtime V2

[工具注册、渐进加载、范围审批、任务恢复与验收](agent-runtime-v2/README.md)
