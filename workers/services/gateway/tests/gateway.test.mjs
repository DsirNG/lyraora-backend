import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import gatewayWorker from "../.test-build/index.js";

import { refreshGatewayDynamicConfig } from "../.test-build/cluster-control.js";
let managedRateLimit = false;
const secret = "gateway-local-test-secret-with-at-least-32-bytes";

test("web search settings routes require ADMIN and forward to Agent rather than Core", async () => {
  const forwarded = [];
  await withFetch(async (input, init) => {
    const request = asRequest(input, init);
    if (new URL(request.url).pathname === "/internal/agent/auth/resolve") return authResolverResponse(17);
    forwarded.push(request);
    return Response.json({ code: 200, message: "success", data: { enabled: false } });
  }, async () => {
    for (const [method, suffix] of [["GET", ""], ["PUT", ""], ["POST", "/test"]]) {
      const url = `https://gateway.example/api/admin/agent-web-search${suffix}`;
      assert.equal((await gatewayWorker.fetch(new Request(url, { method }), environment())).status, 401);
      assert.equal((await gatewayWorker.fetch(new Request(url, { method, headers: { authorization: `Bearer ${signToken()}` } }), environment())).status, 403);
      const response = await gatewayWorker.fetch(new Request(url, { method, headers: { authorization: `Bearer ${signToken({ role: "ADMIN" })}` } }), environment());
      assert.equal(response.status, 200);
      assert.equal(new URL(forwarded.at(-1).url).origin, "https://agent.example");
    }
    assert.equal(forwarded.length, 3);
  });
});

test("CSDN connection test rejects anonymous callers and forwards the resolved owner only", async () => {
  let forwarded;
  await withFetch(async (input, init) => {
    const request = asRequest(input, init);
    if (new URL(request.url).pathname === "/internal/agent/auth/resolve") return authResolverResponse(17);
    forwarded = request;
    return Response.json({ code: 200, data: { username: "alice" } });
  }, async () => {
    const url = "https://gateway.example/api/publishing/csdn/connection/test";
    const anonymous = await gatewayWorker.fetch(new Request(url, { method: "POST", headers: { "x-user-id": "999" } }), environment());
    assert.equal(anonymous.status, 401);
    assert.equal(forwarded, undefined);
    const authorized = await gatewayWorker.fetch(new Request(url, { method: "POST",
      headers: { authorization: `Bearer ${signToken()}`, "x-user-id": "999" } }), environment());
    assert.equal(authorized.status, 200);
    assert.equal(new URL(forwarded.url).origin, "https://integration.example");
    assert.equal(forwarded.headers.get("x-user-id"), "17");
  });
});

function encode(value) {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function signToken({ subject = 17, role = "USER" } = {}) {
  const header = encode({ alg: "HS256", typ: "JWT" });
  const payload = encode({
    sub: String(subject),
    exp: Math.floor(Date.now() / 1000) + 600,
    type: "access",
    role,
    jti: "jwt-id-17",
    sid: "session-17",
  });
  const message = `${header}.${payload}`;
  const signature = createHmac("sha256", secret).update(message).digest("base64url");
  return `${message}.${signature}`;
}

function environment() {
  return {
    JWT_SECRET: secret,
    CORS_ALLOWED_ORIGINS: "https://app.example",
    CORE_SERVICE_URL: "https://core.example",
    CORE_SERVICE_TOKEN: "core-internal-secret",
    AGENT_SERVICE_URL: "https://agent.example",
    AGENT_SERVICE_TOKEN: "agent-internal-secret",
    PLATFORM_INTEGRATION_SERVICE_URL: "https://integration.example",
    PLATFORM_INTEGRATION_SERVICE_TOKEN: "integration-internal-secret",
    CONTENT_AUTOMATION_SERVICE_URL: "https://content.example",
    CONTENT_AUTOMATION_SERVICE_TOKEN: "content-internal-secret",
    BLOGHTML_PREVIEW_SERVICE_URL: "https://preview.example",
    BLOGHTML_PREVIEW_SERVICE_TOKEN: "preview-internal-secret",
    KNOWLEDGE_SERVICE_URL: "https://knowledge.example",
    KNOWLEDGE_SERVICE_TOKEN: "knowledge-internal-secret",
    PAYMENT_SERVICE_URL: "https://payment.example",
    PAYMENT_SERVICE_TOKEN: "payment-internal-secret",
  };
}

async function withFetch(mockFetch, action) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    if (new URL(input instanceof Request ? input.url : String(input)).pathname === "/internal/admin/cluster-settings/gateway") {
      return Promise.resolve(Response.json({ code: 200, data: { revision: 1, values: {
        CORS_ALLOWED_ORIGINS: "https://app.example", GATEWAY_RATE_LIMIT_ENABLED: String(managedRateLimit),
      } } }));
    }
    return mockFetch(input, init);
  };
  try {
    await refreshGatewayDynamicConfig(environment());
    return await action();
  } finally {
    globalThis.fetch = originalFetch;
  }
}

