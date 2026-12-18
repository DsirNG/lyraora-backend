export interface VerificationMailPort {
  isConfigured(): boolean;
  send(email: string, code: string, purpose: string): Promise<boolean>;
}
