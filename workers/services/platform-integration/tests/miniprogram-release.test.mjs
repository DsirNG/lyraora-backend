import assert from "node:assert/strict";
import test from "node:test";
import { testD1 } from "../../../scripts/test-d1.mjs";
import { D1MiniprogramReleaseMapper } from "../.test-build/mappers/d1-miniprogram-release-mapper.js";
import { MiniprogramReleaseService } from "../.test-build/services/miniprogram-release-service.js";
import { handleMiniprogramReleaseRequest } from "../.test-build/controllers/miniprogram-release-controller.js";
import {
  GitHubDispatchError,
  HttpGitHubWorkflowDispatcher,
} from "../.test-build/mappers/github-actions-dispatch-mapper.js";

const encryptionKey = btoa(String.fromCharCode(...new Uint8Array(32).fill(7)));
const samplePrivateKey = "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAtestkey\n-----END RSA PRIVATE KEY-----";
const sampleQrDataUrl = "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/";

test("miniprogram release settings encrypt secrets, never leak plaintext, and support one-time claim + complete", async () => {
  const db = testD1(new URL("../migrations/", import.meta.url));
  const dispatches = [];
  try {
    const repository = new D1MiniprogramReleaseMapper(db.binding);
    const service = new MiniprogramReleaseService(
      repository,
      {
        async dispatch(req) {
          dispatches.push(req);
        },
      },
      { PLATFORM_CREDENTIAL_ENCRYPTION_KEY: encryptionKey },
    );

    // Default settings view before saving
    const initial = await service.getSettings();
    assert.equal(initial.privateKeyConfigured, false);
    assert.equal(initial.githubTokenConfigured, false);
    assert.equal(initial.encryptionReady, true);

    // Save encrypted settings
    const saved = await service.saveSettings(
      {
        appid: "wx63b2e6732ff75cc8",
        githubRepo: "DsirNG/xander-lab-miniprogram",
        githubWorkflow: "miniprogram-release.yml",
        defaultBranch: "master",
        defaultRobot: 1,
        callbackBaseUrl: "https://api.dinqor.com/",
        experienceQrcodeDataUrl: sampleQrDataUrl,
        privateKey: samplePrivateKey,
        githubToken: "github_pat_secret_123456",
      },
      1,
    );
    assert.equal(saved.privateKeyConfigured, true);
    assert.equal(saved.privateKeyHint, "RSA PRIVATE KEY ••••tkey");
    assert.equal(saved.githubTokenConfigured, true);
    assert.equal(saved.githubTokenHint, "gith••••3456");
    assert.equal(saved.callbackBaseUrl, "https://api.dinqor.com");
    assert.equal(JSON.stringify(saved).includes("MIIEowIBAAKCAQEAtestkey"), false);
    assert.equal(JSON.stringify(saved).includes("github_pat_secret_123456"), false);

    // Stored ciphertext does not contain plaintext
    const row = await repository.findSettings();
    assert.equal(row.encryptedPrivateKey.includes("MIIEowIBAAKCAQEAtestkey"), false);
    assert.equal(row.encryptedGithubToken.includes("github_pat_secret_123456"), false);

    // Trigger preview job
    const job = await service.triggerJob(
      { action: "preview", branch: "master", description: "手机真机测试" },
      1,
    );
    assert.equal(job.status, "QUEUED");
    assert.equal(job.action, "preview");
    assert.equal(dispatches.length, 1);
    assert.equal(dispatches[0].token, "github_pat_secret_123456");
    assert.equal(dispatches[0].ref, "master");
    assert.equal(dispatches[0].inputs.job_id, job.id);
    assert.equal(dispatches[0].inputs.callback_base_url, "https://api.dinqor.com");

    const claimToken = dispatches[0].inputs.claim_token;
    assert.ok(claimToken && claimToken.length === 64);

    // Wrong token is rejected
    await assert.rejects(() => service.claimJob(job.id, "wrong-token", {}));

    // First claim succeeds and returns decrypted private key
    const claimed = await service.claimJob(job.id, claimToken, {
      githubRunId: "123456789",
      githubRunUrl: "https://github.com/DsirNG/xander-lab-miniprogram/actions/runs/123456789",
    });
    assert.equal(claimed.appid, "wx63b2e6732ff75cc8");
    assert.equal(claimed.privateKey, samplePrivateKey);
    assert.equal(claimed.action, "preview");

    // Second claim with the same token MUST fail (single-use)
    await assert.rejects(() => service.claimJob(job.id, claimToken, {}));

    // Complete job with preview QR code
    const completed = await service.completeJob(job.id, claimToken, {
      status: "SUCCEEDED",
      qrcodeDataUrl: sampleQrDataUrl,
      summary: "预览二维码已生成",
      githubRunId: "123456789",
      githubRunUrl: "https://github.com/DsirNG/xander-lab-miniprogram/actions/runs/123456789",
    });
    assert.equal(completed.status, "SUCCEEDED");

    // Second completion is rejected
    await assert.rejects(() =>
      service.completeJob(job.id, claimToken, { status: "FAILED", summary: "replay" }),
    );

    const listed = await service.listJobs(1, 10);
    assert.equal(listed.total, 1);
    assert.equal(listed.records[0].status, "SUCCEEDED");
    assert.equal(listed.records[0].qrcodeDataUrl, sampleQrDataUrl);
    assert.ok(listed.records[0].qrcodeExpiresAt);

    // Upload requires valid semver version
    await assert.rejects(() => service.triggerJob({ action: "upload", version: "bad" }, 1));
    const uploadJob = await service.triggerJob(
      { action: "upload", version: "1.2.3", robot: 1, description: "体验版发布" },
      1,
    );
    assert.equal(uploadJob.action, "upload");
    assert.equal(uploadJob.version, "1.2.3");
  } finally {
    db.close();
  }
});

