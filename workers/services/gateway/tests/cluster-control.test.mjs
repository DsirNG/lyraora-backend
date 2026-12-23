import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import {
  adminSuccess,
  deriveMasterSubkey,
  serviceDiagnosticsResponse,
  signClusterServiceToken,
  verifyClusterServiceToken,
  verifyServiceRequestToken,
} from "@dinqor/worker-runtime";
import {
  handleControlPlaneSettings,
  handleRuntimeSettings,
  resolveRuntimeSettings,
} from "@dinqor/worker-runtime/settings";
import { testD1 } from "../../../scripts/test-d1.mjs";
import gatewayWorker from "../.test-build/index.js";

const jwtSecret = "cluster-control-test-jwt-secret-with-32-bytes";
const masterKey = Buffer.alloc(32, 42).toString("base64");
const clusterSecret = "cluster-internal-secret-with-at-least-32-bytes";

function signJwt({ sub = 1, role = "ADMIN", ver = 0 } = {}) {
  const encode = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64url");
  const header = encode({ alg: "HS256", typ: "JWT" });
  const payload = encode({
    sub: String(sub),
    exp: Math.floor(Date.now() / 1000) + 600,
    type: "access",
    role,
    ver,
    jti: `jti-${sub}`,
  });
  const body = `${header}.${payload}`;
  const sig = createHmac("sha256", jwtSecret).update(body).digest("base64url");
  return `${body}.${sig}`;
}

test("HKDF master key derivation and audience-bound cluster tokens isolate services", async () => {
  const coreModelKey = await deriveMasterSubkey(masterKey, "core:model-provider:v1");
  const paymentKey = await deriveMasterSubkey(masterKey, "payment:settings:v1");
  assert.ok(coreModelKey);
  assert.ok(paymentKey);
  assert.notEqual(coreModelKey, paymentKey);
  assert.equal(Buffer.from(coreModelKey, "base64").byteLength, 32);

  const now = 1_800_000_000;
  const agentToken = await signClusterServiceToken(clusterSecret, "agent", now);
  assert.equal(await verifyClusterServiceToken(agentToken, clusterSecret, "agent", now + 60), true);
  assert.equal(await verifyClusterServiceToken(agentToken, clusterSecret, "payment", now + 60), false);
  assert.equal(await verifyClusterServiceToken(agentToken, clusterSecret, "agent", now + 301), false);
});

