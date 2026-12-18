export type VerificationMailResult = "sent" | "unconfigured" | "failed";

export interface VerificationMailRepository {
  deliver(email: string, code: string, purpose: string): Promise<VerificationMailResult>;
}