function asRequest(input, init) {
  return input instanceof Request ? input : new Request(input, init);
}

function authResolverResponse(userId = 17) {
  return new Response(JSON.stringify({ userId }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

test("public routes strip forged identity and propagate safe correlation and CORS headers", async () => {
  let forwarded;
  await withFetch(async (input) => {
    forwarded = input;
    return new Response("ok", { status: 200 });
  }, async () => {
    const request = new Request("https://gateway.example/api/blog/posts", {
      headers: {
        origin: "https://app.example",
        "x-user-id": "999",
        "x-user-role": "ADMIN",
        "x-dinqor-authenticated-user-id": "999",
        "x-auth-jti": "forged",
        "x-dinqor-service-token": "forged",
        "x-forwarded-for": "203.0.113.8",
        "x-trace-id": "trace-safe.1",
      },
    });
    const response = await gatewayWorker.fetch(request, environment());

    assert.equal(response.status, 200);
    assert.equal(forwarded.url, "https://content.example/api/blog/posts");
    assert.equal(forwarded.headers.get("x-user-id"), null);
    assert.equal(forwarded.headers.get("x-user-role"), null);
    assert.equal(forwarded.headers.get("x-dinqor-authenticated-user-id"), null);
    assert.equal(forwarded.headers.get("x-auth-jti"), null);
    assert.equal(forwarded.headers.get("x-forwarded-for"), null);
    assert.equal(forwarded.headers.get("x-dinqor-service-token"), "content-internal-secret");
    assert.equal(forwarded.headers.get("x-trace-id"), "trace-safe.1");
    assert.match(forwarded.headers.get("x-request-id"), /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/);
    assert.equal(response.headers.get("x-trace-id"), "trace-safe.1");
    assert.equal(response.headers.get("access-control-allow-origin"), "https://app.example");
    assert.equal(response.headers.get("access-control-allow-credentials"), "true");
  });
});

test("same-account service bindings forward Gateway requests with the internal service token", async () => {
  let forwarded;
  const env = {
    ...environment(),
    CORE_SERVICE: {
      async fetch(request) {
        forwarded = request;
        return new Response(JSON.stringify({ code: 200, message: "success", data: false }), {
          headers: { "content-type": "application/json" },
        });
      },
    },
  };

  const response = await gatewayWorker.fetch(
    new Request("https://gateway.example/api/auth/validate"),
    env,
  );

  assert.equal(response.status, 200);
  assert.equal(forwarded.url, "https://core.example/api/auth/validate");
  assert.equal(forwarded.headers.get("x-dinqor-service-token"), "core-internal-secret");
  assert.deepEqual(await response.json(), { code: 200, message: "操作成功", data: false });
});

test("Core routes delegate active-session validation to Core instead of resolving twice", async () => {
  const token = signToken();
  let forwarded;
  await withFetch(async (input, init) => {
    forwarded = asRequest(input, init);
    return new Response("ok");
  }, async () => {
    const response = await gatewayWorker.fetch(
      new Request("https://gateway.example/api/recitations/materials?page=1", {
        headers: { authorization: `Bearer ${token}`, "x-user-id": "999" },
      }),
      environment(),
    );

    assert.equal(response.status, 200);
    assert.equal(forwarded.url, "https://core.example/api/recitations/materials?page=1");
    assert.equal(forwarded.headers.get("x-dinqor-service-token"), "core-internal-secret");
    assert.equal(forwarded.headers.get("x-user-id"), null);
    assert.equal(forwarded.headers.get("x-dinqor-authenticated-user-id"), null);
  });
});

test("anonymous model exports are rejected before dispatch", async () => {
  const request = new Request("https://gateway.example/api/agent/models/export", {method:"POST",body:"{}"});
  assert.equal((await gatewayWorker.fetch(request,environment())).status,401);
});

test("post like counts are public but only authenticated readers can change them", async () => {
  let calls = 0;
  await withFetch(async request => {
    calls++;
    assert.equal(request.url, "https://content.example/api/blog/posts/12/like");
    assert.equal(request.headers.get("x-user-id"), null);
    return Response.json({count: 0});
  }, async () => {
    for (const method of ["GET", "PUT", "DELETE"]) {
      const response = await gatewayWorker.fetch(new Request("https://gateway.example/api/blog/posts/12/like", {
        method, headers: { "x-user-id": "42" },
      }), environment());
      assert.equal(response.status, method === "GET" ? 200 : 401);
    }
    assert.equal(calls, 1);
  });
});

test("private writes reject anonymous requests before reaching a service", async () => {
  let upstreamCalled = false;
  await withFetch(async () => {
    upstreamCalled = true;
    return new Response("unexpected");
  }, async () => {
    const response = await gatewayWorker.fetch(
      new Request("https://gateway.example/api/blog/posts", { method: "POST" }),
      environment(),
    );
    assert.equal(response.status, 401);
    assert.deepEqual(await response.json(), {
      code: 401,
      message: "未登录或登录已过期",
      data: null,
    });
    assert.equal(upstreamCalled, false);
  });
});

test("MCP OAuth client management resolves the Lyraora user session", async () => {
  const token = signToken();
  let forwarded;
  let upstreamCalled = false;
  await withFetch(async (input, init) => {
    const request = asRequest(input, init);
    if (request.url === "https://core.example/internal/agent/auth/resolve") {
      return authResolverResponse();
    }
    upstreamCalled = true;
    forwarded = request;
    return new Response("[]");
  }, async () => {
    const anonymous = await gatewayWorker.fetch(
      new Request("https://gateway.example/api/mcp/oauth/clients"),
      environment(),
    );
    assert.equal(anonymous.status, 401);
    assert.equal(upstreamCalled, false);

    const authenticated = await gatewayWorker.fetch(
      new Request("https://gateway.example/api/mcp/oauth/clients", {
        headers: { authorization: `Bearer ${token}` },
      }),
      environment(),
    );
    assert.equal(authenticated.status, 200);
    assert.equal(forwarded.url, "https://integration.example/api/mcp/oauth/clients");
    assert.equal(forwarded.headers.get("x-user-id"), "17");
    assert.equal(forwarded.headers.get("x-dinqor-authenticated-user-id"), "17");
    assert.equal(forwarded.headers.get("x-dinqor-service-token"), "integration-internal-secret");
  });
});

test("MCP transport and OAuth protocol endpoints keep their independent authentication", async () => {
  const forwarded = [];
  await withFetch(async (input, init) => {
    forwarded.push(asRequest(input, init));
    return new Response("accepted");
  }, async () => {
    const transport = await gatewayWorker.fetch(
      new Request("https://gateway.example/api/mcp/csdn", {
        method: "POST",
        headers: { authorization: "Bearer mcp-oauth-access-token" },
        body: "{}",
      }),
      environment(),
    );
    assert.equal(transport.status, 200);
    assert.equal(forwarded.at(-1).headers.get("x-user-id"), null);
    assert.equal(forwarded.at(-1).headers.get("authorization"), "Bearer mcp-oauth-access-token");

    for (const path of ["/api/mcp/oauth/register", "/api/mcp/oauth/token", "/api/mcp/oauth/revoke"]) {
      const response = await gatewayWorker.fetch(
        new Request(`https://gateway.example${path}`, { method: "POST", body: "{}" }),
        environment(),
      );
      assert.equal(response.status, 200);
      assert.equal(forwarded.at(-1).url, `https://integration.example${path}`);
      assert.equal(forwarded.at(-1).headers.get("x-user-id"), null);
    }
  });
});

test("authenticated private requests resolve active identity and replace forged headers", async () => {
  const token = signToken();
  const calls = [];
  await withFetch(async (input, init) => {
    const request = asRequest(input, init);
    calls.push(request);
    if (request.url === "https://core.example/internal/agent/auth/resolve") {
      assert.equal(request.headers.get("x-dinqor-service-token"), "core-internal-secret");
      assert.deepEqual(await request.json(), { accessToken: token });
      return authResolverResponse();
    }
    return new Response("created", { status: 201 });
  }, async () => {
    const request = new Request("https://gateway.example/api/blog/posts", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "x-user-id": "999",
        "x-user-role": "ADMIN",
        "x-dinqor-authenticated-user-id": "999",
        "x-auth-jti": "forged",
      },
      body: "{}",
    });
    const response = await gatewayWorker.fetch(request, environment());

    assert.equal(response.status, 201);
    assert.equal(calls.length, 2);
    const forwarded = calls[1];
    assert.equal(forwarded.headers.get("x-user-id"), "17");
    assert.equal(forwarded.headers.get("x-dinqor-authenticated-user-id"), "17");
    assert.equal(forwarded.headers.get("x-user-role"), "USER");
    assert.equal(forwarded.headers.get("x-auth-jti"), "jwt-id-17");
    assert.equal(forwarded.headers.get("x-auth-sid"), "session-17");
    assert.equal(forwarded.headers.get("x-dinqor-service-token"), "content-internal-secret");
  });
});

test("admin routes reject authenticated non-admin users", async () => {
  const token = signToken({ role: "USER" });
  let upstreamCalled = false;
  await withFetch(async (input, init) => {
    const request = asRequest(input, init);
    if (request.url === "https://core.example/internal/agent/auth/resolve") {
      return authResolverResponse();
    }
    upstreamCalled = true;
    return new Response("unexpected");
  }, async () => {
    const response = await gatewayWorker.fetch(
      new Request("https://gateway.example/api/admin/users", {
        headers: { authorization: `Bearer ${token}` },
      }),
      environment(),
    );
    assert.equal(response.status, 403);
    assert.equal(upstreamCalled, false);
  });
});

test("websocket policy accepts a query token and retains it for the upstream handshake", async () => {
  const token = signToken();
  let forwarded;
  await withFetch(async (input, init) => {
    const request = asRequest(input, init);
    if (request.url === "https://core.example/internal/agent/auth/resolve") {
      return authResolverResponse();
    }
    forwarded = request;
    return new Response("handshake accepted");
  }, async () => {
    const response = await gatewayWorker.fetch(
      new Request(`https://gateway.example/ws/agent?token=${encodeURIComponent(token)}`),
      environment(),
    );
    assert.equal(response.status, 200);
    assert.equal(forwarded.url, `https://agent.example/ws/agent?token=${encodeURIComponent(token)}`);
    assert.equal(forwarded.headers.get("x-user-id"), "17");
    assert.equal(forwarded.headers.get("x-dinqor-service-token"), "agent-internal-secret");
  });
});

test("CORS preflight is answered at the Gateway and disallowed origins are rejected", async () => {
  let upstreamCalled = false;
  await withFetch(async () => {
    upstreamCalled = true;
    return new Response("unexpected");
  }, async () => {
    const preflight = await gatewayWorker.fetch(
      new Request("https://gateway.example/api/blog/posts", {
        method: "OPTIONS",
        headers: {
          origin: "https://app.example",
          "access-control-request-method": "POST",
          "access-control-request-headers": "authorization,content-type",
        },
      }),
      environment(),
    );
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get("access-control-allow-methods"), "GET, POST, PUT, PATCH, DELETE, OPTIONS");
    assert.equal(preflight.headers.get("access-control-allow-headers"), "authorization,content-type");
    assert.equal(preflight.headers.get("access-control-max-age"), "86400");

    const rejected = await gatewayWorker.fetch(
      new Request("https://gateway.example/api/blog/posts", {
        headers: { origin: "https://attacker.example" },
      }),
      environment(),
    );
    assert.equal(rejected.status, 403);
    assert.equal(upstreamCalled, false);
  });
});

