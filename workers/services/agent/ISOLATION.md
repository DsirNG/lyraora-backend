# Agent: isolated deployment and promotion checks

The production writer stays on the original account until a separately reviewed cutover.
`deploy:all` is not a promotion command. Do not point the public gateway at staging.

Before a new rehearsal, upgrade empty staging to 0033 and discard prior 0032 parity and budget evidence. Never apply staging changes to the sealed destination.

## Dark environment

Use an authorized Wrangler profile that can see both accounts. Provision only the empty
APAC database `dinqor-agent-staging`, queue `dinqor-agent-staging-runs` and quarantine
queue `dinqor-agent-staging-runs-dlq` on the Agent account. Check name ownership before
creating or updating the Worker. Never reuse a queue with a live consumer.

In `workers/`, select the Agent account via `CLOUDFLARE_ACCOUNT_ID` and set
`CF_AGENT_ACCOUNT_ID` to the same value, `CF_CORE_ACCOUNT_ID` to the business account.
Keep IDs and credentials outside source control. Run:

```sh
pnpm check
node scripts/agent-staging.mjs plan
node scripts/agent-staging.mjs migrate
node scripts/agent-staging.mjs deploy
```

Only migrations 0001–0033 are included to match the verified baseline. The script does not
synchronize secrets. It intentionally omits service bindings, crons, consumers, public URLs
and routes. It creates isolated SQLite Durable Object namespaces. The DLQ is reserved,
not connected until a consumer can safely run. Confirm the live version, binding names,
no public routes, no secrets and zero consumers after deploying. A dark deployment does
not prove that real authentication, settlement, queues or model calls work.

## Recovery drill (synthetic staging data only)

1. Confirm the staging name, account and database ID, empty conversations, events, turns
   and charges, 32 migrations, no live traffic and no other writers. Obtain a D1 Time
   Travel bookmark. Do not run this drill on a production database.
2. Seed one synthetic conversation, two events, one turn and one already-acknowledged
   dummy charge. Repeat inserts with the same client turn ID and charge key. Assert counts
   1/2/1/1 and that a different user receives no events; never send a bill to Core.
3. Restore staging to the bookmark; require zero business rows and unchanged migrations.

## Before promotion

- Recheck available quota and query plans on both accounts. Use a separate production
  destination, matching schema, distinct queues and authenticated HTTPS contracts. Provision
  service credentials and historical decryption keys through the approved secret management
  channel; do not copy secret values through Git, logs or chat. Verify revocation, gateway
  identity, model configuration, content integration, OSS and plugin callbacks with an
  authorized test identity. No chargeable model call without explicit approval.
- A D1 export excludes Durable Object history and alarms. Keep the original image and
  presentation namespaces available for historic jobs and version receipts. Test ownership
  and routing of old AND new tasks. Do not enable a second scheduler or queue consumer.
- Obtain a write freeze window. Drain in-flight tools, deliveries, approvals, outbox and
  settlements. Save the source bookmark, encrypted export, queue state and Worker versions.
  Restore to a clean destination. Verify migration history, table counts, key ranges,
  sequence values, foreign keys, encrypted payload readability and content digests.
- With writes paused, test read parity and rollback. Update the gateway only after all
  checks pass. Keep the public URL stable; never tee mutating requests to both writers.
  Start a single writer, consumer and scheduler. Validate replay cursors, idempotency,
  duplicate delivery, reconnect and billing reconciliation before retiring the old stack.
- Before the first new write, revert routing to the original account if any gate fails.
  After a new write, freeze both sides and reconcile new IDs, side effects, payments and
  DO history before routing back. Never rewind live data just to undo a code rollout.

## Offline cutover rehearsal (no Cloudflare access)

`pnpm check` compiles the Workers, exercises both binding and split HTTPS transports
against independent SQLite fixtures and runs the cutover tests. To repeat after compilation:

```sh
node --test scripts/control-plane-drill.test.mjs scripts/agent-cutover.test.mjs
```

- The HTTPS variant disables Gateway → Agent and Agent → Core bindings, intercepts network
  calls in-process, checks service authentication, owner scope, logout/revocation and model
  discovery, and drops a response **after** a Core debit commits. Retrying the identical
  charge must leave one ledger entry. This does not validate deployed account credentials.
