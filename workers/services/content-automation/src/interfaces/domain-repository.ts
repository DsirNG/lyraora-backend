export interface ManagedDomain {
  id: string;
  name: string;
  registrar: string;
  providerId: string | null;
  expiresOn: string;
  renewalOn: string;
  recipient: string;
  renewalUrl: string;
  notes: string;
  enabled: boolean;
  revision: number;
  status: "PENDING" | "SENDING" | "SENT" | "FAILED";
  attempts: number;
  nextAttemptAt: string;
  sentAt: string | null;
  lease: string | null;
}
export type DomainInput = Pick<ManagedDomain, "name" | "registrar" | "providerId" | "expiresOn" | "renewalOn" | "recipient" | "renewalUrl" | "notes" | "enabled">;
export interface DomainRepository {
  list(): Promise<ManagedDomain[]>;
  save(id: string, revision: number, input: DomainInput, now: string): Promise<boolean>;
  remove(id: string, revision: number): Promise<boolean>;
  claim(now: string): Promise<ManagedDomain[]>;
  finish(domain: ManagedDomain, success: boolean, now: string): Promise<void>;
}
