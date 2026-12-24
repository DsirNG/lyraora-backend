import { verifyOriginalAgent } from "./agent-deploy-guard.mjs";
import { createHmac, randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { access, readFile, unlink, writeFile } from "node:fs/promises";
import { basename, resolve } from "node:path";

const workspace = resolve(import.meta.dirname, "..");
const envFilePath = resolve(workspace, ".deploy.env");

// Usage:
//   pnpm deploy:all                       全量部署 7 个 Worker
//   pnpm deploy:all --only core,gateway   只部署指定服务（单功能收尾用，避免顺带发布别人的在途改动）
//   pnpm deploy:all --dry-run             只打印计划，不执行
//   pnpm deploy:all --skip-migrations | --skip-secrets | --force-secrets | --offline
//
// 部署完必须看尾部 `syncResults` / `services`：那是配置层健康的唯一信号。

// Split-account production topology:
// - "dinqor" (default Wrangler profile): core, agent, payment, gateway
// - "dinqor-web" (Wrangler profile "aural-target"): platform-integration, content-automation, bloghtml-preview
// - "sculta" (Wrangler profile "sms-deploy"): sms (overridable via CF_SCULTA_PROFILE)
const ACCOUNT_TARGETS = {
  sculta: { envAccountKey: "CF_SCULTA_ACCOUNT_ID", envNameKey: "CF_SCULTA_ACCOUNT_NAME", defaultName: "sculta", profile: "sms-deploy" },
  dinqor: { envAccountKey: "CLOUDFLARE_ACCOUNT_ID", envNameKey: "CF_WORKERS_ACCOUNT_NAME", defaultName: "dinqor", profile: null },
  "dinqor-web": { envAccountKey: "CF_WEB_ACCOUNT_ID", envNameKey: "CF_WEB_ACCOUNT_NAME", defaultName: "dinqor-web", profile: "aural-target" },
};

const DEPLOY_PLAN = [
  {
    name: "core",
    workerName: "dinqor-core",
    accountTarget: "dinqor",
    remoteDatabaseName: "dinqor-core",
    hasD1: true,
    secrets: ["JWT_SECRET", "MASTER_ENCRYPTION_KEY", "CLUSTER_INTERNAL_SECRET", "AUTH_PASSWORD_PEPPER", "INTERNAL_SERVICE_TOKEN"],
  },
  {
    name: "platform-integration",
    workerName: "dinqor-platform-integration",
    accountTarget: "dinqor-web",
    remoteDatabaseName: "dinqor-platform-integration",
    hasD1: true,
    secrets: ["MASTER_ENCRYPTION_KEY", "CLUSTER_INTERNAL_SECRET", "INTERNAL_SERVICE_TOKEN"],
  },
  {
    name: "content-automation",
    workerName: "dinqor-content-automation",
    accountTarget: "dinqor-web",
    remoteDatabaseName: "dinqor-content-automation",
    hasD1: true,
    secrets: ["MASTER_ENCRYPTION_KEY", "CLUSTER_INTERNAL_SECRET", "INTERNAL_SERVICE_TOKEN"],
  },
  {
    name: "sculta",
    workerName: "dinqor-sculta",
    accountTarget: "sculta",
    remoteDatabaseName: null,
    hasD1: false,
    secrets: ["INTERNAL_SERVICE_TOKEN"],
  },
  {
    name: "agent",
    workerName: "dinqor-agent",
    accountTarget: "dinqor",
    remoteDatabaseName: "dinqor-agent",
    hasD1: true,
    secrets: ["SCULTA_SERVICE_TOKEN", "JWT_SECRET", "MASTER_ENCRYPTION_KEY", "CLUSTER_INTERNAL_SECRET", "INTERNAL_SERVICE_TOKEN"],
  },
  {
    name: "payment",
    workerName: "dinqor-payment",
    accountTarget: "dinqor",
    remoteDatabaseName: "dinqor-payment",
    hasD1: true,
    secrets: ["MASTER_ENCRYPTION_KEY", "CLUSTER_INTERNAL_SECRET", "INTERNAL_SERVICE_TOKEN"],
  },
  {
    name: "bloghtml-preview",
    workerName: "dinqor-bloghtml-preview",
    accountTarget: "dinqor-web",
    remoteDatabaseName: "dinqor-bloghtml-preview",
    hasD1: true,
    secrets: ["MASTER_ENCRYPTION_KEY", "CLUSTER_INTERNAL_SECRET", "INTERNAL_SERVICE_TOKEN"],
  },
  {
    name: "sms",
    workerName: "dinqor-sms",
    accountTarget: "sculta",
    remoteDatabaseName: "dinqor-sms",
    hasD1: true,
    secrets: ["MASTER_ENCRYPTION_KEY", "CLUSTER_INTERNAL_SECRET", "INTERNAL_SERVICE_TOKEN"],
  },
  {
    name: "gateway",
    workerName: "dinqor-gateway",
    accountTarget: "dinqor",
    remoteDatabaseName: null,
    hasD1: false,
    secrets: ["JWT_SECRET", "CLUSTER_INTERNAL_SECRET"],
  },
];

function parseEnvFile(content) {
  const result = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    result[key] = value;
  }
  return result;
}