- `agent-cutover.mjs` uses a fresh in-memory 0001–0033 replica. It checks migration order,
  integrity, foreign keys, unfinished runs, turns, approvals, uncertain tools, charges and
  live plugin callbacks. It hashes the schema and typed, primary-key ordered rows including
  settings audit, migration history and SQLite sequence counters. Triggers are rebuilt from
  the checked-in baseline after copying their effects. No source table is cleared. This is
  not a D1 export reader or remote importer. Do not point it at a live DB.
- `agent-task-rehearsal.mjs` consumes a separately reconciled inventory and synthetic frozen
  storage maps. Require alarm-free terminal image tasks and all presentation versions,
  revision receipts, file ownership and exact replay parity. Never infer an empty inventory
  from a D1 export. Real DO enumeration, encrypted transport, asset access and reconciliation
  of deleted/orphaned conversations require independent verification before promotion.
- A pre-write rollback requires both writers frozen, drained queues, verified tasks, no
  external effect, no target writer activation and matching source/target baseline digests.
  A missing observation (including D1 error 7500) is **not zero**. Matching hashes alone
  never authorize a switch. Reconcile all changes manually after enabling the new writer.

## Full D1 archive verification (not a promotion command)

`scripts/agent-d1-export.mjs` accepts bytes of a trusted, complete Wrangler D1 export
from the reviewed 0001–0033 baseline. Use a local Node runtime with `node:sqlite`
`setAuthorizer` support. It never contacts Cloudflare or writes a production database.
Do not feed user-supplied SQL to this tool. Plan enough memory for the full SQL input,
a decoded copy and two SQLite replicas before exporting. Never commit or log dumps,
raw errors, real data or configuration. Keep production backups encrypted, with the
verified hash stored separately, and use an approved private workspace for processing.

1. Confirm both writers frozen, all other gates passed, quota for the copies, and an
   untouched source bookmark. Capture the **single** row from `agentInventorySql()` on
   the source immediately before and after export. This counts all tables and captures
   ordered, precision-safe sequence counters. Never poll it on a running production DB.
2. Call `verifyAgentExport(sourceBytes)` and `requireInventory(proof, row)` for both
   observations. Independently protect the original `archiveHash` (exact bytes) and
   `digest` (ordered typed data and schema). Do not proceed on missing rows, SQL errors,
   unknown effects, migration drift or partial exports. Counts alone cannot catch edits.
3. Use `prepareAgentImport(sourceBytes, expectedArchiveHash)` to generate a **separate**
   bounded import file for a new empty D1 with no active users or writers. Verify the
   budget and private file hash as described below. Never import over existing tables.
   The original unmodified archive remains the authority. Re-export the target,
   run `verifyAgentRestore(sourceBytes, targetBytes, expectedArchiveHash)` and compare
   its result against the target via `requireInventory`. Repeat for a separate rollback
   drill using synthetic data only. Do not test destructive rewinds on live users.
4. Recheck the source, settings decryption, owned artifacts, external receipts, tasks,
   queues and authorization. An export match is necessary but insufficient to promote.

The verifier accepts D1's newline serialization via `replace`/`char`, quoted migration
DDL and CRLF/LF differences in schema definitions only. It does not normalize message
content or ignore sequence gaps. A `7500` error can have multiple causes; inspect the
sanitized reason before diagnosing a quota issue. Compound SELECT limits are avoided
by collecting all table counts in a single projection.

## Cross-account cloud transport check (explicit opt-in)

Use only on the dedicated empty staging database, never with real identities or customer
material. `node scripts/agent-probe/run.mjs build` bundles locally. The separate transport
host `dinqor-agent-transport-check` belongs on the Agent account only. The initial deployment
uses `scripts/agent-probe/closed.json` after checking account and name ownership. Its only
handler returns 404; it has no public production URL, storage, service bindings, consumers,
secrets or timers. Do not enable preview URLs on `dinqor-agent-staging` itself.