test("controller enforces admin role on management endpoints and marks job failed if GitHub dispatch fails", async () => {
  const db = testD1(new URL("../migrations/", import.meta.url));
  try {
    const repository = new D1MiniprogramReleaseMapper(db.binding);
    const service = new MiniprogramReleaseService(
      repository,
      {
        async dispatch() {
          throw new GitHubDispatchError(400, "GitHub Token 无效或缺少 Actions 触发权限");
        },
      },
      { PLATFORM_CREDENTIAL_ENCRYPTION_KEY: encryptionKey },
    );
    await service.saveSettings(
      {
        appid: "wx63b2e6732ff75cc8",
        githubRepo: "DsirNG/xander-lab-miniprogram",
        githubWorkflow: "miniprogram-release.yml",
        defaultBranch: "master",
        defaultRobot: 1,
        callbackBaseUrl: "https://api.dinqor.com",
        privateKey: samplePrivateKey,
        githubToken: "bad-token",
      },
      1,
    );

    // Anonymous and non-admin rejected
    const anon = await handleMiniprogramReleaseRequest(
      new Request("https://test/api/admin/miniprogram-release/settings"),
      service,
    );
    assert.equal(anon.status, 401);
    const userDenied = await handleMiniprogramReleaseRequest(
      new Request("https://test/api/admin/miniprogram-release/settings", {
        headers: { "x-user-id": "2", "x-user-role": "USER" },
      }),
      service,
    );
    assert.equal(userDenied.status, 403);

    // Admin trigger fails when GitHub dispatch rejects and records FAILED job
    const failedResp = await handleMiniprogramReleaseRequest(
      new Request("https://test/api/admin/miniprogram-release/jobs", {
        method: "POST",
        headers: { "content-type": "application/json", "x-user-id": "1", "x-user-role": "ADMIN" },
        body: JSON.stringify({ action: "preview" }),
      }),
      service,
    );
    assert.equal(failedResp.status, 400);
    const jobs = await service.listJobs(1, 10);
    assert.equal(jobs.total, 1);
    assert.equal(jobs.records[0].status, "FAILED");
  } finally {
    db.close();
  }
});

