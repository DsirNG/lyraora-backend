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
        if (k === "image[]") {
          const entry = typeof v === "string"
            ? v
            : { file: v.name, type: v.type, bytes: v.size, transfer: "binary" };
          const list = Array.isArray(fields["image[]"]) ? (fields["image[]"] as unknown[]) : [];
          list.push(entry);
          fields["image[]"] = list;
        } else if (["image", "mask", "model", "prompt", "size", "n"].includes(k))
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
      ]) {
        if (!(k in json)) continue;
        if (k === "messages" && Array.isArray(json.messages)) {
          fields.messages = json.messages.map((msg: unknown) => {
            if (!msg || typeof msg !== "object" || Array.isArray(msg)) return msg;
            const record = msg as Record<string, unknown>;
            if (!Array.isArray(record.content)) return record;
            return {
              ...record,
              content: record.content.map((part: unknown) => {
                if (!part || typeof part !== "object" || Array.isArray(part)) return part;
                const item = part as Record<string, unknown>;
                const imageObj = item.image_url && typeof item.image_url === "object" && !Array.isArray(item.image_url)
                  ? (item.image_url as Record<string, unknown>)
                  : null;
                const rawUrl = typeof imageObj?.url === "string" ? imageObj.url : "";
                const dataMatch = /^data:(image\/[a-z0-9.+-]+);base64,([a-z0-9+/=]+)$/i.exec(rawUrl);
                if (dataMatch) {
                  return {
                    type: item.type ?? "image_url",
                    contentType: dataMatch[1]!.toLowerCase(),
                    base64Length: dataMatch[2]!.length,
                    transfer: "inline-base64",
                  };
                }
                return part;
              }),
            };
          });
        } else {
          fields[k] = json[k];
        }
      }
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