From `workers/`, select the same accounts as the dark deployment and run
`node scripts/agent-probe/run.mjs verify`. This command creates short-lived **preview**
deployments, not production versions. It ignores preview base configs, generates temporary
credentials per invocation, and permits only fixed checks. The business-account previews
use the Gateway target resolver and synthetic Core identity/model responses. The other
account runs the Agent handler against the empty staging D1. Only the conversation-list
GET is forwarded, without projected identity or user-controlled parameters. A successful
run requires anonymous denial, a 200 empty list, model-config round-trip, a rejected
synthetic stale identity, stable deployments and unchanged empty business counts. No
real account login, model execution, charge, or production configuration is tested.

The runner removes the exact previews it created. If interrupted, confirm the unique
`check-<role>-<run>` preview names from that run on their respective hosts, remove only
those previews and verify deployment versions and staging counts before repeating. The
handlers fail closed after 12 minutes even if cleanup was interrupted. Never use a
Worker deletion or a production rollback to remove a preview.

If the operator workstation cannot connect directly to `workers.dev`, use `verify-cloud`
instead of `verify`. This also creates a unique disposable Pages project on the Agent
account on its own short-lived hostname, never an existing site. Its only checked endpoint accepts
a temporary proof, makes anonymous checks and calls the fixed Gateway preview. The client
holds only a digest, not the proof. Cleanup removes only that new project and the test
previews. If interrupted, reconcile the run ID from the operation log before retrying.
Both modes require Node.js, the local Wrangler dependency and `curl` with TLS validation.


## Deployment admission fence

`AGENT_CUTOVER_MODE` is an operator-controlled Worker binding, not a request parameter
or a database setting. Never use a traffic split between modes. Confirm the binding on
**all** versions and both accounts. Missing or `live` means original behavior for an
existing production installation. Always set `frozen` explicitly on an isolated target;
do not rely on a missing queue or on disabling chat in runtime settings.

1. Resolve outstanding approvals, plugin callbacks and external side effects first. Obtain
   approval for the write window. With a single source writer, set only the source to
   `drain` to stop new admissions. Existing queue, cron and DO work can still complete.
   Wait for previous versions, open streams, background tasks and provider calls to exit.
2. After verifying zero active work, backlog, DLQ, alarms and unsettled charges, pause
   the source consumer and scheduler at the platform level. Set `frozen` before the final
   snapshot. Keep both sides frozen until parity is proved. Late deliveries are retried
   without ack; a late alarm is rescheduled without running its provider. Either event
   **invalidates the drain**. Stop, reconcile on the single source and check the DLQ;
   retries are finite, not a durable substitute for pausing consumption.
3. In both modes only authenticated GETs for project lists and owned conversation
   lists/details/messages are admitted. Detail reads skip stale-run cleanup. All other
   business routes (including OAuth callbacks, streams and smoke tests) are unavailable.
   Liveness stays up; readiness returns 503. An invalid value also disables history.
   Compare history directly via authorized service traffic, not by enabling public routing.
4. Only after explicit acceptance enable `live` on the chosen writer, with exactly one
   consumer and scheduler. Keep the other side frozen. A code rollback to a version
   without this fence can restore writes: never do this with a second writer enabled.

## Read-only object and queue inventory

Use the same reviewed Wrangler OAuth profile as staging. Set `CF_CORE_ACCOUNT_ID`,
`CF_AGENT_ACCOUNT_ID`, and select exactly the intended one via `CLOUDFLARE_ACCOUNT_ID`.
Independently verify the active version of each respective Worker first. Run from `workers/`:

```sh
node scripts/agent-storage-check.mjs source <source-version-uuid>
node scripts/agent-storage-check.mjs staging <staging-version-uuid>
```

The command also accepts `destination` for the sealed first-install checks below. It checks the
single 100% version before and after reading, resolves both namespace IDs from that
version, and reads only Cloudflare storage metadata. It uses the Wrangler credential
provider in-process via private stdio, not token arguments, raw configuration files or
printed credentials. No DO fetch, queue pull/ack, D1 query or state change is involved.
It follows the REST cursor through the **empty** terminal page, even after a short page,
and compares namespace-local ID and storage-flag digests across two different page sizes.
Only counts, summary digests, version, timestamp and queue measurements are emitted.

