export interface AgentAttachmentRecord {
  id: number;
  userId: number;
  objectKey: string;
  name: string;
  contentType: string;
  size: number;
  mediaAssetId: number | null;
  createdAt: string;
}

export interface AgentAttachmentReference {
  id: number;
  url: string;
  name: string;
  contentType: string;
  size: number;
  mediaAssetId?: number;
}

/**
 * What the model can actually see of one attachment.
 *
 * - `image`: sent as a native image block (every supported API style accepts images).
 * - `audio`: audio attachment inspectable on demand via `read_audio` or `transcribe_music`.
 * - `text`: the worker extracted the text itself; it is inlined into the prompt.
 * - `file`: no server-side text. Responses may still pass the original as `input_file`;
 *   Chat Completions cannot, so the model is told the attachment is unreadable.
 */
export interface AgentAttachmentModelContext {
  kind: "image" | "audio" | "text" | "file";
  text?: string;
  /** Characters extracted before the prompt budget was applied. */
  chars?: number;
  truncated?: boolean;
  reason?: "unsupported_format" | "corrupt_document" | "no_text" | "read_failed" | "budget_exhausted";
}

export interface AgentModelAttachment extends AgentAttachmentReference {
  model: AgentAttachmentModelContext;
}

export interface AgentAttachmentRepository {
  create(input: Omit<AgentAttachmentRecord, "id" | "createdAt">): Promise<AgentAttachmentRecord | null>;
  findOwned(userId: number, id: number): Promise<AgentAttachmentRecord | null>;
  findOwnedMany(userId: number, ids: number[]): Promise<AgentAttachmentRecord[]>;
}

export interface AgentAttachmentStorage {
  stageInput?(scope:import('./agent-code-sandbox.js').TransferScope, source:{fileId:string}|{mediaKey:string}, signal?:AbortSignal):Promise<{transfer:import('./agent-code-sandbox.js').TransferReceipt;contentType:string}|null>;
  importZip?(scope:import('./agent-code-sandbox.js').TransferScope, name:string, transfer:import('./agent-code-sandbox.js').TransferReceipt, signal?:AbortSignal):Promise<{objectKey:string;name:string;contentType:string;size:number}>;
  /** Managed storage validates extensions against the configured purpose rule. */
  readonly usesConfiguredFileRules?: boolean;
  write(objectKey: string, bytes: Uint8Array, contentType: string, signal?: AbortSignal, name?: string): Promise<void | string>;
  generateDocument?(userId: number, name: string, format: "docx" | "pdf", content: string, signal?: AbortSignal): Promise<{
    objectKey: string; name: string; contentType: string; size: number;
  }>;
  delete(objectKey: string): Promise<void>;
  signedReadUrl(objectKey: string, options?: { currentBucketOnly?: boolean }): Promise<string>;
  read(objectKey: string, maxBytes: number): Promise<Uint8Array>;
  openReadStream?(objectKey: string, maxBytes: number, signal?: AbortSignal): Promise<ReadableStream<Uint8Array>>;
}
