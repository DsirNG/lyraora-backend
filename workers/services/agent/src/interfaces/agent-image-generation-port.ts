import type { AgentImageModelEndpoint } from "./agent-image-model-gateway.js";

export interface AgentReferenceImageInput {
  bytes: Uint8Array;
  contentType: string;
}

export interface AgentImageGenerationOptions {
  outputFormat: "png" | "gif";
  size?: string;
  frameCount?: number;
  frameDurationMs?: number;
  referenceImages?: AgentReferenceImageInput[];
}

export interface AgentGeneratedImage {
  bytes: Uint8Array;
  contentType: string;
  extension: string;
  model: string;
  size: string;
  usage: { inputTokens: number; outputTokens: number; cachedTokens: number };
  animation?: { frameCount: number; durationMs: number; width: number; height: number };
}

export interface AgentImageGenerationPort {
  generate(endpoint: AgentImageModelEndpoint, prompt: string, options?: AgentImageGenerationOptions): Promise<AgentGeneratedImage>;
  /** Edits an existing image; the provider repaints the mask region and keeps the rest. */
  edit(endpoint: AgentImageModelEndpoint, input: AgentImageEditInput): Promise<AgentGeneratedImage>;
}

export interface AgentImageEditInput {
  image: AgentReferenceImageInput;
  /** Optional extra reference images (character/prop/style anchors) composited alongside the primary image. */
  referenceImages?: AgentReferenceImageInput[];
  /** Transparent pixels mark the region to repaint. Omit to let the model decide from the prompt. */
  mask?: AgentReferenceImageInput;
  prompt: string;
  size?: string;
}
