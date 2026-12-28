import type { PresentationDeck } from "../interfaces/agent-presentation.js";
import { directPresentation } from "./agent-presentation-director.js";

function draftRecord(value:unknown): value is Record<string,unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

// Only new model drafts pass through this adapter. The normal tool schema and
// the renderer limits still apply to the result. Never alter saved slide edits.
export function normalizePresentationDraft(value:unknown): unknown {
  if (!draftRecord(value) || !Array.isArray(value.slides) || value.slides.length > 20) return value;
  return {...value, slides:value.slides.map(raw => {
    if (!draftRecord(raw)) return raw;
    const slide = {...raw};
    if (Array.isArray(raw.elements) && raw.elements.length <= 200) {
      slide.elements = raw.elements.map(item => {
        if (!draftRecord(item) || item.shape !== undefined || typeof item.type !== "string"
            || !["rect","ellipse","line"].includes(item.type)) return item;
        return {...item, type:"shape", shape:item.type};
      });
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