Empty backlog is not proof that a consumer has stopped or that an in-flight task is
complete. Stable object IDs do not prove stable contents or absence of alarms. Take new
observations in the approved frozen window, compare to the reviewed source inventory,
and separately check leases, last deliveries, scheduler state and external receipts.
Source and target namespace-specific digests are **not** expected to match each other.

## Terminal task transfer: private, offline by default

`src/task-transfer-entry.ts` is an alternate build for a reviewed maintenance window,
not the normal Wrangler entrypoint. Never deploy it to drain active tasks. Its ordinary
HTTP, queue and cron handlers are frozen. There is no public snapshot or restore route.
Only a private binding to the correct DO class can invoke the transfer protocol. Both
sides require explicit `AGENT_CUTOVER_MODE=frozen`, `AGENT_TRANSFER_ROLE` (`source` or
`destination`), a fresh `AGENT_TRANSFER_EPOCH`, a one-run 32-byte standard base64 secret
`AGENT_TRANSFER_KEY`, and `AGENT_TRANSFER_UNTIL` (Unix milliseconds, at most one hour
out). Never put these credentials in source, command arguments, logs or chat.

- Reconcile the entire paginated stored-object inventory for both source namespaces;
  repeat after the freeze and require no changes. A source object ID is namespace-local.
  Address the source by ID, validate its computed name against that ID, and carry only
  the encrypted capsule and checksum. On the destination use `destinationName` in a
  trusted process, derive the target ID from the recovered name in its corresponding
  namespace, then restore. Do not persist cleartext names, tasks or receipt bodies.
- Reject alarms, nonterminal tasks, unknown keys, missing versions, oversized snapshots
  (256 keys, 8 MiB), ownership failures, divergent targets or a mismatching read-back.
  Do not skip an object, overwrite a partial target, or treat an error as empty state.
  Compare source and destination counts and digests before enabling any writer. Retain
  the original objects. Revoke transfer access on both sides before resuming service.
- `durable-task-relay.ts` reads by source ID; the destination authenticates the capsule,
  derives its logical name, chooses the correct namespace and returns a checked receipt.
  The second pass calls `verify`, which can never create a missing task. These adapters
  are exercised in local workerd/SQLite with real DO and D1 bindings, not public routes.
- `scripts/agent-task-relay.mjs` handles a frozen batch through private `inspect` and
  `copy` ports. Require a verified freeze, D1 parity, drained consumers and reconciliation.
  A failed receipt stops the batch; review the failure before explicit same-run resume.
  It checks unique destination IDs, every content digest, exact destination membership
  and source stability. Only aggregate results leave the operator process. There is no
  automatic deployment or approval. Never hard-code success flags in the evidence port.

### Private relay operator (no public migration endpoint)

After drain, in a separately approved frozen window, the **alternate**
`src/task-transfer-private.ts` build adds a named `AgentTransferV1` binding to the
frozen transfer build. Never add it to `src/index.ts`, the Gateway, or a route. The
named service accepts only signed operations. Each side needs its **own**, single-run
32-byte standard base64 secret `AGENT_TRANSFER_AUTH`, independent of the capsule key
and ordinary service credentials. Keep the shared capsule key on the two Workers only.
The coordinator has the two role-specific signing keys, never the capsule key. Do not
use request tracing or log headers, bodies, object IDs, or unfiltered provider errors.

`scripts/agent-relay-connections.mjs` exports `runPrivateRelay` for an authorized Node
operator process; it does not accept CLI secrets. Pass the run's `epoch`, `until`,
`source` and `destination` (each holding its pinned `account`, `version` and in-memory
`auth`), `mode` and a fresh `inspect` function. Both production installs must be named
`dinqor-agent` on **different** accounts. Use a Wrangler login authorized for both,
without a global account override. Each connection uses only a remote *same-account*
named service binding; there is no direct cross-account service binding. The operator
relays only authenticated ciphertext and receipts. No proxy connects to a D1 binding.

