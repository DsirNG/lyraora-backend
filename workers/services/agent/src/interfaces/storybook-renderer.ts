export interface StorybookRenderer {
  render(book:unknown, signal:AbortSignal):Promise<Uint8Array>;
}