test("browser-extension CORS is limited to the one-use authorization completion route", async () => {
  const extensionOrigin = `chrome-extension://${"a".repeat(32)}`;
  const taskId = "123e4567-e89b-42d3-a456-426614174000";
  const completionPath = `/api/publishing/csdn/authorization/extension/${taskId}/complete`;
  let forwarded;

  await withFetch(async (input, init) => {
    forwarded = asRequest(input, init);
    return new Response("accepted");
  }, async () => {
    const preflight = await gatewayWorker.fetch(
      new Request(`https://gateway.example${completionPath}`, {
        method: "OPTIONS",
        headers: {
          origin: extensionOrigin,
          "access-control-request-method": "POST",
          "access-control-request-headers": "authorization,content-type",
        },
      }),
      environment(),
    );
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get("access-control-allow-origin"), extensionOrigin);

    const additionalPlatformPreflight = await gatewayWorker.fetch(
      new Request(`https://gateway.example/api/publishing/zhihu/authorization/extension/${taskId}/complete`, {
        method: "OPTIONS",
        headers: {
          origin: extensionOrigin,
          "access-control-request-method": "POST",
          "access-control-request-headers": "authorization,content-type",
        },
      }),
      environment(),
    );
    assert.equal(additionalPlatformPreflight.status, 204);
    assert.equal(additionalPlatformPreflight.headers.get("access-control-allow-origin"), extensionOrigin);

    const completion = await gatewayWorker.fetch(
      new Request(`https://gateway.example${completionPath}`, {
        method: "POST",
        headers: {
          origin: extensionOrigin,
          authorization: `Bearer ${"a".repeat(43)}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ credential: { cookie: "sessionid=secret" } }),
      }),
      environment(),
    );
    assert.equal(completion.status, 200);
    assert.equal(completion.headers.get("access-control-allow-origin"), extensionOrigin);
    assert.equal(forwarded.url, `https://integration.example${completionPath}`);

    const cancel = await gatewayWorker.fetch(
      new Request(`https://gateway.example/api/publishing/csdn/authorization/extension/${taskId}/cancel`, {
        method: "POST",
        headers: { origin: extensionOrigin, "content-type": "application/json" },
        body: "{}",
      }),
      environment(),
    );
    assert.equal(cancel.status, 403);
  });
});

test("optional public writes continue anonymously when the bearer token is invalid", async () => {
  let forwarded;
  await withFetch(async (input) => {
    forwarded = input;
    return new Response("counted", { status: 200 });
  }, async () => {
    const response = await gatewayWorker.fetch(
      new Request("https://gateway.example/api/blog/posts/81/view", {
        method: "POST",
        headers: {
          authorization: "Bearer invalid-token",
          "x-user-id": "999",
        },
      }),
      environment(),
    );
    assert.equal(response.status, 200);
    assert.equal(forwarded.headers.get("x-user-id"), null);
    assert.equal(forwarded.headers.get("authorization"), "Bearer invalid-token");
  });
});

test("coarse rate limiting keys requests by route and authenticated user or edge IP", async () => {
  let rateKey;
  let upstreamCalled = false;
  managedRateLimit = true;
  const env = {
    ...environment(),
    GATEWAY_RATE_LIMIT_ENABLED: "true",
    GATEWAY_RATE_LIMITER: {
      async limit({ key }) {
        rateKey = key;
        return { success: false };
      },
    },
  };
  await withFetch(async () => {
    upstreamCalled = true;
    return new Response("unexpected");
  }, async () => {
    const response = await gatewayWorker.fetch(
      new Request("https://gateway.example/api/auth/login", {
        method: "POST",
        headers: { "cf-connecting-ip": "198.51.100.25" },
        body: "{}",
      }),
      env,
    );
    assert.equal(response.status, 429);
    assert.equal(response.headers.get("retry-after"), "60");
    assert.equal(rateKey, "core:POST:/api/auth/login:198.51.100.25");
    assert.equal(upstreamCalled, false);
  });
  managedRateLimit = false;
});

test("public media rate limit buckets are per image, not shared across the wildcard route", async () => {
  const keys = [];
  managedRateLimit = true;
  const env = {
    ...environment(),
    GATEWAY_RATE_LIMIT_ENABLED: "true",
    GATEWAY_RATE_LIMITER: { async limit({ key }) { keys.push(key); return { success: true }; } },
  };
  const paths = [
    "/api/public/blog/media/3/2026/11/f12134ac-8e69-4b08-ae6a-20694f896466.png",
    "/api/public/blog/media/3/2026/11/a12134ac-8e69-4b08-ae6a-20694f896467.png",
  ];
  await withFetch(async () => new Response(new Uint8Array([137, 80, 78, 71]), { headers: { "content-type": "image/png" } }), async () => {
    for (const path of paths) {
      const response = await gatewayWorker.fetch(
        new Request("https://api.example" + path, { headers: { "cf-connecting-ip": "198.51.100.25" } }), env);
      assert.equal(response.status, 200);
    }
  });
  managedRateLimit = false;
  assert.equal(keys.length, 2);
  assert.notEqual(keys[0], keys[1]);
  assert.ok(keys[0].endsWith(paths[0] + ":198.51.100.25"));
});

test("Swagger UI and OpenAPI docs are public and generated from the Gateway route manifest", async () => {
  const ui = await gatewayWorker.fetch(
    new Request("https://gateway.example/swagger-ui/index.html"),
    environment(),
  );
  assert.equal(ui.status, 200);
  assert.match(ui.headers.get("content-type"), /text\/html/);
  assert.match(await ui.text(), /\/v3\/api-docs/);

  const response = await gatewayWorker.fetch(
    new Request("https://gateway.example/v3/api-docs"),
    environment(),
  );
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /application\/json/);
  const spec = await response.json();
  assert.equal(spec.openapi, "3.0.3");
  assert.ok(spec.paths["/api/notifications/events"].get);
  assert.ok(spec.paths["/api/notifications"].get);
  assert.ok(Object.keys(spec.paths).length > 100);
  assert.equal(JSON.stringify(spec).includes("/internal/"), false);
});

test("gateway exposes safe request duration diagnostics", async () => {
  const response = await gatewayWorker.fetch(new Request("https://gateway.example/healthz"), environment());
  assert.equal(response.status, 200);
  assert.match(response.headers.get("server-timing"), /gateway;dur=\d+(?:\.\d+)?/);
  assert.equal(response.headers.get("server-timing").includes(secret), false);
});


test("custom domain public media forwards anonymous GET and keeps image bytes intact", async () => {
  const path = "/api/public/blog/media/3/2026/11/f12134ac-8e69-4b08-ae6a-20694f896466.png";
  let calls = 0;
  await withFetch(async (input, init) => {
    const request = asRequest(input, init);
    calls++;
    assert.equal(request.url, "https://content.example" + path);
    assert.equal(request.headers.get("x-user-id"), null);
    return new Response(new Uint8Array([137, 80, 78, 71]), { headers: { "content-type": "image/png" } });
  }, async () => {
    const response = await gatewayWorker.fetch(new Request("https://api.example" + path), environment());
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "image/png");
    assert.deepEqual([...new Uint8Array(await response.arrayBuffer())], [137, 80, 78, 71]);
  });
  assert.equal(calls, 1);
});

test("virtual order list and refund reads/writes require identity and forward only verified owner",async()=>{
 const paths=[['GET','/api/virtual-pay/orders'],['GET','/api/virtual-pay/orders/order1234/refund-quote'],['GET','/api/virtual-pay/orders/order1234/refund-status'],['POST','/api/virtual-pay/orders/order1234/refund']];
 for(const [method,path] of paths) {
  let forwarded;
  await withFetch(async(input,init)=>{
   const request=asRequest(input,init);
   if(new URL(request.url).pathname==='/internal/agent/auth/resolve')return authResolverResponse(17);
   forwarded=request;return Response.json({code:200,data:{}});
  },async()=>{
   const url='https://gateway.example'+path;
   assert.equal((await gatewayWorker.fetch(new Request(url,{method,headers:{'x-user-id':'999'}}),environment())).status,401);
   assert.equal(forwarded,undefined);
   assert.equal((await gatewayWorker.fetch(new Request(url,{method,headers:{authorization:`Bearer ${signToken()}`,'x-user-id':'999'}}),environment())).status,200);
   assert.equal(new URL(forwarded.url).origin,'https://payment.example');assert.equal(forwarded.headers.get('x-user-id'),'17');
  });
 }
});

test("internal immediate-email sending is never exposed through the public Gateway", async () => {
  const response = await gatewayWorker.fetch(new Request(
    "https://gateway.example/internal/content-automation/mail/send", {
      method: "POST", headers: { authorization: "Bearer " + signToken(), "x-user-id": "17" },
      body: JSON.stringify({ recipientEmail: "owner@example.test" }),
    }), environment());
  assert.equal(response.status, 404);
});


test("operations, quota and mail routes require admin and route to the owning service", async () => {
  const routes = [
    ["GET", "/runtime-settings/core", "core"],
    ["GET", "/settings/core/billing", "core"],
    ["PUT", "/settings/core/billing", "core"],
    ["GET", "/settings/shared/storage", "core"],
    ["PUT", "/settings/shared/mail", "core"],
    ["GET", "/settings/agent/models", "agent"],
    ["PUT", "/settings/agent/search", "agent"],
    ["PUT", "/settings/payment/payment", "payment"],
    ["PUT", "/settings/platform-integration/platform", "integration"],
    ["GET", "/settings/content-automation/mail", "content"],
    ["PUT", "/runtime-settings/core", "core"],
    ["GET", "/runtime-settings/agent", "agent"],
    ["PUT", "/runtime-settings/agent", "agent"],
    ["GET", "/runtime-settings/payment", "payment"],
    ["PUT", "/runtime-settings/payment", "payment"],
    ["GET", "/runtime-settings/content-automation", "content"],
    ["PUT", "/runtime-settings/content-automation", "content"],
    ["GET", "/runtime-settings/platform-integration", "integration"],
    ["PUT", "/runtime-settings/platform-integration", "integration"],
    ["GET", "/operations/overview", "core"],
    ["GET", "/operations/ledger", "core"],
    ["GET", "/users/2/overview", "core"],
    ["POST", "/users/2/points-grants", "core"],
    ["GET", "/operations/agent", "agent"],
    ["GET", "/agent-conversations?userId=2&status=failed&keyword=Support&page=2&size=25", "agent"],
    ["GET", "/agent-conversations/275", "agent"],
    ["GET", "/operations/payment", "payment"],
    ["GET", "/operations/content", "content"],
    ["GET", "/mail", "integration"],
    ["PUT", "/mail", "integration"],
    ["GET", "/mail/logs", "integration"],
  ];
  const forwarded = [];
  await withFetch(
    async (input, init) => {
      const req = asRequest(input, init);
      if (new URL(req.url).pathname === "/internal/agent/auth/resolve")
        return authResolverResponse(17);
      forwarded.push(req);
      return Response.json({ code: 200, message: "success", data: {} });
    },
    async () => {
      for (const [method, path, owner] of routes) {
        const url = "https://gateway.example/api/admin" + path;
        assert.equal(
          (
            await gatewayWorker.fetch(
              new Request(url, {
                method,
                headers: { "x-user-id": "1", "x-user-role": "ADMIN" },
              }),
              environment(),
            )
          ).status,
          401,
        );
        assert.equal(
          (
            await gatewayWorker.fetch(
              new Request(url, {
                method,
                headers: { authorization: `Bearer ${signToken()}` },
              }),
              environment(),
            )
          ).status,
          403,
        );
        const res = await gatewayWorker.fetch(
          new Request(url, {
            method,
            headers: {
              authorization: `Bearer ${signToken({ role: "ADMIN" })}`,
              "x-user-id": "999",
              "x-user-role": "USER",
            },
          }),
          environment(),
        );
        assert.equal(res.status, 200);
        assert.equal(new URL(forwarded.at(-1).url).search, new URL(url).search);
        assert.equal(
          new URL(forwarded.at(-1).url).origin,
          `https://${owner}.example`,
        );
        assert.equal(
          forwarded.at(-1).headers.get("x-user-id"),
          owner === "core" ? null : "17",
        );
        assert.equal(
          forwarded.at(-1).headers.get("x-user-role"),
          owner === "core" ? null : "ADMIN",
        );
      }
    },
  );
});

test("double-wildcard routes match single-character IDs and multi-segment paths", async () => {
  const cases = [
    ["GET", "/api/blog-plan-series/1"],
    ["PATCH", "/api/blog-plan-series/1"],
    ["POST", "/api/blog-plan-series/12/activate"],
    ["PATCH", "/api/blog-plan-series/12/status"],
  ];
  for (const [method, path] of cases) {
    let forwarded;
    await withFetch(
      async (input, init) => {
        const request = asRequest(input, init);
        if (new URL(request.url).pathname === "/internal/agent/auth/resolve") {
          return authResolverResponse(17);
        }
        forwarded = request;
        return Response.json({ code: 200, message: "success", data: {} });
      },
      async () => {
        const url = "https://gateway.example" + path;
        const unauth = await gatewayWorker.fetch(
          new Request(url, { method }),
          environment(),
        );
        assert.equal(unauth.status, 401);
        assert.equal(forwarded, undefined);

        const authed = await gatewayWorker.fetch(
          new Request(url, {
            method,
            headers: { authorization: `Bearer ${signToken()}` },
          }),
          environment(),
        );
        assert.equal(authed.status, 200);
        assert.equal(new URL(forwarded.url).origin, "https://content.example");
        assert.equal(new URL(forwarded.url).pathname, path);
        assert.equal(forwarded.headers.get("x-user-id"), "17");
      },
    );
  }
});


test("attachment byte downloads require a verified owner and retain binary responses and CORS", async () => {
  let forwarded;
  await withFetch(async (input, init) => {
    const request = asRequest(input, init);
    if (new URL(request.url).pathname === "/internal/agent/auth/resolve") return authResolverResponse(17);
    forwarded = request;
    return new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "application/octet-stream", "cache-control": "private, no-store" } });
  }, async () => {
    const url = "https://gateway.example/api/agent/conversations/attachments/8/content";
    assert.equal((await gatewayWorker.fetch(new Request(url), environment())).status, 401);
    assert.equal(forwarded, undefined);
    const response = await gatewayWorker.fetch(new Request(url, { headers: {
      authorization: `Bearer ${signToken()}`, "x-user-id": "999", origin: "https://app.example",
    } }), environment());
    assert.equal(response.status, 200);
    assert.equal(new URL(forwarded.url).origin, "https://agent.example");
    assert.equal(forwarded.headers.get("x-user-id"), "17");
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    assert.equal(response.headers.get("access-control-allow-origin"), "https://app.example");
    assert.deepEqual([...new Uint8Array(await response.arrayBuffer())], [1, 2, 3]);
  });
});