function parseJsonc(source) {
  let json = "";
  let inString = false;
  let escaped = false;
  let lineComment = false;
  let blockComment = false;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    const next = source[i + 1];
    if (lineComment) {
      if (ch === "\n" || ch === "\r") {
        lineComment = false;
        json += ch;
      }
      continue;
    }
    if (blockComment) {
      if (ch === "*" && next === "/") {
        blockComment = false;
        i += 1;
      } else if (ch === "\n" || ch === "\r") {
        json += ch;
      }
      continue;
    }
    if (inString) {
      json += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      json += ch;
      continue;
    }
    if (ch === "/" && next === "/") {
      lineComment = true;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      blockComment = true;
      i += 1;
      continue;
    }
    if (ch === ",") {
      let k = i + 1;
      while (/\s/.test(source[k] ?? "")) k += 1;
      if (source[k] === "}" || source[k] === "]") continue;
    }
    json += ch;
  }
  return JSON.parse(json);
}

function signClusterGatewayToken(clusterSecret) {
  const nowSeconds = Math.floor(Date.now() / 1000);
  const payload = `v1.${nowSeconds}.gateway`;
  const sig = createHmac("sha256", clusterSecret).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}

function deriveStaticServiceToken(clusterSecret, serviceName) {
  return createHmac("sha256", clusterSecret)
    .update(`dinqor-static-service-token:${serviceName}:v1`)
    .digest("hex");
}

function runCommand(command, args, { cwd = workspace, stdinText, captureStdout = false, extraEnv = {} } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const stdoutChunks = [];
    const child = spawn(command, args, {
      cwd,
      env: { ...process.env, ...extraEnv, CI: "1" },
      stdio: [
        stdinText !== undefined ? "pipe" : "ignore",
        captureStdout ? "pipe" : "inherit",
        "inherit",
      ],
      shell: process.platform === "win32" && !command.endsWith(".exe"),
    });
    child.once("error", rejectPromise);
    if (captureStdout && child.stdout) {
      child.stdout.on("data", (chunk) => stdoutChunks.push(chunk));
    }
    if (stdinText !== undefined && child.stdin) {
      child.stdin.write(stdinText);
      child.stdin.end();
    }
    child.once("exit", (code) => {
      if (code === 0) {
        resolvePromise(captureStdout ? Buffer.concat(stdoutChunks).toString("utf8") : "");
      } else {
        rejectPromise(new Error(`Command failed (${code ?? "unknown"}): ${command} ${args.join(" ")}`));
      }
    });
  });
}

function wranglerInvocation() {
  return { cmd: process.execPath, prefix: [resolve(workspace, "node_modules/wrangler/bin/wrangler.js")] };
}

async function ensureDeployEnvFile() {
  try {
    await access(envFilePath);
    return parseEnvFile(await readFile(envFilePath, "utf8"));
  } catch {
    const generated = {
      MASTER_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
      CLUSTER_INTERNAL_SECRET: randomBytes(32).toString("base64url"),
      JWT_SECRET: randomBytes(32).toString("base64url"),
      AUTH_PASSWORD_PEPPER: randomBytes(32).toString("base64url"),
    };
    const content = [
      "# Generated by `deploy-all.mjs` — git-ignored! Keep out of source control.",
      "# Note: Existing secrets already present on live Cloudflare Workers (such as JWT_SECRET",
      "# or AUTH_PASSWORD_PEPPER) are preserved automatically unless --force-secrets is passed.",
      `MASTER_ENCRYPTION_KEY=${generated.MASTER_ENCRYPTION_KEY}`,
      `CLUSTER_INTERNAL_SECRET=${generated.CLUSTER_INTERNAL_SECRET}`,
      `JWT_SECRET=${generated.JWT_SECRET}`,
      `AUTH_PASSWORD_PEPPER=${generated.AUTH_PASSWORD_PEPPER}`,
      "",
    ].join("\n");
    await writeFile(envFilePath, content, { encoding: "utf8", flag: "wx" });
    console.log(`Created git-ignored bootstrap file: ${envFilePath}`);
    return generated;
  }
}