- For every observation verify the actual 100% releases, service, account, role, frozen
  mode and scheduler status as well as all `agent-task-relay.mjs` evidence. First use
  `probe` to check the private connection and a fresh encrypted challenge without
  reading or creating any task. A public health check cannot substitute for this proof.
- `transfer` checks the full frozen evidence and repeats the challenge before the first
  snapshot. `resume` is explicit and only for the same reviewed run after reconciliation.
  Never retry automatically on a timeout or uncertain receipt. Every call is scoped to
  a run, deadline, operation, namespace and ID or digest. An expired installation must
  abort the storage transaction. `verify` can only compare existing state.
- Revoke both authorization keys and the shared key, remove the named entrypoints, and
  verify the normal frozen builds and read parity before considering any live activation.
  A local workerd test is not proof of cloud reachability. If the workstation cannot
  connect to a private remote binding, stop; do not publish the relay or use an
  unapproved host. No test or probe authorizes production migration.

## Recovery reads and publication evidence

The scheduled handler only requeues persisted turns/approvals and retries due billing
receipts. It uses the queue binding and authenticated Core transport, not editable model
settings. No additional idle probe or history scan is needed. The consumer still resolves
managed settings before execution and retries on configuration failure. Frozen/invalid
modes do not sweep either outbox. Verify the due-charge index and both pending-turn plans
on the baseline schema; count actual D1 reads rather than estimating them from SQL calls.

`scripts/agent-publication-evidence.mjs` is for a read-only maintenance process, never a
Worker route or a cross-service database binding. Supply separate Agent and Content read
ports with their own verified account, release and database. Limit the check to 1–100
approved, non-forced cloud publications with unknown results, no active owner and a later
turn in a terminal conversation. Only join by owner, article and platform in memory and
pass bound parameters. Discard intermediate keys; retain only aggregate output after an
unchanged Agent reread. Treat missing data, budget errors or drift as incomplete evidence.

Content stores the current record per article/platform, not an immutable invocation
receipt. A draft is not a publication, and a failed, missing or superseded record does not
rule out a remote side effect. Even a matching timestamp does not prove attribution.
Reconcile with the owner and provider before cutover. Never replay, mark a call successful,
clear a lease or release the migration gate from this report.

## Gateway writer and monitoring consistency

`AGENT_WRITER_MODE` is a deployment setting on the Gateway, not the Agent's
`AGENT_CUTOVER_MODE`. Leaving the writer mode and `AGENT_PREVIOUS_ORIGIN` absent retains
legacy behavior. No new routing mode is enabled by the checked-in Wrangler config.

| Gateway mode | Required transport | Purpose |
| --- | --- | --- |
| `source` | Original `AGENT_SERVICE` binding, no `AGENT_SERVICE_URL` | Pin the original writer before migration, or after an approved rollback. |
| `isolated` | Remove `AGENT_SERVICE`; set `AGENT_SERVICE_URL` to the exact approved production `https://dinqor-agent.<account-subdomain>.workers.dev` origin | Route only to the isolated installation. Never use staging or preview URLs. |

Verify the actual hostname against the destination account and deployment independently;
syntax validation cannot prove ownership. Both modes still require service authentication.
Never place a token in settings, the URL or a request from the browser. With a pin, stale
per-service URL overrides cannot route traffic or shared settings elsewhere. Other governance
features, including maintenance, are unchanged. Unknown or conflicting modes fail closed.
Remove any old Agent override in the authoritative policy and check the replicated version
before ever considering returning to legacy behavior. Do not leave a source binding in an
isolated configuration even as a fallback. Verify both admin and user ingress versions.

Update Core before using the new registry contract. During an authorized registry sync the
Gateway uses the same origin for Agent health and the storage, PPT, document and sandbox
checks. Core moves only cluster-owned production entries whose previous URL exactly matches
the canonical probe and whose replacement passes the host allowlist. It preserves lifecycle,
interval, threshold, history and custom descriptions. Custom addresses and revision conflicts
require review. A batch can be partially applied: require a fresh read-back of all five entries,
empty `review`, and successful individual probes before acceptance; never infer that an error
rolled updates back. With `source` on an authorized rollback, `AGENT_PREVIOUS_ORIGIN` must
name the exact former isolated origin to reconcile those probes in reverse. It is not a traffic
fallback. Review the previously merged host allowlist separately. Do not run cluster bootstrap
while frozen: it also fans out runtime settings and can write to several services.

