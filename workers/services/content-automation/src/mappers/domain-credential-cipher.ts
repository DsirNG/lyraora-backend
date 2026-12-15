import { deriveMasterSubkey } from "@dinqor/worker-runtime";
import type { DomainCredentialCipher } from "../interfaces/domain-provider-repository.js";
const encode = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const decode = (text: string) => Uint8Array.from(atob(text), c => c.charCodeAt(0));
/** Dedicated derived key and record-bound AAD prevent ciphertext reuse across accounts. */
export class AesDomainCredentialCipher implements DomainCredentialCipher {
  constructor(private readonly masterKey?: string) {}
  private async key() {
    const encoded = await deriveMasterSubkey(this.masterKey,"domain-provider-credentials:v1");
    if (!encoded) throw new Error("Credential encryption unavailable");
    return crypto.subtle.importKey("raw",decode(encoded).buffer as ArrayBuffer,"AES-GCM",false,["encrypt","decrypt"]);
  }
  private aad(id: string) { return new TextEncoder().encode(`domain-provider:${id}:v1`); }
  async encrypt(id: string, plaintext: string) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ciphertext = await crypto.subtle.encrypt({ name:"AES-GCM",iv,additionalData:this.aad(id) },await this.key(),new TextEncoder().encode(plaintext));
    return `v1.${encode(iv)}.${encode(new Uint8Array(ciphertext))}`;
  }
  async decrypt(id: string, ciphertext: string) {
    const [version,iv,data,extra] = ciphertext.split(".");
    if (version !== "v1" || !iv || !data || extra) throw new Error("Invalid credential ciphertext");
    const plain = await crypto.subtle.decrypt({name:"AES-GCM",iv:decode(iv).buffer as ArrayBuffer,additionalData:this.aad(id)},await this.key(),decode(data).buffer as ArrayBuffer);
    return new TextDecoder().decode(plain);
  }
}
