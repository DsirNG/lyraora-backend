import type { PresentationDeck } from "../interfaces/agent-presentation.js";
import { directPresentation } from "./agent-presentation-director.js";

function draftRecord(value:unknown): value is Record<string,unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

// Preserve the full geometry. Cropping before rendering changes curves and image framing.
function fitDraftElement(raw: unknown, chart: boolean): unknown {
  if (!draftRecord(raw) || typeof raw.type !== "string") return raw;
  const item: Record<string, unknown> = raw.shape === undefined && ["rect", "ellipse", "line"].includes(raw.type)
    ? { ...raw, type: "shape", shape: raw.type } : raw;
  if (chart) return item;
  const { x, y, width, height } = item;
  if (typeof x !== "number" || typeof y !== "number" || typeof width !== "number" || typeof height !== "number"
      || ![x, y, width, height].every(Number.isFinite)) return item;
  const line = item.type === "shape" && item.shape === "line";
  const w = line && width === 0 && height >= 1 ? 1 : width;
  const h = line && height === 0 && width >= 1 ? 1 : height;
  if (w < 1 || h < 1 || w > 2560 || h > 1440) return item;
  // A translucent background year is still editable text. Keep the complete string.
  const watermark = item.type === "text" && typeof item.opacity === "number" && item.opacity < 0.35
    && typeof item.text === "string" && /^\d{4}$/.test(item.text.trim());
  const fitted = watermark && typeof item.fontSize === "number" && item.fontSize > 160 && item.fontSize <= 320
    ? { ...item, fontSize: 160 } : item;
  return w === width && h === height ? fitted : { ...fitted, width: w, height: h };
}

// Only new model drafts pass through this adapter. The normal tool schema and
// the renderer limits still apply to the result. Never alter saved slide edits.
export function normalizePresentationDraft(value:unknown): unknown {
  if (!draftRecord(value) || !Array.isArray(value.slides) || value.slides.length > 20) return value;
  return {...value, slides:value.slides.map(raw => {
    if (!draftRecord(raw)) return raw;
    const slide = {...raw};
    if (Array.isArray(raw.elements) && raw.elements.length <= 200) {
      slide.elements = raw.elements.map(item => fitDraftElement(item, Boolean(raw.chart)));
      // A fully typeset cover already includes the model's title and photo.
      // Compiling a second hero template would discard the authored scene.
      if (raw.layout === "hero" && raw.elements.some(e=>draftRecord(e) && e.type==="image")
          && raw.elements.some(e=>draftRecord(e) && e.type==="text" && typeof e.text==="string" && e.text.trim())
          && !raw.blocks && !raw.chart && !raw.stats) slide.layout = "canvas";
    }
    if (typeof raw.kicker === "string" && raw.kicker.length > 28 && raw.kicker.length <= 120
        && (raw.notes === undefined || typeof raw.notes === "string")) {
      const notes = [raw.notes,raw.kicker].filter(Boolean).join("\n\n");
      if (notes.length <= 2000) {
        slide.notes = notes;
        const prefix = raw.kicker.slice(0,27).replace(/[\uD800-\uDBFF]$/, "").trimEnd();
        slide.kicker = prefix.replace(/\s+\S+$/, "") + "…";
      }
    }
    return slide;
  })};
}

/** Preserve the Agent's plan. Technical validation never rewrites content or composition. */
export function preparePresentationDeck(value: unknown, topic = ""): { deck: PresentationDeck; adjustedSlides: number } {
  return { deck: directPresentation(value, topic), adjustedSlides: 0 };
}
