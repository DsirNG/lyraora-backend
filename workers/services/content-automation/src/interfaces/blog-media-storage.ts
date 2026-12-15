export interface StoredBlogMedia {
  url: string;
  storedName: string;
}

export interface BlogMediaStorage {
  signedUrl?(objectKey: string): Promise<string>;
  upload(objectKey: string, bytes: Uint8Array, contentType: string, purpose?: "blog.media" | "agent.image" | "agent.attachment-image"): Promise<StoredBlogMedia>;
  read(objectKey: string): Promise<{ body: ReadableStream<Uint8Array> } | null>;
  delete(objectKey: string): Promise<void>;
}