function validateClusterKeys(envMap) {
  const errors = [];
  try {
    const master = Buffer.from(envMap.MASTER_ENCRYPTION_KEY ?? "", "base64");
    if (master.byteLength !== 32) {
      errors.push("MASTER_ENCRYPTION_KEY must be a Base64-encoded 32-byte key.");
    }
  } catch {
    errors.push("MASTER_ENCRYPTION_KEY is not valid Base64.");
  }
  if (
    !envMap.CLUSTER_INTERNAL_SECRET ||
    Buffer.byteLength(envMap.CLUSTER_INTERNAL_SECRET, "utf8") < 32
  ) {
    errors.push("CLUSTER_INTERNAL_SECRET must be at least 32 UTF-8 bytes.");
  }
  return errors;
}

async function resolveAccountContext(targetKey, envMap) {
  const spec = ACCOUNT_TARGETS[targetKey];
  const profile = envMap[`CF_${targetKey.toUpperCase().replaceAll("-", "_")}_PROFILE`] ?? spec.profile;
  const profileArgs = profile ? ["--profile", profile] : [];
  if (envMap[spec.envAccountKey]) {
    return { extraEnv: { CLOUDFLARE_ACCOUNT_ID: envMap[spec.envAccountKey] }, profileArgs };
  }
  const targetAccountName = envMap[spec.envNameKey] || spec.defaultName;
  const { cmd, prefix } = wranglerInvocation();
  if (!profile) {
    try {
      const out = await runCommand(cmd, [...prefix, "whoami"], { captureStdout: true });
      for (const line of out.split(/\r?\n/)) {
        const match = line.match(/│\s*([^│]+?)\s*│\s*([a-f0-9]{32})\s*│/i);
        if (match && match[1].trim() === targetAccountName) {
          return { extraEnv: { CLOUDFLARE_ACCOUNT_ID: match[2].trim() }, profileArgs };
        }
      }
    } catch {
      // Fall back to active Wrangler session.
    }
  }
  return { extraEnv: {}, profileArgs };
}

async function listRemoteQueueNames(accountCtx) {
  const { cmd, prefix } = wranglerInvocation();
  try {
    const stdout = await runCommand(cmd, [...prefix, "queues", "list", "--json", ...accountCtx.profileArgs], {
      captureStdout: true,
      extraEnv: accountCtx.extraEnv,
    });
    const parsed = JSON.parse(stdout);
    return new Set((Array.isArray(parsed) ? parsed : []).map((item) => item?.queue_name).filter(Boolean));
  } catch {
    return null;
  }
}

async function ensureQueue(name, accountCtx) {
  const existing = await listRemoteQueueNames(accountCtx);
  if (!existing) {
    console.warn(`  queue ${name}: could not list remote queues, deploy will surface a missing binding`);
    return;
  }
  if (existing.has(name)) {
    console.log(`  queue ${name}: present`);
    return;
  }
  const { cmd, prefix } = wranglerInvocation();
  console.log(`  queue ${name}: creating`);
  await runCommand(cmd, [...prefix, "queues", "create", name, ...accountCtx.profileArgs], {
    extraEnv: accountCtx.extraEnv,
  });
}

async function fetchRemoteD1Map(accountCtx) {
  const { cmd, prefix } = wranglerInvocation();
  const stdout = await runCommand(cmd, [...prefix, "d1", "list", "--json", ...accountCtx.profileArgs], {
    captureStdout: true,
    extraEnv: accountCtx.extraEnv,
  });
  const list = JSON.parse(stdout);
  const map = new Map();
  for (const entry of list) {
    if (entry && typeof entry.name === "string" && typeof entry.uuid === "string") {
      map.set(entry.name, entry.uuid);
    }
  }
  return map;
}

