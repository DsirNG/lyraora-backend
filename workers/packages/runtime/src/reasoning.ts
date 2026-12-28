// Wire values accepted by the two OpenAI-compatible protocols. A model supports a subset.
// https://developers.openai.com/api/docs/guides/reasoning
export const effortOrder = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type Effort = typeof effortOrder[number];
export function isEffort(value: unknown): value is Effort {
  return effortOrder.some(level => level === value);
}
export function isEffortList(value: unknown): value is Effort[] {
  return Array.isArray(value) && value.length <= effortOrder.length && value.every(isEffort)
    && new Set(value).size === value.length;
}

/** Explicit provider settings take precedence, including [] for no adjustable effort. */
export function modelEfforts(model: string, apiStyle: string, override?: unknown): Effort[] {
  if (isEffortList(override)) return effortOrder.filter(level => override.includes(level));
  const id = model.trim().toLowerCase().replace(/^openai\//, "").replace(/-\d{4}-\d{2}-\d{2}$/, "");
  const chat = apiStyle === "CHAT_COMPLETIONS";
  if (/^gpt-(?:5\.6(?:-sol|-luna|-terra)?|6(?:\.1-terra|-luna|-sol))$/.test(id)) {
    // Agent requests include tools. GPT-6 Sol and Luna Chat Completions require none for tool calls.
    if (chat && (id === "gpt-6-luna" || id === "gpt-6-sol")) return ["none"];
    return ["none", "low", "medium", "high", "xhigh", "max"];
  }
  if (/^gpt-6(?:(?:\.2|\.3)?-astra|(?:\.1|\.2)-sol)$/.test(id)) {
    return chat && id === "gpt-6.3-astra" ? ["low", "medium", "high", "xhigh"]
      : ["low", "medium", "high", "xhigh", "max"];
  }
  if (id === "gpt-5.2-pro") return ["medium", "high", "xhigh"];
  if (/^gpt-5\.(?:2|4(?:-mini|-nano)?|5)$/.test(id)) return ["none", "low", "medium", "high", "xhigh"];
  if (id === "gpt-5.1") return ["none", "low", "medium", "high"];
  if (/^gpt-5(?:-mini|-nano)?$/.test(id)) return ["minimal", "low", "medium", "high"];
  if (/^(?:o1|o3|o3-mini|o4-mini)$/.test(id)) return ["low", "medium", "high"];
  // Unknown aliases must be configured by their provider. Do not guess from display names.
  return [];
}
