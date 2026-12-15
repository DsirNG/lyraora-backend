import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test, { afterEach, mock } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import agentWorker from "../.test-build/index.js";

const serviceToken = "agent-memory-service-test-token";
const coreServiceToken = "core-memory-service-test-token";
const jwtSecret = "agent-memory-test-jwt-secret-at-least-32-bytes";

afterEach(() => mock.restoreAll());

function encode(value) {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function signToken(sub = "42") {
  const header = encode({ alg: "HS256", typ: "JWT" });
  const payload = encode({ sub, exp: Math.floor(Date.now() / 1000) + 300, type: "access" });
  const content = `${header}.${payload}`;
  return `${content}.${createHmac("sha256", jwtSecret).update(content).digest("base64url")}`;
}

function mockCoreResolution(userId = 42) {
  mock.method(globalThis, "fetch", async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    assert.equal(request.url, "https://core.test/internal/agent/auth/resolve");
    assert.equal(request.headers.get("x-dinqor-service-token"), coreServiceToken);
    return Response.json({ userId });
  });
}

function makeEnvironment() {
  const sql = new DatabaseSync(":memory:");
  const directory = new URL("../migrations/", import.meta.url);
  for (const name of readdirSync(directory).filter((n) => n.endsWith(".sql")).sort()) {
    sql.exec(readFileSync(new URL(name, directory), "utf8"));
  }
  const db = {
    prepare(query) {
      let args = [];
      const bound = {
        bind(...values) { args = values; return bound; },
        async first() { return sql.prepare(query).get(...args) ?? null; },
        async all() { return { results: sql.prepare(query).all(...args) }; },
        async run() { return bound.execute(); },
        execute() {
          const statement = sql.prepare(query);
          if (statement.columns().length) {
            const results = statement.all(...args);
            return { results, meta: { changes: results.length } };
          }
          const result = statement.run(...args);
          return { results: [], meta: { changes: Number(result.changes) } };
        },
      };
      return bound;
    },
    async batch(statements) {
      sql.exec("BEGIN");
      try {
        const out = statements.map((s) => s.execute());
        sql.exec("COMMIT");
        return out;
      } catch (error) {
        sql.exec("ROLLBACK");
        throw error;
      }
    },
  };
  return {
    sql,
    env: {
      DB: db,
      INTERNAL_SERVICE_TOKEN: serviceToken,
      JWT_SECRET: jwtSecret,
      CORE_SERVICE_URL: "https://core.test",
      CORE_SERVICE_TOKEN: coreServiceToken,
    },
  };
}

function makeRequest(path, { method = "GET", body, authenticated = true } = {}) {
  const headers = { "x-dinqor-service-token": serviceToken };
  if (authenticated) headers.authorization = `Bearer ${signToken()}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  return new Request(`https://agent.test${path}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

test("Agent memories API enforces authentication, owner isolation, sensitive filtering, edit, and delete", async () => {
  const { sql, env } = makeEnvironment();
  try {
    const unauth = await agentWorker.fetch(makeRequest("/api/agent/memories", { authenticated: false }), env);
    assert.equal(unauth.status, 401);

    mockCoreResolution(42);
    sql.prepare("INSERT INTO agent_memory (user_id, memory_key, kind, content, tags) VALUES (99, 'other-secret', 'FACT', '属于用户99的数据', '')").run();

    const created = await agentWorker.fetch(makeRequest("/api/agent/memories", {
      method: "POST",
      body: { memoryKey: "reply-style", kind: "PREFERENCE", content: "偏好先给结论再展开", tags: "回复 风格" },
    }), env);
    assert.equal(created.status, 200);
    assert.equal((await created.json()).data.memoryKey, "reply-style");

    const sensitive = await agentWorker.fetch(makeRequest("/api/agent/memories", {
      method: "POST",
      body: { memoryKey: "token", kind: "FACT", content: "ghp_abcdefghijklmnopqrstuvwxyz0123456789" },
    }), env);
    assert.equal(sensitive.status, 400);

    const updated = await agentWorker.fetch(makeRequest("/api/agent/memories/reply-style", {
      method: "PUT",
      body: { kind: "LESSON", content: "先给结论，代码示例用 TypeScript", tags: "结论 TypeScript" },
    }), env);
    assert.equal(updated.status, 200);
    assert.equal((await updated.json()).data.kind, "LESSON");

    const list = await agentWorker.fetch(makeRequest("/api/agent/memories"), env);
    const items = (await list.json()).data;
    assert.equal(items.length, 1);
    assert.equal(items[0].memoryKey, "reply-style");
    assert.equal(items[0].content, "先给结论，代码示例用 TypeScript");

    const crossDelete = await agentWorker.fetch(makeRequest("/api/agent/memories/other-secret", { method: "DELETE" }), env);
    assert.equal(crossDelete.status, 404);

    const ownDelete = await agentWorker.fetch(makeRequest("/api/agent/memories/reply-style", { method: "DELETE" }), env);
    assert.equal(ownDelete.status, 200);
    assert.equal(((await (await agentWorker.fetch(makeRequest("/api/agent/memories"), env)).json()).data).length, 0);
  } finally {
    sql.close();
  }
});
