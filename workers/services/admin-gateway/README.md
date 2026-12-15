# Management sign-in transport

Management Pages forwards same-origin `/api/auth/*` and `/api/admin/*` only. The admin
Worker routes the login, profile lookup, refresh, logout, verification, SMS and QR method/path
pairs enumerated by `isManagementAuthRoute` to `dinqor-core#AdminAuthV1` through a private
service binding. The normal business Gateway is not in this login path. The admin Worker
reuses routing middleware locally; no public request header selects the private entrypoint.

- Deploy Core with its `src/worker.js` entrypoint first. Keep existing Core variables and
  bindings. Check the private entrypoint is available before updating the admin Worker.
- Keep `ADMIN_INGRESS` for existing privileged APIs and non-login flows. Set the HTTPS
  `ADMIN_SITE_ORIGIN`, `ADMIN_AUTH_SERVICE` and `ADMIN_RATE_LIMITER` for sign-in. Retain
  `ADMIN_LOG_URL` and the scoped `LOG_WRITER_TOKEN` for diagnostic samples. With a partial
  login binding configuration requests fail closed. There is no retry via a different
  upstream after a failed sign-in. Do not copy user session secrets into the edge.
- After successful password, email or SMS verification, management sign-in accepts
  only an existing active administrator. Never provision a new user, produce pending
  binding invitations, backfill profile fields or grant consumer registration credits
  on this path. Rate limits and one-time code consumption still apply. The caller cannot
  change the policy using request headers or body fields. Ordinary site registration
  and verified phone binding remain on the business service.
- On rollback restore the previous admin Worker **before** removing the Core entrypoint.
  Keep account records, refresh sessions, billing, queues and databases untouched.
- Smoke-check `/api/auth/me` and `/api/auth/sms/config` on the production management site:
  `X-Admin-Auth-Route: private-v1` distinguishes the new path. An anonymous `/me` must never
  report a user. A non-admin must not receive a login or refresh session via this entrypoint.
  Only an authorized operator may validate a real login, MFA, revocation and admin actions.

This separates transport and admin role enforcement, not identity storage or signing keys.
Core still owns the identities and revocation data. An independent issuer requires approved
MFA identities, recovery procedures and a verified sign-in bridge for privileged operations.
Do not disable the old account or substitute ordinary user identity for an administrator.