test("authenticator routes reject anonymous access and forward authenticated requests to Core", async () => {
  const routes = [
    ["GET", "/api/profile/task-email"],
    ["POST", "/api/profile/task-email"],
    ["GET", "/api/authenticator/accounts"],
    ["POST", "/api/authenticator/accounts"],
    ["POST", "/api/authenticator/accounts/import"],
    ["PUT", "/api/authenticator/accounts/abcdef0123456789"],
    ["DELETE", "/api/authenticator/accounts/abcdef0123456789"],
    ["POST", "/api/authenticator/accounts/abcdef0123456789/export"],
  ];
  for (const [method, path] of routes) {
    let forwarded;
    await withFetch(async (input, init) => {
      forwarded = asRequest(input, init);
      return Response.json({ code: 200, message: "success", data: {} }, { headers: { "cache-control": "no-store" } });
    }, async () => {
      const url = `https://gateway.example${path}`;
      assert.equal((await gatewayWorker.fetch(new Request(url, { method }), environment())).status, 401);
      assert.equal(forwarded, undefined);
      const authed = await gatewayWorker.fetch(new Request(url, {
        method,
        headers: { authorization: `Bearer ${signToken()}`, "x-user-id": "999" },
      }), environment());
      assert.equal(authed.status, 200);
      assert.equal(new URL(forwarded.url).origin, "https://core.example");
      assert.equal(new URL(forwarded.url).pathname, path);
      assert.equal(forwarded.headers.get("x-user-id"), null);
      assert.match(forwarded.headers.get("authorization"), /^Bearer /);
    });
  }
});

