import type { AgentInputMessage } from "../services/agent-context-engine.js";

// Only transform signed, platform-owned attachments. Keep original URLs for tools and history.
export async function visionInputs(messages: AgentInputMessage[], signal: AbortSignal) {
  const inputs = new Map<string, string>();
  let remaining = 3 * 1024 * 1024;
  for (const message of [...messages].reverse()) {
    if (message.role !== "user") continue;
    for (const file of message.attachments ?? []) {
      if (inputs.size >= 3 || remaining <= 0) return inputs;
      if (!file.mediaAssetId || !/^image\/(png|jpeg|webp)$/i.test(file.contentType) || inputs.has(file.url)) continue;
      let url: URL;
      try { url = new URL(file.url); } catch { continue; }
      if (url.origin !== "https://api-ppt.dsircity.top" || !url.pathname.startsWith("/v1/local-media/") ||
          !url.searchParams.has("sig") || !url.searchParams.has("exp") || url.searchParams.has("dl")) continue;
      url.searchParams.set("preview", "vision");
      try {
        const res = await fetch(url, { redirect:"manual", signal: AbortSignal.any([signal, AbortSignal.timeout(12000)]) });
        const size = Number(res.headers.get("content-length"));
        if (!res.ok || res.headers.get("content-type") !== "image/jpeg" || !(size > 0 && size <= remaining)) {
          await res.body?.cancel();
          continue;
        }
        const bytes = new Uint8Array(await res.arrayBuffer());
        if (bytes.length !== size || bytes[0] !== 255 || bytes[1] !== 216) continue;
        let binary = "";
        for (let offset = 0; offset < bytes.length; offset += 8192) {
          binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
        }
        inputs.set(file.url, "data:image/jpeg;base64," + btoa(binary));
        remaining -= bytes.length;
      } catch {
        signal.throwIfAborted();
        // An unreachable preview host can still be reached by the model provider.
        inputs.set(file.url, url.href);
      }
    }
  }
  return inputs;
}