async function fetchExistingWorkerSecrets(workerName, accountCtx) {
  const { cmd, prefix } = wranglerInvocation();
  try {
    const stdout = await runCommand(
      cmd,
      [...prefix, "secret", "list", "--name", workerName, "--format", "json", ...accountCtx.profileArgs],
      { captureStdout: true, extraEnv: accountCtx.extraEnv },
    );
    const list = JSON.parse(stdout);
    if (!Array.isArray(list) || list.some(item => typeof item?.name !== "string" || !item.name)) {
      throw new Error("Invalid secret inventory");
    }
    return new Set(list.map(item => item.name));
  } catch {
    throw new Error(`Cannot verify existing secret names for ${workerName}; refusing to replace them`);
  }
}

async function writeEphemeralDeployConfig(step, baseConfig, remoteD1Id, tempFiles) {
  const serviceDir = resolve(workspace, `services/${step.name}`);
  const deployConfig = structuredClone(baseConfig);

  // Preserve live Dashboard vars, but keep cross-account *_SERVICE_URL vars so split-account routing stays intact,
  // plus the run-transport switch that decides whether turns execute in the queue consumer.
  deployConfig.keep_vars = true;
  const serviceUrlVars = Object.fromEntries(
    Object.entries(baseConfig.vars ?? {}).filter(([key]) => key.endsWith("_SERVICE_URL") || key === "AGENT_RUN_TRANSPORT"),
  );
  if (Object.keys(serviceUrlVars).length > 0) deployConfig.vars = serviceUrlVars;
  else delete deployConfig.vars;
  // Secret validation is handled explicitly by `deploy-all.mjs` before deploy.
  delete deployConfig.secrets;

  if (step.controlVars) deployConfig.vars = { ...deployConfig.vars, ...step.controlVars };
  if (step.name === "gateway" && step.adminSiteOrigin) {
    deployConfig.vars = { ...deployConfig.vars, ADMIN_SITE_ORIGIN: step.adminSiteOrigin };
  }
  if (step.policyMode && !remoteD1Id) throw new Error("Gateway snapshot binding is unavailable");
  if (step.policyMode) {
    deployConfig.vars = { ...deployConfig.vars, GATEWAY_CONFIG_MODE: step.policyMode };
    deployConfig.triggers = { ...deployConfig.triggers, crons: ["*/5 * * * *"] };
  }
  if (step.hasD1 && step.remoteDatabaseName && remoteD1Id) {
    deployConfig.d1_databases = [
      {
        binding: step.policyMode ? "GATEWAY_CONFIG_DB" : "DB",
        database_name: step.remoteDatabaseName,
        database_id: remoteD1Id,
        migrations_dir: "migrations",
      },
    ];
  }

  const tempPath = resolve(
    serviceDir,
    `.wrangler.deploy-${randomBytes(8).toString("hex")}.jsonc`,
  );
  await writeFile(tempPath, `${JSON.stringify(deployConfig, null, 2)}\n`, {
    encoding: "utf8",
    flag: "wx",
  });
  tempFiles.push(tempPath);
  return tempPath;
}

