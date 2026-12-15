import assert from "node:assert/strict";
import test from "node:test";
import { handleRuntimeSettings, resolveRuntimeSettings } from "@dinqor/worker-runtime/settings";
import { testD1 } from "../../../scripts/test-d1.mjs";

const owner = "platform-integration";
const key = Buffer.alloc(32, 91).toString("base64");

// 与服务端一致：AES-GCM，AAD 绑定 owner，密文形如 v1.<iv>.<data>。
async function seal(values, aad = `runtime:${owner}:v1`) {
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    Buffer.from(key, "base64"),
    "AES-GCM",
    false,
    ["encrypt"],
  );
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: new TextEncoder().encode(aad) },
    cryptoKey,
    new TextEncoder().encode(JSON.stringify(values)),
  );
  return `v1.${Buffer.from(iv).toString("base64")}.${Buffer.from(cipher).toString("base64")}`;
}

function insert(db, cipher, revision = 1) {
  db.sqlite
    .prepare(
      "INSERT INTO admin_runtime_settings(id,revision,encrypted_values,updated_at,updated_by,changed_keys) VALUES(1,?,?,'2026-01-01T00:00:00.000Z',1,'[]')",
    )
    .run(revision, cipher);
}

test("retired settings keys stay readable instead of disabling the service", async () => {
  const db = testD1(new URL("../migrations/", import.meta.url));
  try {
    const env = {
      DB: db.binding,
      RUNTIME_SETTINGS_ENABLED: "true",
      RUNTIME_SETTINGS_ENCRYPTION_KEY: key,
    };

    // 字段下线后旧密文仍带着它的键，读取必须按当前目录裁剪而不是整服务不可用。
    insert(
      db,
      await seal({
        JUEJIN_API_BASE_URL: "https://juejin.example",
        PLATFORM_SELENIUM_URL: "https://retired.example",
      }),
    );
    const resolved = await resolveRuntimeSettings(env, owner);
    assert.equal(resolved.JUEJIN_API_BASE_URL, "https://juejin.example");
    assert.equal(Object.hasOwn(resolved, "PLATFORM_SELENIUM_URL"), false);

    const view = await (
      await handleRuntimeSettings(
        new Request(`https://test/api/admin/settings/${owner}/all`, {
          headers: { "x-user-id": "1", "x-user-role": "ADMIN" },
        }),
        env,
        owner,
      )
    ).json();
    assert.equal(
      view.data.fields.some((field) => field.key === "PLATFORM_SELENIUM_URL"),
      false,
    );
    assert.equal(
      view.data.fields.find((field) => field.key === "JUEJIN_API_BASE_URL").value,
      "https://juejin.example",
    );

    // 忽略目录外字段不等于放弃完整性：值类型被破坏时仍必须拒绝读取。
    // 独立库避开 30s 的 isolate 缓存，否则读到上一段的结果。
    const corrupt = testD1(new URL("../migrations/", import.meta.url));
    try {
      insert(corrupt, await seal({ JUEJIN_API_BASE_URL: 42 }));
      await assert.rejects(
        resolveRuntimeSettings({ ...env, DB: corrupt.binding }, owner),
        /could not be decrypted/,
      );
    } finally {
      corrupt.close();
    }
  } finally {
    db.close();
  }
});
