export interface DomainProvider {
  id: string;
  name: string;
  consoleUrl: string;
  account: string;
  defaultRecipient: string;
  encryptedPassword: string | null;
  revision: number;
}
export interface DomainProviderRepository {
  list(): Promise<DomainProvider[]>;
  find(id: string): Promise<DomainProvider | null>;
  save(row: DomainProvider, expectedRevision: number, now: string): Promise<boolean>;
  remove(id: string, revision: number): Promise<boolean>;
  recordCredentialRead(id: string, actorId: number, now: string): Promise<void>;
}
export interface DomainCredentialCipher {
  encrypt(id: string, plaintext: string): Promise<string>;
  decrypt(id: string, ciphertext: string): Promise<string>;
}