async function main() {
  const args = new Set(process.argv.slice(2));
  if (args.has("--init")) {
    await ensureDeployEnvFile();
    return;
  }

  const dryRun = args.has("--dry-run");
  const skipMigrations = args.has("--skip-migrations");
  const skipSecrets = args.has("--skip-secrets");
  const forceSecrets = args.has("--force-secrets");
  const offlineCheck = args.has("--offline");
  if (offlineCheck && !dryRun) throw new Error("--offline requires --dry-run");
  const onlyIndex = process.argv.indexOf("--only");
  const onlyNames = onlyIndex === -1
    ? null
    : new Set((process.argv[onlyIndex + 1] ?? "").split(",").map((name) => name.trim()).filter(Boolean));
  if (onlyNames) {
    for (let index = DEPLOY_PLAN.length - 1; index >= 0; index -= 1) {
      if (!onlyNames.has(DEPLOY_PLAN[index].name)) DEPLOY_PLAN.splice(index, 1);
    }
    if (DEPLOY_PLAN.length === 0) {
      console.error(`No services matched --only ${[...onlyNames].join(",")}.`);
      process.exitCode = 1;
      return;
    }
  }

  let fileEnv = {};
  if (dryRun) {
    try {
      fileEnv = parseEnvFile(await readFile(envFilePath, "utf8"));
    } catch {
      fileEnv = {
        MASTER_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
        CLUSTER_INTERNAL_SECRET: "dry-run-placeholder-cluster-secret-32-bytes",
        JWT_SECRET: "dry-run-placeholder-jwt-secret-with-32-bytes",
        AUTH_PASSWORD_PEPPER: "dry-run-placeholder-password-pepper-32-bytes",
      };
    }
  } else {
    fileEnv = await ensureDeployEnvFile();
  }
  const envMap = { ...fileEnv, ...process.env };

  const touchesAgent = DEPLOY_PLAN.some(step => ["gateway", "agent"].includes(step.name)) || !args.has("--skip-bootstrap");
  if (touchesAgent && Object.keys(envMap).some(k => k.startsWith("AGENT_TRANSFER_") ||
      ["AGENT_WRITER_MODE", "AGENT_PREVIOUS_ORIGIN", "AGENT_CUTOVER_MODE", "AGENT_SERVICE_URL"].includes(k))) {
    throw new Error("deploy:all cannot change Agent topology or writer state");
  }
  const core = DEPLOY_PLAN.find(step => step.name === "core");
  if (core && envMap.CONFIG_CENTER_MODE) {
    const mode = envMap.CONFIG_CENTER_MODE;
    if (!["seed", "readonly", "remote"].includes(mode)) throw new Error("Invalid CONFIG_CENTER_MODE");
    const target = new URL(envMap.CONFIG_CENTER_URL);
    if (target.protocol !== "https:" || target.origin !== envMap.CONFIG_CENTER_URL) throw new Error("Invalid CONFIG_CENTER_URL");
    const until = Number(envMap.CONFIG_SEED_UNTIL);
    if (mode === "seed" && !(until > Date.now() && until <= Date.now() + 3600000)) throw new Error("Invalid seed deadline");
    core.controlVars = { CONFIG_CENTER_MODE:mode, CONFIG_CENTER_URL:target.origin,
      CONFIG_SEED_UNTIL:mode === "seed" ? String(until) : "0" };
    if (mode === "seed") {
      if (!envMap.CORE_TRANSFER_SECRETS_FILE) throw new Error("Missing Core transfer secrets file");
      const file = resolve(envMap.CORE_TRANSFER_SECRETS_FILE);
      const secrets = JSON.parse(await readFile(file, "utf8"));
      if (Object.keys(secrets).length !== 1 || typeof secrets.CONFIG_CENTER_TOKEN !== "string" || secrets.CONFIG_CENTER_TOKEN.length < 32) {
        throw new Error("Expected only a dedicated configuration service token");
      }
      core.transferSecrets = file;
    }
  }
  const gateway = DEPLOY_PLAN.find(step => step.name === "gateway");
  if (gateway && envMap.ADMIN_SITE_ORIGIN) {
    const origin = new URL(envMap.ADMIN_SITE_ORIGIN);
    if (origin.protocol !== "https:" || origin.origin !== envMap.ADMIN_SITE_ORIGIN) throw new Error("Invalid ADMIN_SITE_ORIGIN");
    gateway.adminSiteOrigin = origin.origin;
  }
  if (gateway && envMap.GATEWAY_CONFIG_MODE) {
    const mode = envMap.GATEWAY_CONFIG_MODE;
    if (!["mirror", "local", "legacy"].includes(mode)) throw new Error("Invalid GATEWAY_CONFIG_MODE");
    Object.assign(gateway, { policyMode: mode, hasD1: true, remoteDatabaseName: "dinqor-gateway-config" });
  }
  const validationErrors = validateClusterKeys(envMap);
  if (validationErrors.length > 0) {
    for (const err of validationErrors) console.error(`Bootstrap validation error: ${err}`);
    process.exitCode = 1;
    return;
  }

  console.log("1/4 Verifying generated Gateway routes, access policy, and service catalog...");
  await runCommand(process.execPath, [resolve(workspace, "scripts/generate-routes.mjs"), "--check"]);

  const configs = new Map();
  for (const step of DEPLOY_PLAN) {
    const wranglerPath = resolve(workspace, `services/${step.name}/wrangler.jsonc`);
    configs.set(step.name, parseJsonc(await readFile(wranglerPath, "utf8")));
  }

  const accountContexts = new Map();
  const remoteD1Maps = new Map();
  if (!offlineCheck) {
    for (const targetKey of Object.keys(ACCOUNT_TARGETS)) {
      if (!DEPLOY_PLAN.some(step => step.accountTarget === targetKey)) continue;
      try {
        const ctx = await resolveAccountContext(targetKey, envMap);
        accountContexts.set(targetKey, ctx);
        remoteD1Maps.set(targetKey, await fetchRemoteD1Map(ctx));
      } catch (error) {
        if (!dryRun) throw error;
        console.warn(`Could not query remote Cloudflare D1 list for '${targetKey}' during dry-run; showing placeholders.`);
        accountContexts.set(targetKey, { extraEnv: {}, profileArgs: ACCOUNT_TARGETS[targetKey].profile ? ["--profile", ACCOUNT_TARGETS[targetKey].profile] : [] });
        remoteD1Maps.set(targetKey, new Map());
      }
    }
  }

  for (const step of DEPLOY_PLAN) {
    const map = remoteD1Maps.get(step.accountTarget) ?? new Map();
    if (step.hasD1 && map.size > 0 && !map.has(step.remoteDatabaseName)) {
      throw new Error(`Missing remote D1 database '${step.remoteDatabaseName}' in Cloudflare account '${step.accountTarget}'.`);
    }
  }

  if (dryRun) {
    console.log("\n[DRY RUN] Split-Account Cluster Deployment Plan (Topological Order):");
    for (const [index, step] of DEPLOY_PLAN.entries()) {
      const map = remoteD1Maps.get(step.accountTarget) ?? new Map();
      const d1Id = !step.hasD1 ? "none" : map.has(step.remoteDatabaseName) ? "resolved" : "unverified";
      console.log(
        `  ${index + 1}. [${step.accountTarget}] ${step.name} (${step.workerName}) | D1: ${step.remoteDatabaseName ?? "none"} [${d1Id}] | Root secrets: ${step.secrets.join(", ")}`,
      );
    }
    console.log("\n[DRY RUN] Plan only. No live writer, secret or deployment approval was verified.");
    return;
  }

  const tempFiles = [];
  const { cmd: wranglerCmd, prefix: wranglerPrefix } = wranglerInvocation();
  const guardAgent = async () => {
    if (!touchesAgent) return;
    const ctx = accountContexts.get("dinqor");
    const databases = remoteD1Maps.get("dinqor");
    await verifyOriginalAgent({
      agentDatabase: databases.get("dinqor-agent"), policyDatabase: databases.get("dinqor-gateway-config"),
      policyMode: gateway?.policyMode, deployGateway: Boolean(gateway),
      read: async (...args) => {
        const raw = await runCommand(wranglerCmd, [...wranglerPrefix, ...args, "--json", ...ctx.profileArgs],
          { captureStdout: true, extraEnv: ctx.extraEnv });
        try { return JSON.parse(raw); } catch { throw new Error("Worker deployment metadata unavailable"); }
      },
    });
  };
  await guardAgent();

  try {
    const deployConfigs = new Map();
    for (const step of DEPLOY_PLAN) {
      const map = remoteD1Maps.get(step.accountTarget) ?? new Map();
      const tempConfig = await writeEphemeralDeployConfig(
        step,
        configs.get(step.name),
        step.hasD1 ? map.get(step.remoteDatabaseName) : null,
        tempFiles,
      );
      deployConfigs.set(step.name, tempConfig);
    }

    if (!skipMigrations) {
      console.log("2/4 Applying pending remote D1 migrations...");
      for (const step of DEPLOY_PLAN) {
        if (!step.hasD1) continue;
        const accountCtx = accountContexts.get(step.accountTarget);
        const cwd = resolve(workspace, `services/${step.name}`);
        const cfgFile = basename(deployConfigs.get(step.name));
        await runCommand(wranglerCmd, [
          ...wranglerPrefix,
          "d1",
          "migrations",
          "apply",
          step.remoteDatabaseName,
          "--remote",
          "--config",
          cfgFile,
          ...accountCtx.profileArgs,
        ], { cwd, extraEnv: accountCtx.extraEnv });
      }
    }

    if (!skipSecrets) {
      console.log("3/4 Syncing missing root secrets (preserving existing live Worker secrets)...");
      for (const step of DEPLOY_PLAN) {
        const accountCtx = accountContexts.get(step.accountTarget);
        const cwd = resolve(workspace, `services/${step.name}`);
        const cfgFile = basename(deployConfigs.get(step.name));
        const existingSecrets = forceSecrets
          ? new Set()
          : await fetchExistingWorkerSecrets(step.workerName, accountCtx);

        const candidateSecrets = {
          JWT_SECRET: envMap.JWT_SECRET,
          MASTER_ENCRYPTION_KEY: envMap.MASTER_ENCRYPTION_KEY,
          CLUSTER_INTERNAL_SECRET: envMap.CLUSTER_INTERNAL_SECRET,
          AUTH_PASSWORD_PEPPER: envMap.AUTH_PASSWORD_PEPPER,
          SCULTA_SERVICE_TOKEN: deriveStaticServiceToken(envMap.CLUSTER_INTERNAL_SECRET, "sculta"),
          INTERNAL_SERVICE_TOKEN: deriveStaticServiceToken(envMap.CLUSTER_INTERNAL_SECRET, step.name),
        };

        const requiredNames = [...step.secrets];
        if (step.name === "gateway") {
          for (const target of DEPLOY_PLAN.filter((item) => item.name !== "gateway" && item.name !== "sculta")) {
            const tokenKey = `${target.name.toUpperCase().replaceAll("-", "_")}_SERVICE_TOKEN`;
            requiredNames.push(tokenKey);
            candidateSecrets[tokenKey] = deriveStaticServiceToken(envMap.CLUSTER_INTERNAL_SECRET, target.name);
          }
        }

        for (const secretName of requiredNames) {
          if (existingSecrets.has(secretName)) {
            console.log(`  [${step.workerName}] Keeping existing secret: ${secretName}`);
            continue;
          }
          const value = candidateSecrets[secretName];
          if (!value) {
            throw new Error(`Missing required secret value '${secretName}' for ${step.workerName}.`);
          }
          console.log(`  [${step.workerName}] Injecting new secret: ${secretName}`);
          await runCommand(wranglerCmd, [
            ...wranglerPrefix,
            "secret",
            "put",
            secretName,
            "--config",
            cfgFile,
            ...accountCtx.profileArgs,
          ], { cwd, stdinText: value, extraEnv: accountCtx.extraEnv });
        }
      }
    }

    console.log("Ensuring agent run queues exist...");
    const agentStep = DEPLOY_PLAN.find((step) => step.name === "agent");
    if (agentStep) {
      const queueAccountCtx = accountContexts.get(agentStep.accountTarget);
      for (const queueName of ["dinqor-agent-runs", "dinqor-agent-runs-dlq"]) {
        await ensureQueue(queueName, queueAccountCtx);
      }
    }

    console.log("4/5 Deploying selected Workers in topological order...");
    for (const step of DEPLOY_PLAN) {
      const accountCtx = accountContexts.get(step.accountTarget);
      const cwd = resolve(workspace, `services/${step.name}`);
      const cfgFile = basename(deployConfigs.get(step.name));
      if (step.name === "gateway" || step.name === "agent") await guardAgent();
      console.log(`  -> Deploying [${step.accountTarget}] ${step.workerName}...`);
      await runCommand(wranglerCmd, [
        ...wranglerPrefix,
        "deploy",
        "--config",
        cfgFile,
        ...(step.transferSecrets ? ["--secrets-file", step.transferSecrets] : []),
        ...accountCtx.profileArgs,
      ], { cwd, extraEnv: accountCtx.extraEnv });
    }

    if (!args.has("--skip-bootstrap")) {
      await guardAgent();
      const gatewayOrigin = envMap.GATEWAY_PUBLIC_URL || "https://api.xiaodongding.dpdns.org";
      console.log(`5/5 Bootstrapping managed D1 cluster & service configurations via ${gatewayOrigin}...`);
      const token = signClusterGatewayToken(envMap.CLUSTER_INTERNAL_SECRET);
      const res = await fetch(`${gatewayOrigin.replace(/\/+$/, "")}/internal/admin/bootstrap-config`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-dinqor-service-token": token,
        },
        body: "{}",
      });
      const json = await res.json().catch(() => null);
      if (!res.ok) {
        console.warn(`Warning: Cluster config bootstrap returned HTTP ${res.status}:`, json);
      } else {
        console.log("  -> Managed cluster & service configurations synchronized:", JSON.stringify(json?.data ?? json));
      }
    }

    console.log("\nSelected Workers deployed.");
  } finally {
    for (const tempPath of tempFiles) {
      try {
        await unlink(tempPath);
      } catch {
        // Ignore already-deleted ephemeral config.
      }
    }
  }
}

await main();
