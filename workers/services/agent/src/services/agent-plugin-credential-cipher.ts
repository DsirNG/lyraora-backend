/** Minimal env slice needed to encrypt third-party plugin tokens at rest. */
export interface AgentPluginCipherEnvironment {
  AGENT_PLUGIN_CREDENTIAL_ENCRYPTION_KEY?: string;
  AGENT_MCP_CREDENTIAL_ENCRYPTION_KEY?: string;
}

const AAD = new TextEncoder().encode("agent-plugin:token:v1");

function decodeBase64(value: string): Uint8Array {
  return Uint8Array.from(atob(value), (character) => character.charCodeAt(0));
}

function encodeBase64(value: Uint8Array): string {
  let binary = "";
  for (const byte of value) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/** AES-GCM envelope for OAuth tokens: `base64(iv).base64(ciphertext)` bound to a fixed purpose label. */
export class AgentPluginCredentialCipher {
  private keyPromise: Promise<CryptoKey> | null = null;

  constructor(private readonly env: AgentPluginCipherEnvironment) {}

  /** True when a valid 32-byte Base64 key is configured; never throws. */
  get configured(): boolean {
    try {
      return this.rawKey().byteLength === 32;
    } catch {
      return false;
    }
  }

  async encrypt(plaintext: string): Promise<string> {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const encrypted = new Uint8Array(await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: AAD }, await this.key(), new TextEncoder().encode(plaintext)));
    return `${encodeBase64(iv)}.${encodeBase64(encrypted)}`;
  }

  async decrypt(ciphertext: string): Promise<string> {
    const [ivText, dataText] = ciphertext.split(".", 2);
    if (!ivText || !dataText) throw new Error("Invalid plugin credential ciphertext");
    const iv = decodeBase64(ivText);
    const data = decodeBase64(dataText);
    const plaintext = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: iv.buffer as ArrayBuffer, additionalData: AAD }, await this.key(), data.buffer as ArrayBuffer);
    return new TextDecoder("utf-8", { fatal: true }).decode(plaintext);
  }

  private rawKey(): Uint8Array {
    const secret = this.env.AGENT_PLUGIN_CREDENTIAL_ENCRYPTION_KEY ?? this.env.AGENT_MCP_CREDENTIAL_ENCRYPTION_KEY;
    if (!secret) throw new Error("Plugin credential encryption key is not configured");
    return decodeBase64(secret);
  }

  private key(): Promise<CryptoKey> {
    this.keyPromise ??= (async () => {
      const raw = this.rawKey();
      if (raw.byteLength !== 32) throw new Error("Plugin credential encryption key must be 32 bytes");
      const bytes = new Uint8Array(32);
      bytes.set(raw);
      return crypto.subtle.importKey("raw", bytes.buffer as ArrayBuffer, "AES-GCM", false, ["encrypt", "decrypt"]);
    })();
    return this.keyPromise;
  }
}