test("HttpGitHubWorkflowDispatcher uses Cloudflare Workers compatible redirect:manual and rejects redirects", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  let nextStatus = 204;
  globalThis.fetch = async (url, init = {}) => {
    // Cloudflare Workers workerd throws TypeError if redirect is neither "follow" nor "manual".
    if (init.redirect !== undefined && init.redirect !== "follow" && init.redirect !== "manual") {
      throw new TypeError(`Invalid redirect value: ${init.redirect}`);
    }
    calls.push({ url, init });
    return new Response(null, { status: nextStatus });
  };
  try {
    const dispatcher = new HttpGitHubWorkflowDispatcher();
    const request = {
      repo: "DsirNG/xander-lab-miniprogram",
      workflow: "miniprogram-release.yml",
      ref: "master",
      token: "github_pat_test",
      inputs: { job_id: "job-1" },
    };

    await dispatcher.dispatch(request);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].init.redirect, "manual");

    nextStatus = 302;
    await assert.rejects(
      () => dispatcher.dispatch(request),
      (err) => err instanceof GitHubDispatchError && err.status === 502,
    );

    nextStatus = 403;
    await assert.rejects(
      () => dispatcher.dispatch(request),
      (err) => err instanceof GitHubDispatchError && err.status === 400,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("saveSettings can auto-generate trial QR code and completeJob backfills trial QR on upload success", async () => {
  const db = testD1(new URL("../migrations/", import.meta.url));
  let generatedCount = 0;
  const generatedQr = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
  const dispatches = [];
  try {
    const repository = new D1MiniprogramReleaseMapper(db.binding);
    const service = new MiniprogramReleaseService(
      repository,
      {
        async dispatch(req) {
          dispatches.push(req);
        },
      },
      { PLATFORM_CREDENTIAL_ENCRYPTION_KEY: encryptionKey },
      {
        async generateTrialQrcode(page) {
          generatedCount += 1;
          assert.equal(page, "pages/main/index");
          return generatedQr;
        },
      },
    );

    // Save without experienceQrcodeDataUrl first
    const saved = await service.saveSettings(
      {
        appid: "wx63b2e6732ff75cc8",
        githubRepo: "DsirNG/xander-lab-miniprogram",
        githubWorkflow: "miniprogram-release.yml",
        defaultBranch: "master",
        defaultRobot: 1,
        callbackBaseUrl: "https://api.dinqor.com",
        privateKey: samplePrivateKey,
        githubToken: "github_pat_secret_123456",
      },
      1,
    );
    assert.equal(saved.experienceQrcodeDataUrl, "");

    // Upload job completion automatically populates experienceQrcodeDataUrl when empty
    const uploadJob = await service.triggerJob(
      { action: "upload", version: "1.0.1", robot: 1 },
      1,
    );
    const claimToken = dispatches[0].inputs.claim_token;
    await service.claimJob(uploadJob.id, claimToken, {});
    await service.completeJob(uploadJob.id, claimToken, {
      status: "SUCCEEDED",
      summary: "已上传体验版",
    });
    assert.equal(generatedCount, 1);
    const afterUpload = await service.getSettings();
    assert.equal(afterUpload.experienceQrcodeDataUrl, generatedQr);

    // Explicit one-click generateExperienceQrcode refreshes and saves trial QR
    const refreshed = await service.saveSettings(
      {
        appid: "wx63b2e6732ff75cc8",
        githubRepo: "DsirNG/xander-lab-miniprogram",
        githubWorkflow: "miniprogram-release.yml",
        defaultBranch: "master",
        defaultRobot: 1,
        callbackBaseUrl: "https://api.dinqor.com",
        generateExperienceQrcode: true,
      },
      1,
    );
    assert.equal(generatedCount, 2);
    assert.equal(refreshed.experienceQrcodeDataUrl, generatedQr);
  } finally {
    db.close();
  }
});

test("controller accepts settings payloads larger than 8KB (private key + QR data URL) and rejects payloads over 320KB", async () => {
  const db = testD1(new URL("../migrations/", import.meta.url));
  try {
    const repository = new D1MiniprogramReleaseMapper(db.binding);
    const service = new MiniprogramReleaseService(
      repository,
      { async dispatch() {} },
      { PLATFORM_CREDENTIAL_ENCRYPTION_KEY: encryptionKey },
    );
    const largeQr = `data:image/png;base64,${"A".repeat(16_000)}`;
    const okResp = await handleMiniprogramReleaseRequest(
      new Request("https://test/api/admin/miniprogram-release/settings", {
        method: "PUT",
        headers: { "content-type": "application/json", "x-user-id": "1", "x-user-role": "ADMIN" },
        body: JSON.stringify({
          appid: "wx63b2e6732ff75cc8",
          githubRepo: "DsirNG/xander-lab-miniprogram",
          githubWorkflow: "miniprogram-release.yml",
          defaultBranch: "master",
          defaultRobot: 1,
          callbackBaseUrl: "https://api.xiaodongding.dpdns.org",
          privateKey: samplePrivateKey,
          experienceQrcodeDataUrl: largeQr,
        }),
      }),
      service,
    );
    assert.equal(okResp.status, 200);
    const okJson = await okResp.json();
    assert.equal(okJson.data.privateKeyConfigured, true);
    assert.equal(okJson.data.experienceQrcodeDataUrl, largeQr);

    const tooLargeResp = await handleMiniprogramReleaseRequest(
      new Request("https://test/api/admin/miniprogram-release/settings", {
        method: "PUT",
        headers: { "content-type": "application/json", "x-user-id": "1", "x-user-role": "ADMIN" },
        body: JSON.stringify({
          appid: "wx63b2e6732ff75cc8",
          experienceQrcodeDataUrl: `data:image/png;base64,${"A".repeat(330_000)}`,
        }),
      }),
      service,
    );
    assert.equal(tooLargeResp.status, 413);
  } finally {
    db.close();
  }
});
