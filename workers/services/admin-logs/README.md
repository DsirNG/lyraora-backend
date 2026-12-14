# Isolated operational samples

The `dinqor-admin-logs` Worker and D1 database belong only to the admin account, not to the
Core account or the configuration database. Do not deploy this service through the business
`deploy:all` command. A separate database does not create a separate account quota.

- Apply the schema to a dedicated admin D1 and bind it as `DB`. Supply distinct, randomly
  generated `LOG_WRITER_TOKEN` and `LOG_OPERATOR_TOKEN` secrets of at least 32 bytes. Do not
  reuse the cluster token, JWT key or any administrator credentials.
- Only the Gateway gets the writer secret. Only Core gets the operator secret. Both receive
  `ADMIN_LOG_URL` as the exact HTTPS Worker origin without a trailing slash. Preserve these
  deployment-owned variables on subsequent publishes. Never put secrets in frontend builds.
- Internal POST `/internal/v1/logs/ingest` takes a UUID batch and up to eight sanitized
  `entries`. Gateway uses only known route templates and drops raw paths, request IDs, actor
  information, messages and credentials. Highest status codes and slowest calls sort first.
  Concurrent deliveries are bounded at the database. Delivery IDs are unique while retained.
  The sink is best effort: it is not an audit, payment, or replay journal.
- Internal POST `/internal/v1/logs/list` and `/clear` require an operator credential plus
  the authenticated ADMIN projection. Core verifies the active session and current role.
  Browser URL `/api/admin/system-logs` is unchanged. `source=legacy` is a read-only view
  of pre-cutover Core history. There is no automatic fallback to writing sensitive data
  during an outage. Separate traffic aggregates and error summaries stay at Core.
- Keep at most 3,000 operational samples, accepting at most eight per receiving minute.
  An hourly task removes samples older than seven days. Reads are bounded to 200 list
  requests per UTC day and at most 100 rows per page. Queries never include the archive
  unless explicitly requested. The archive is not retroactively exported or erased.
- Deploy the receiver first. Verify write deduplication and denied unauthenticated reads
  with a synthetic event. Deploy Gateway, verify destination counts, then deploy Core and
  admin Pages. Check the administrator list and read-only archive with an authorized user.
  To roll back, restore the prior Pages build, Core and Gateway versions after verifying
  no intervening binding changes. Preserve the admin log database. Never wipe a live
  database to roll back code. The prior Gateway resumes the previous Core log sink.
