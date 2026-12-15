export type RegistryLifecycle = "active" | "paused" | "disabled" | "removed";
export interface RegistryInput {
  name: string;
  environment: string;
  owner: string;
  description: string;
  healthUrl: string;
  intervalSeconds: number;
  failureThreshold: number;
  lifecycle: RegistryLifecycle;
}
export interface RegisteredService extends RegistryInput {
  id: string;
  revision: number;
  failures: number;
  lastCheckedAt: string | null;
  lastSuccessAt: string | null;
  latencyMs: number | null;
  httpStatus: number | null;
  reason: string | null;
  nextCheckAt: string;
  leaseToken: string | null;
  updatedAt: string;
}
export interface ProbeResult {
  checkedAt: string;
  success: boolean;
  latencyMs: number;
  httpStatus: number | null;
  reason: string;
}
export interface ServiceRegistryRepository {
  list(): Promise<RegisteredService[]>;
  find(id: string): Promise<RegisteredService | null>;
  save(id: string, input: RegistryInput, revision: number | null, actor: number, now: string): Promise<boolean>;
  history(id: string): Promise<ProbeResult[]>;
  claim(now: string, leaseUntil: string, token: string): Promise<RegisteredService[]>;
  complete(service: RegisteredService, result: ProbeResult, next: string): Promise<void>;
  cleanup(cutoff: string): Promise<void>;
}
export interface HealthProbe {
  check(url: string): Promise<Omit<ProbeResult, "checkedAt">>;
}
