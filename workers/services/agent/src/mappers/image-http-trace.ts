import type { D1Binding } from "@dinqor/worker-runtime";
import type { AgentImageTask } from "../interfaces/agent-image-task.js";

// Capture at the HTTP boundary, not in chat events or model context. Only allowlisted fields persist.
export function tracedImageFetch(
  db: D1Binding,
  task: AgentImageTask & { nextIndex?: number },
  sourceUrl?: string,
  transport: typeof fetch = fetch.bind(globalThis),
): typeof fetch {
  return async (url, init) => {
    const start = Date.now();
    const endpoint = new URL(String(url));
    const body = init?.body;
    const fields: Record<string, unknown> = {};
    if (body instanceof FormData) {
      body.forEach((v, k) => {
        if (["image", "mask", "model", "prompt", "size", "n"].includes(k))
          fields[k] =
            typeof v === "string"
              ? v
              : {
                  file: v.name,
                  type: v.type,
                  bytes: v.size,
                  transfer: "binary",
                };
      });
    } else if (typeof body === "string") {
      const json = JSON.parse(body);
      for (const k of [
        "model",
        "prompt",
        "messages",
        "modalities",
        "size",
        "n",
        "output_format",
        "frame_count",
        "frame_duration_ms",
        "response_format",
      ])
        if (k in json) fields[k] = json[k];
    }
    const request = {
      method: init?.method,
      url:
        endpoint.origin +
        endpoint.pathname.replace(/\/[^/]{32,}(?=\/)/g, "/[redacted]"),
      contentType:
        body instanceof FormData ? "multipart/form-data" : "application/json",
      fields,
    };
    let response: Response | undefined;
    try {
      response = await transport(url, init);
      return response;
    } finally {
      const id =
        response?.headers.get("x-request-id") ??
        response?.headers.get("request-id");
      const trace = {
        index: task.nextIndex ?? 0,
        request,
        ...(sourceUrl &&
        /^https:\/\/api\.xiaodongding\.dpdns\.org\/api\/public\/blog\/media\/[a-zA-Z0-9./-]+$/.test(
          sourceUrl,
        )
          ? { sourceUrl }
          : {}),
        response: {
          status: response?.status ?? null,
          durationMs: Date.now() - start,
          requestId: id && /^[\w.:_-]{1,128}$/.test(id) ? id : null,
        },
      };
      try {
        await db
          .prepare(
            `INSERT INTO agent_image_http_trace(conversation_id,run_version,invocation_id,trace_json) VALUES(?,?,?,?)`,
          )
          .bind(
            task.conversationId,
            task.runVersion,
            task.invocationId ||
              `image-${task.conversationId}-${task.runVersion}`,
            JSON.stringify(trace),
          )
          .run();
      } catch {
        console.warn("image.trace.unavailable", {
          conversationId: task.conversationId,
        });
      }
    }
  };
}