The ordinary `deploy:all` plan targets the original account only. Its read-only preflight
requires stable 100% versions, the original Gateway → Agent and Agent → Core bindings,
the original database, queue and no transfer, writer pin or active freeze. Re-publishing a
Gateway with an existing policy D1 also requires the matching `GATEWAY_CONFIG_MODE`.
A failed check must stop deployment, not be worked around using raw deploy commands.
Use `--offline` only with `--dry-run`. No deployment tool here approves migration, data
rollback, activating a new writer or starting consumers. Those require independent evidence
and the approved operator window above.

## Sealed production destination (before import only)

The isolated production Worker is named `dinqor-agent` just like the original. The **account**
selects the target. Never deploy the original `wrangler.jsonc` there. Do not rename or reuse
staging. Do not run the staging migration command against this destination: the reviewed full
archive contains its own schema, history, triggers and sequences and needs an empty D1.

For a first installation, independently verify the account selection, the staging release and its
D1 binding, the account workers.dev subdomain and absence of the target Worker and namespaces.
Reserve a new empty D1 `dinqor-agent`, plus `dinqor-agent-runs` and `dinqor-agent-runs-dlq`
with no producers, consumers or backlog. Check the remote schema directly, not just the D1 name.
Use `sealedDestination` in `scripts/agent-destination.mjs` with fresh observations and the
reviewed Agent config. It constructs only the initial private, frozen configuration. Use a
private temporary config directory immediately below `services/agent` and a clean environment.
Dry-run, recheck that the script is still absent and D1 is empty, then install only this Worker.
Keep the destination config out of Git. This helper is not an update, restore or activation path.

After installation, while still selecting the independent Agent account, run:

```sh
node scripts/agent-storage-check.mjs destination <independently-recorded-version-uuid>
```

This mode checks the active version before and after, the exact nine bindings, disabled
workers.dev and preview URLs, empty cron list, two empty object namespaces and both empty
queues without consumers. It is intentionally invalid after provisioning secrets or importing
objects. Also verify no custom routes, the untouched D1 schema, the source account release,
and private health (200) vs readiness (503). Neither a frozen deployment nor a healthy process
is authorization to copy data, enable a scheduler, register a consumer or change the gateway.


## Long messages and restore cost

A remote D1 export can contain a single INSERT too long for D1 to re-import. Keep the
original archive and its independent hash. `prepareAgentImport` authenticates that hash,
verifies the original, rebuilds from typed rows and the reviewed schema, then checks a
second in-memory replay. It never splits on SQL delimiters. Statements are limited to
80 KiB including UTF-8 encoding. Long values are assembled in 32 KiB binary chunks in an
import-only table; each original record is inserted whole. The buffer is removed, sequence
counters restored, and secondary indexes and audit triggers built after inserting data.
Do not use this on any active or nonempty D1. An interrupted import requires inspection,
not automatic retry. A leftover buffer table is schema drift and blocks acceptance.

Treat `prepared.bytes()` as private plaintext like the original. Immediately before import,
re-read the protected file and pass those exact bytes as `importBytes` to
`checkRestoreBudget({proof,before,after,usage,prepared,importBytes})` in
`scripts/agent-import-budget.mjs`. Use independent source inventories and a fresh
**destination account** UTC-day D1 Analytics observation (scope `destination-account`,
`start` and `asOf` in Unix milliseconds, `rowsRead` and `rowsWritten`), not a rolling
24-hour window or a sum over surviving databases. Check usage completeness, other
ongoing writes, telemetry lag and plan limits independently. Missing or stale evidence,
changed files, or estimates leaving fewer than 25,000 writes or 1,000,000 reads stop the
import. Estimates include index entries, an extra write per row, scratch writes and padding;
these are local safety thresholds, not metering guarantees. Compare actual import metadata,
post-import inventory, the re-export digest and remaining budget before allowing traffic.
