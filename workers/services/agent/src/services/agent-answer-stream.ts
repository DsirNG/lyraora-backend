/** Pushes provisional text immediately; checkpoints remain ordered and replayable. */
export class AgentAnswerStream {
  private pending = "";
  private offset = 0;
  private writing: Promise<void> | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private failure: unknown;

  constructor(
    private readonly preview: (offset: number, text: string) => void,
    private readonly checkpoint: (text: string) => Promise<void>,
    private readonly onFailure: () => void,
    private readonly flushIntervalMs = 120,
  ) {}

  push(text: string): void {
    if (this.failure) throw this.failure;
    if (!text) return;
    this.preview(this.offset, text);
    this.offset += text.length;
    this.pending += text;
    // Count from the first pending token, even during a slow write. A busy
    // stream must not turn every database round trip into another write.
    if (this.offset === text.length || this.pending.length >= 512) this.startWrite();
    else if (!this.timer) this.timer = setTimeout(() => {
      this.timer = undefined;
      this.startWrite();
    }, this.flushIntervalMs);
  }

  private startWrite(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    if (this.writing || !this.pending || this.failure) return;
    const text = this.pending;
    this.pending = "";
    this.writing = (async () => { await this.checkpoint(text); })().catch((error: unknown) => {
      this.failure = error;
      if (this.timer) clearTimeout(this.timer);
      this.timer = undefined;
      this.onFailure();
    }).finally(() => {
      this.writing = null;
      if (this.pending && !this.timer && !this.failure) this.startWrite();
    });
  }

  /** Must settle before any tool or terminal event advances the durable cursor. */
  async flush(): Promise<void> {
    while (!this.failure && (this.pending || this.writing)) {
      this.startWrite();
      await this.writing;
    }
    if (this.failure) throw this.failure;
  }
}
