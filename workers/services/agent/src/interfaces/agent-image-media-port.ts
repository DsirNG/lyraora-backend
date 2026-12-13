export interface AgentImageAsset {
  id: number;
  url: string;
  publicUrl?: string;
  width: number | null;
  height: number | null;
  contentType: string;
  originalName?: string;
  size?: number;
}

export interface AgentImageMediaPort {
  recordGenerated(
    userId: number,
    originalName: string,
    contentType: string,
    bytes: Uint8Array,
    generationMeta: string,
  ): Promise<AgentImageAsset>;
  findOwned(userId: number, id: number): Promise<AgentImageAsset | null>;
  /** Original bytes of an owned asset, for forwarding it to a provider that edits images. */
  readOwned(userId: number, id: number, signal?: AbortSignal): Promise<{ bytes: Uint8Array; contentType: string } | null>;
}
