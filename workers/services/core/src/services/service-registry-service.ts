import { managedProbeMove } from "@dinqor/worker-runtime/agent-topology";
import type { HealthProbe, RegisteredService, RegistryInput, ServiceRegistryRepository } from "../interfaces/service-registry.js";
import { permittedHealthUrl } from "./service-health-policy.js";

export function registryStatus(service: RegisteredService, now: number) {
  if (service.lifecycle !== "active") return service.lifecycle;
  if (now > Date.parse(service.lastCheckedAt || service.updatedAt) + Math.max(180, service.intervalSeconds * 3) * 1000) return "offline";
  if (!service.lastCheckedAt) return "unknown";
  if (service.failures >= service.failureThreshold) return "unavailable";
  return service.failures > 0 ? "degraded" : "ready";
}

export class ServiceRegistryService {
  constructor(private readonly repository: ServiceRegistryRepository, private readonly probe: HealthProbe,
    private readonly allowedHosts: string, private readonly clock: () => number = Date.now) {}
  async list() {
    return { services: (await this.repository.list()).map(service => this.view(service)),
      allowedHosts: this.allowedHosts.split(",").map(host => host.trim()).filter(Boolean) };
  }
  private view(service: RegisteredService) {
    const { leaseToken: _lease, ...safe } = service;
    return { ...safe, status: registryStatus(service, this.clock()) };
  }
  async history(id: string) {
    return await this.repository.find(id) ? this.repository.history(id) : null;
  }
  async save(body: Record<string, unknown>, actor: number, id?: string) {
    const text = (key: string, max: number, required = true) => typeof body[key] === "string" && (body[key] as string).trim().length <= max && (!required || (body[key] as string).trim().length > 0);
    const healthUrl = permittedHealthUrl(body.healthUrl, this.allowedHosts);
    if (!text("name", 80) || !text("environment", 40) || !text("owner", 100) || !text("description", 500, false)
      || !healthUrl || !["active", "paused", "disabled"].includes(String(body.lifecycle))
      || !Number.isInteger(body.intervalSeconds) || Number(body.intervalSeconds) < 60 || Number(body.intervalSeconds) > 3600
      || !Number.isInteger(body.failureThreshold) || Number(body.failureThreshold) < 1 || Number(body.failureThreshold) > 10
      || (id && (!Number.isSafeInteger(body.revision) || Number(body.revision) < 1))) return "invalid";
    const input: RegistryInput = { name: String(body.name).trim(), environment: String(body.environment).trim(),
      owner: String(body.owner).trim(), description: String(body.description).trim(), healthUrl,
      intervalSeconds: Number(body.intervalSeconds), failureThreshold: Number(body.failureThreshold), lifecycle: body.lifecycle as RegistryInput["lifecycle"] };
    const serviceId = id || crypto.randomUUID();
    if (id && !(await this.repository.find(id))) return "missing";
    const saved = await this.repository.save(serviceId, input, id ? Number(body.revision) : null, actor, new Date(this.clock()).toISOString());
    return saved ? this.view((await this.repository.find(serviceId))!) : "conflict";
  }
  async remove(id: string, revision: number, actor: number) {
    if (!Number.isSafeInteger(revision) || revision < 1) return "invalid";
    const service = await this.repository.find(id);
    if (!service || service.lifecycle === "removed") return "missing";
    return await this.repository.save(id, { ...service, lifecycle: "removed" }, revision, actor, new Date(this.clock()).toISOString()) ? "removed" : "conflict";
  }
  async autoRegister(entries: Array<Record<string, unknown>>, actor: number) {
    const existing = await this.repository.list();
    const existingByKey = new Map<string, Omit<RegisteredService, "leaseToken">>(
      existing.map(item => [`${item.environment.toLowerCase()}|${item.name.toLowerCase()}`, item]),
    );
    const registered: string[] = [];
    const skipped: string[] = [];
    const moved: string[] = [], review: string[] = [];
    const relocating = entries.filter(item => item.previousHealthUrl !== undefined);
    let needsProbe = false;
    for (const raw of entries) {
      const name = typeof raw.name === "string" ? raw.name.trim() : "";
      const environment = typeof raw.environment === "string" ? raw.environment.trim() : "production";
      if (!name) continue;
      const key = `${environment.toLowerCase()}|${name.toLowerCase()}`;
      const targetInterval =
        typeof raw.intervalSeconds === "number" && Number.isInteger(raw.intervalSeconds)
          ? raw.intervalSeconds
          : 1800;
      const current = existingByKey.get(key);
      if (raw.previousHealthUrl !== undefined) {
        // Never use the legacy interval upgrade to overwrite an operator-edited probe during a move.
        if (environment !== "production" || raw.owner !== "dinqor-cluster" ||
            !managedProbeMove(name, raw.previousHealthUrl, raw.healthUrl) ||
            !permittedHealthUrl(raw.healthUrl, this.allowedHosts)) {
          review.push(name);
          continue;
        }
        if (current) {
          if (current.owner !== raw.owner || current.name !== name || current.environment !== environment) {
            review.push(name);
          } else if (current.healthUrl === raw.healthUrl) {
            skipped.push(name);
          } else if (current.healthUrl !== raw.previousHealthUrl) {
            review.push(name);
          } else {
            const saved = await this.save({ ...current, healthUrl: raw.healthUrl }, actor, current.id);
            if (typeof saved === "object") {
              existingByKey.set(key, saved);
              moved.push(name);
              needsProbe = true;
            } else review.push(name);
          }
          continue;
        }
      }
      if (current) {
        if (
          current.owner === "dinqor-cluster" &&
          current.intervalSeconds === 60 &&
          targetInterval > 60
        ) {
          const upgraded = await this.save({
            name: current.name,
            environment: current.environment,
            owner: current.owner,
            description: typeof raw.description === "string" ? raw.description : current.description,
            healthUrl: typeof raw.healthUrl === "string" ? raw.healthUrl : current.healthUrl,
            intervalSeconds: targetInterval,
            failureThreshold:
              typeof raw.failureThreshold === "number" ? raw.failureThreshold : current.failureThreshold,
            lifecycle: current.lifecycle,
            revision: current.revision,
          }, actor, current.id);
          if (typeof upgraded === "object") {
            existingByKey.set(key, upgraded);
            needsProbe = true;
          }
        }
        skipped.push(name);
        continue;
      }
      const saved = await this.save({
        owner: "dinqor-cluster",
        description: "",
        intervalSeconds: targetInterval,
        failureThreshold: 3,
        lifecycle: "active",
        ...raw,
        name,
        environment,
      }, actor);
      if (typeof saved === "object") {
        existingByKey.set(key, saved);
        registered.push(name);
        needsProbe = true;
      } else if (raw.previousHealthUrl !== undefined) {
        review.push(name);
      } else {
        skipped.push(name);
      }
    }
    if (needsProbe) {
      await this.run();
    }
    if (!relocating.length) return { registered, skipped };
    // Re-read once after all conditional updates. A successful insert or stale skipped row alone
    // is not a receipt for this batch, and a concurrent operator edit must block acceptance.
    const final = await this.repository.list();
    const verified: string[] = [];
    for (const { name, healthUrl } of relocating) {
      if (typeof name !== "string" || review.includes(name)) continue;
      const matches = final.filter(row => row.name === name && row.environment === "production");
      if (matches.length === 1 && matches[0].owner === "dinqor-cluster" && matches[0].healthUrl === healthUrl) {
        verified.push(name);
      } else review.push(name);
    }
    return { registered, skipped, moved, review, verified };
  }
  async run() {
    const now = this.clock();
    const claimed = await this.repository.claim(new Date(now).toISOString(), new Date(now + 45000).toISOString(), crypto.randomUUID());
    // Ten simultaneous probes; one failed persistence operation must not abort the rest of the batch.
    for (let i = 0; i < claimed.length; i += 10) {
      const results = await Promise.allSettled(claimed.slice(i, i + 10).map(async service => {
        const result = { ...await this.probe.check(service.healthUrl), checkedAt: new Date(this.clock()).toISOString() };
        await this.repository.complete(service, result, new Date(this.clock() + service.intervalSeconds * 1000).toISOString());
      }));
      if (results.some(result => result.status === "rejected")) console.warn("service_registry_probe_persistence_failed");
    }
    await this.repository.cleanup(new Date(now - 30 * 86400000).toISOString());
  }
}