test("Gateway orchestrates shared config fan-out, live service topology, traffic metrics, and maintenance circuit breaker", async () => {
  const coreDb = testD1(new URL("../../core/migrations/", import.meta.url));
  const previewDb = testD1(new URL("../../bloghtml-preview/migrations/", import.meta.url));
  const smsDb = testD1(new URL("../../sms/migrations/", import.meta.url));
  try {
    const coreEnv = {
      DB: coreDb.binding,
      JWT_SECRET: jwtSecret,
      MASTER_ENCRYPTION_KEY: masterKey,
      CLUSTER_INTERNAL_SECRET: clusterSecret,
    };
    const previewEnv = {
      DB: previewDb.binding,
      MASTER_ENCRYPTION_KEY: masterKey,
      CLUSTER_INTERNAL_SECRET: clusterSecret,
    };
    const smsEnv = {
      DB: smsDb.binding,
      MASTER_ENCRYPTION_KEY: masterKey,
      CLUSTER_INTERNAL_SECRET: clusterSecret,
    };

    const ingestedBuckets = [];
    const ingestedErrors = [];
    const pendingTasks = [];
    const waitCtx = {
      waitUntil(promise) {
        pendingTasks.push(promise);
      },
    };

    const makeStubWorker = (name, workerEnv) => ({
      async fetch(req) {
        const received = req.headers.get("x-dinqor-service-token");
        if (!(await verifyServiceRequestToken(received, name, { CLUSTER_INTERNAL_SECRET: clusterSecret }))) {
          return Response.json({ code: 401, message: "Service authentication required", data: null }, { status: 401 });
        }
        const url = new URL(req.url);
        if (url.pathname === "/internal/admin/diagnostics") {
          return serviceDiagnosticsResponse(name, workerEnv ?? { MASTER_ENCRYPTION_KEY: masterKey, CLUSTER_INTERNAL_SECRET: clusterSecret });
        }
        if (workerEnv) {
          const rt = await handleRuntimeSettings(req, workerEnv, name);
          if (rt) return rt;
        }
        if (url.pathname === "/internal/admin/shared-runtime-settings") {
          return adminSuccess({ synced: true });
        }
        return adminSuccess({ ok: true });
      },
    });

    const adminToken = signJwt({ sub: 1, role: "ADMIN" });
    const userToken = signJwt({ sub: 2, role: "USER" });

    const coreBinding = {
      async fetch(req) {
        const received = req.headers.get("x-dinqor-service-token");
        if (!(await verifyServiceRequestToken(received, "core", coreEnv))) {
          return Response.json({ code: 401, message: "Service authentication required", data: null }, { status: 401 });
        }
        const url = new URL(req.url);
        if (url.pathname === "/internal/agent/auth/resolve") {
          const { accessToken } = await req.json();
          const role = accessToken.includes(Buffer.from('"ADMIN"').toString("base64url").slice(0, 4)) || accessToken === adminToken
            ? 1
            : 2;
          return Response.json({ userId: role });
        }
        if (url.pathname === "/internal/admin/diagnostics") {
          return serviceDiagnosticsResponse("core", coreEnv);
        }
        if (url.pathname === "/internal/admin/gateway-traffic/ingest") {
          const body = await req.json();
          ingestedBuckets.push(...(body.buckets ?? []));
          ingestedErrors.push(...(body.errors ?? []));
          return adminSuccess({ acceptedBuckets: body.buckets?.length ?? 0, acceptedErrors: body.errors?.length ?? 0 });
        }
        if (url.pathname === "/internal/admin/gateway-traffic/report") {
          const totalRequests = ingestedBuckets.reduce((s, b) => s + b.requests, 0);
          const status5xx = ingestedBuckets.reduce((s, b) => s + b.status5xx, 0);
          return adminSuccess({
            hours: 24,
            summary: { totalRequests, status2xx: totalRequests - status5xx, status4xx: 0, status5xx, errorRatePercent: 0, avgLatencyMs: 5, maxLatencyMs: 10 },
            byService: [],
            timeline: [],
            recentErrors: ingestedErrors,
          });
        }
        const authorizeCoreAdmin = async () => {
          const authHeader = req.headers.get("authorization") ?? "";
          if (authHeader === `Bearer ${adminToken}`) return 1;
          return Response.json({ code: 403, message: "无权访问", data: null }, { status: 403 });
        };
        const rt = await handleRuntimeSettings(req, coreEnv, "core", authorizeCoreAdmin);
        if (rt) return rt;
        const cp = await handleControlPlaneSettings(req, coreEnv, authorizeCoreAdmin);
        if (cp) return cp;
        return adminSuccess({ ok: true });
      },
    };

    const gatewayEnv = {
      JWT_SECRET: jwtSecret,
      CLUSTER_INTERNAL_SECRET: clusterSecret,
      CORS_ALLOWED_ORIGINS: "https://dinqor.cn",
      CORE_SERVICE_URL: "https://core.cluster.test",
      CORE_SERVICE: coreBinding,
      BLOGHTML_PREVIEW_SERVICE: makeStubWorker("bloghtml-preview", previewEnv),
      SMS_SERVICE: makeStubWorker("sms", smsEnv),
      AGENT_SERVICE: makeStubWorker("agent"),
      PAYMENT_SERVICE: makeStubWorker("payment"),
      PLATFORM_INTEGRATION_SERVICE: makeStubWorker("platform-integration"),
      CONTENT_AUTOMATION_SERVICE: makeStubWorker("content-automation"),
    };

    const adminAuth = { authorization: `Bearer ${adminToken}` };
    const userAuth = { authorization: `Bearer ${userToken}` };

    const saveSharedRes = await gatewayWorker.fetch(
      new Request("https://gateway.example/api/admin/settings/shared/storage", {
        method: "PUT",
        headers: { ...adminAuth, "content-type": "application/json" },
        body: JSON.stringify({
          revision: 0,
          values: {
            ALIYUN_OSS_BUCKET: "shared-prod-bucket",
            ALIYUN_OSS_ACCESS_KEY_SECRET: "super-secret-oss-key-9999",
          },
          reset: [],
        }),
      }),
      gatewayEnv,
      waitCtx,
    );
    assert.equal(saveSharedRes.status, 200);
    const saveSharedBody = await saveSharedRes.json();
    assert.equal(JSON.stringify(saveSharedBody).includes("super-secret-oss-key-9999"), false);
    assert.equal(JSON.stringify(saveSharedBody).includes("_fanoutValues"), false);
    assert.equal(saveSharedBody.data.syncResults["bloghtml-preview"], "ok");
    assert.equal(saveSharedBody.data.syncResults.core, "ok");

    const resolvedPreview = await resolveRuntimeSettings(previewEnv, "bloghtml-preview");
    assert.equal(resolvedPreview.ALIYUN_OSS_BUCKET, "shared-prod-bucket");
    assert.equal(resolvedPreview.ALIYUN_OSS_ACCESS_KEY_SECRET, "super-secret-oss-key-9999");

    const previewSettingsRes = await gatewayWorker.fetch(
      new Request("https://gateway.example/api/admin/settings/bloghtml-preview/storage", {
        headers: adminAuth,
      }),
      gatewayEnv,
      waitCtx,
    );
    assert.equal(previewSettingsRes.status, 200);
    const previewSettingsBody = await previewSettingsRes.json();
    const bucketField = previewSettingsBody.data.fields.find((f) => f.key === "ALIYUN_OSS_BUCKET");
    assert.equal(bucketField.value, "shared-prod-bucket");
    assert.equal(bucketField.source, "shared");

    const forbiddenTopology = await gatewayWorker.fetch(
      new Request("https://gateway.example/api/admin/services/topology", { headers: userAuth }),
      gatewayEnv,
      waitCtx,
    );
    assert.equal(forbiddenTopology.status, 403);

    const govRes = await gatewayWorker.fetch(
      new Request("https://gateway.example/api/admin/services/content-automation/governance", {
        method: "PUT",
        headers: { ...adminAuth, "content-type": "application/json" },
        body: JSON.stringify({
          maintenance: true,
          maintenanceMessage: "该服务当前处于维护模式，请稍后再试",
        }),
      }),
      gatewayEnv,
      waitCtx,
    );
    assert.equal(govRes.status, 200);

    const blockedPublic = await gatewayWorker.fetch(
      new Request("https://gateway.example/api/blog/posts", {
        headers: { "accept-language": "en" },
      }),
      gatewayEnv,
      waitCtx,
    );
    assert.equal(blockedPublic.status, 503);
    assert.equal(
      (await blockedPublic.json()).message,
      "This service is currently under maintenance. Please try again later",
    );

    const topologyRes = await gatewayWorker.fetch(
      new Request("https://gateway.example/api/admin/services/topology", { headers: adminAuth }),
      gatewayEnv,
      waitCtx,
    );
    assert.equal(topologyRes.status, 200);
    const topology = (await topologyRes.json()).data;
    assert.equal(topology.services.length, 12);
    const storage = topology.services.find((s) => s.name === "storage");
    assert.equal(storage?.kind, "external");
    assert.equal(storage?.health.status, "unknown");
    assert.ok(topology.services.some((s) => s.name === "document-converter" && s.kind === "external"));
    assert.ok(topology.services.some((s) => s.name === "code-sandbox" && s.kind === "external"));
    assert.equal(topology.summary.maintenanceServices, 1);
    const contentEntry = topology.services.find((s) => s.name === "content-automation");
    assert.equal(contentEntry.health.status, "maintenance");

    await Promise.allSettled(pendingTasks);
    const trafficRes = await gatewayWorker.fetch(
      new Request("https://gateway.example/api/admin/services/traffic?hours=24", { headers: adminAuth }),
      gatewayEnv,
      waitCtx,
    );
    assert.equal(trafficRes.status, 200);
    const traffic = (await trafficRes.json()).data;
    assert.ok(traffic.summary.totalRequests >= 2);
    assert.ok(traffic.recentErrors.some((e) => e.service === "content-automation" && e.reason === "maintenance"));

    const bootRes = await gatewayWorker.fetch(
      new Request("https://gateway.example/api/admin/services/bootstrap-config", {
        method: "POST",
        headers: adminAuth,
      }),
      gatewayEnv,
      waitCtx,
    );
    assert.equal(bootRes.status, 200);
    const bootData = (await bootRes.json()).data;
    assert.ok(bootData.gateway.revision >= 1);
    assert.ok(bootData.shared.revision >= 1);
    assert.equal(bootData.services.core.status, "ok");
    assert.equal(bootData.services["bloghtml-preview"].status, "ok");
    assert.equal(bootData.services.sms.status, "ok");

    const gatewayAllRes = await gatewayWorker.fetch(
      new Request("https://gateway.example/api/admin/settings/gateway/all", { headers: adminAuth }),
      gatewayEnv,
      waitCtx,
    );
    assert.equal(gatewayAllRes.status, 200, await gatewayAllRes.clone().text());
    const gatewayAll = (await gatewayAllRes.json()).data;
    const corsField = gatewayAll.fields.find((f) => f.key === "CORS_ALLOWED_ORIGINS");
    assert.ok(corsField?.value.includes("https://dinqor.cn"));
    assert.ok(corsField?.value.includes("https://xiaodongding.dpdns.org"));
  } finally {
    coreDb.close();
    previewDb.close();
    smsDb.close();
  }
});