test('public blog GET uses edge cache by language and bypasses auth and miniapp clients', async () => {
  const store = new Map();
  const originalCaches = globalThis.caches;
  const mockCache = {
    async match(req) {
      const hit = store.get(req.url);
      return hit ? hit.clone() : undefined;
    },
    async put(req, res) {
      store.set(req.url, res.clone());
    },
  };
  Object.defineProperty(globalThis, "caches", { configurable: true, value: { default: mockCache } });
  let upstreamCalls = 0;
  try {
    await withFetch(async (input, init) => {
      const req = asRequest(input, init);
      if (req.url.startsWith("https://content.example/")) {
        upstreamCalls += 1;
      }
      return new Response(JSON.stringify({ code: 200, message: "success", data: { call: upstreamCalls } }), {
        headers: { "content-type": "application/json; charset=utf-8" },
      });
    }, async () => {
      const env = environment();
      const ctx = { waitUntil(p) { return p; } };
      const r1 = await gatewayWorker.fetch(
        new Request("https://api.example/api/blog/posts?size=5&page=1", {
          headers: { origin: "https://app.example", "accept-language": "zh-CN" },
        }),
        env,
        ctx,
      );
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(r1.status, 200);
      assert.equal(r1.headers.get("x-edge-cache"), "MISS");
      assert.equal(r1.headers.get("access-control-allow-origin"), "https://app.example");
      assert.equal(upstreamCalls, 1);

      // Reordered query params with same language must HIT cache and must not leak caller CORS headers.
      const r2 = await gatewayWorker.fetch(
        new Request("https://api.example/api/blog/posts?page=1&size=5", {
          headers: { "accept-language": "zh-CN" },
        }),
        env,
        ctx,
      );
      assert.equal(r2.status, 200);
      assert.equal(r2.headers.get("x-edge-cache"), "HIT");
      assert.equal(r2.headers.get("cache-control"), "public, max-age=30, s-maxage=60, stale-while-revalidate=120");
      assert.equal(r2.headers.get("access-control-allow-origin"), null);
      assert.equal((await r2.json()).data.call, 1);
      assert.equal(upstreamCalls, 1);

      // Different language uses a distinct cache entry.
      const r3 = await gatewayWorker.fetch(
        new Request("https://api.example/api/blog/posts?page=1&size=5", {
          headers: { "accept-language": "en" },
        }),
        env,
        ctx,
      );
      assert.equal(r3.headers.get("x-edge-cache"), "MISS");
      assert.equal(upstreamCalls, 2);

      // MiniProgram UA and Referer must bypass cache.
      await gatewayWorker.fetch(
        new Request("https://api.example/api/blog/posts?page=1&size=5", {
          headers: { "user-agent": "MicroMessenger miniProgram" },
        }),
        env,
        ctx,
      );
      await gatewayWorker.fetch(
        new Request("https://api.example/api/blog/posts?page=1&size=5", {
          headers: { referer: "https://servicewechat.com/wx123/0/page-frame.html" },
        }),
        env,
        ctx,
      );
      assert.equal(upstreamCalls, 4);

      // Authorization header must bypass cache.
      await gatewayWorker.fetch(
        new Request("https://api.example/api/blog/posts?page=1&size=5", {
          headers: { authorization: `Bearer ${signToken()}` },
        }),
        env,
        ctx,
      );
      assert.equal(upstreamCalls, 5);
    });
  } finally {
    if (originalCaches === undefined) delete globalThis.caches;
    else Object.defineProperty(globalThis, "caches", { configurable: true, value: originalCaches });
  }
});

test('public CORS media never redirects browser to OSS or sends service headers to storage', async()=>{
 const path='/api/public/blog/media/3/2026/11/f12134ac-8e69-4b08-ae6a-20694f896466.png';
 const origin='https://app.example';
 await withFetch(async(input,init)=>{
   const req=asRequest(input,init);
   if(req.url.startsWith('https://content.example/'))return Response.redirect('https://dinqor.oss-cn-beijing.aliyuncs.com/photos/agent/source.png',302);
   assert.equal(req.headers.get('x-dinqor-service-token'),null);assert.equal(req.headers.get('authorization'),null);
   return new Response('bytes',{headers:{'content-type':'image/png'}});
 },async()=>{
   const res=await gatewayWorker.fetch(new Request('https://api.example'+path,{headers:{origin,'sec-fetch-mode':'cors'}}),{...environment(),CORS_ALLOWED_ORIGINS:origin});
   assert.equal(res.status,200);assert.equal(res.headers.get('access-control-allow-origin'),origin);assert.equal(await res.text(),'bytes');
 });
});
