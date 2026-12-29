function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function index(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function summaryText(part: unknown) {
  return record(part) && (part.type === "summary_text" || part.type === undefined) ? part.text : undefined;
}

/** Merge public Responses summaries by output item and paragraph. A stream may
 * send just a heading before delivering the complete paragraph in a snapshot. */
export class ResponseReasoningSummary {
  private readonly outputs = new Map<number, Map<number, string>>();
  private readonly active = new Map<number, number>();
  private size = 0;

  constructor(private readonly limit: number) {}

  accept(event: Record<string, unknown>) {
    const output = index(event.output_index) ?? 0;
    const part = index(event.summary_index) ?? this.active.get(output) ?? 0;
    switch (event.type) {
      case "response.reasoning_summary_part.added":
        if (this.active.size < this.limit) this.active.set(output, part);
        break;
      case "response.reasoning_summary_text.delta":
        this.write(output, part, event.delta, true);
        break;
      case "response.reasoning_summary_text.done":
        this.write(output, part, event.text);
        break;
      case "response.reasoning_summary_part.done":
        this.write(output, part, summaryText(event.part));
        break;
      case "response.output_item.done":
        this.item(output, event.item);
        break;
      case "response.completed":
      case "response.incomplete":
        if (record(event.response) && Array.isArray(event.response.output)) {
          event.response.output.forEach((item, i) => this.item(i, item));
        }
    }
  }

  private item(output: number, item: unknown) {
    if (record(item) && item.type === "reasoning" && Array.isArray(item.summary)) {
      item.summary.forEach((part, i) => this.write(output, i, summaryText(part)));
    }
  }

  private write(output: number, part: number, text: unknown, delta = false) {
    if (typeof text !== "string" || !text || this.size >= this.limit) return;
    const parts = this.outputs.get(output) ?? new Map<number, string>();
    const previous = parts.get(part) ?? "";
    // A repeated or abbreviated snapshot must not duplicate or truncate streamed text.
    if (!delta && (!text.trim() || previous.startsWith(text))) return;
    const available = this.limit - this.size;
    const value = delta ? previous + text.slice(0, available) : text.slice(0, previous.length + available);
    this.size += value.length - previous.length;
    parts.set(part, value);
    this.outputs.set(output, parts);
  }

  text() {
    return [...this.outputs].sort(([a], [b]) => a - b)
      .flatMap(([, parts]) => [...parts].sort(([a], [b]) => a - b).map(([, text]) => text.trim()))
      .filter(Boolean).join("\n\n").slice(0, this.limit);
  }
}
