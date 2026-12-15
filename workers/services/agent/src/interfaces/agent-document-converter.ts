/** Storage-independent Word bytes to PDF boundary. */
export interface AgentDocumentConverter {
  convert(bytes: Uint8Array, format: "doc" | "docx"): Promise<Uint8Array>;
}

export interface AgentDocumentService extends AgentDocumentConverter {
  generate(content: string, format: "docx" | "pdf", title?: string, signal?: AbortSignal): Promise<Uint8Array>;
  info(): Promise<{ status: string; version: string; capabilities: string[] }>;
}
