import type { PresentationBlock, PresentationElement, PresentationPalette, PresentationSlide } from "../interfaces/agent-presentation.js";

type Lesson = Pick<PresentationSlide, "title" | "subtitle" | "takeaway" | "kicker" | "notes" | "sources"> & {
  blocks: PresentationBlock[];
};

const paper = { background: "#FCFAF3", foreground: "#123C42", muted: "#3F6062", accent: "#007669", surface: "#DDF2E9" };

// Reserve enough space for short Latin formulas and longer CJK explanations.
// The renderer still measures the actual font and rejects overflow without truncation.
function widthUnits(line: string): number {
  return Array.from(line).reduce((n, c) => n + (/[ -~]/.test(c) ? 0.6 : 1), 0);
}

function fitLine(line: string, width: number, preferred: number, minimum: number): number {
  return Math.max(minimum, Math.min(preferred, Math.floor(width / widthUnits(line))));
}

/** Compile structured teaching steps once. Stored and revised pages use the existing editable canvas. */
export function lessonCanvas(page: Lesson, palette: PresentationPalette = paper): PresentationSlide {
  const elements: PresentationElement[] = [];
  const { foreground, accent, muted, surface, background } = palette;
  function label(text: string, x: number, y: number, width: number, height: number,
    fontSize: number, color: string, bold = false) {
    elements.push({ type: "text", x, y, width, height, fontSize, text, color, bold });
  }
  function rule(y: number) {
    elements.push({ type: "shape", shape: "rect", x: 60, y, width: 1160, height: 2, fill: muted, opacity: 0.26 });
  }
  if (page.kicker) label(page.kicker, 60, 24, 1160, 30, 20, accent, true);
  label(page.title, 58, page.kicker ? 61 : 39, 1164, 70, fitLine(page.title, 1164, 48, 38), foreground, true);
  if (page.subtitle) label(page.subtitle, 60, page.kicker ? 135 : 116, 1160, 46, fitLine(page.subtitle, 1160, 29, 24), muted);
  const top = (page.kicker ? 200 : 180) - (page.subtitle ? 0 : 45);
  const bottom = page.takeaway ? 598 : 666;
  const step = Math.floor((bottom - top) / page.blocks.length);
  const preferred = page.blocks.length === 4 ? 26 : 28;
  page.blocks.forEach(({ heading, body }, i) => {
    const y = top + step * i;
    rule(y);
    const paragraphs = body.split("\n");
    const maxLines = Math.floor((step - 10) / (1.35 * preferred));
    const bodySize = fitLine(body, 771 * maxLines, preferred, 24);
    const estimated = paragraphs.reduce((n, line) => n + Math.max(1, Math.ceil(widthUnits(line) * bodySize / 771)), 0);
    const lines = Math.min(estimated, Math.floor((step - 8) / (bodySize * 1.35)));
    const textY = y + Math.floor((step - lines * bodySize * 1.35) / 2);
    label(String(i + 1).padStart(2, "0"), 60, y + Math.floor((step - 50) / 2), 78, 54, 36, accent, true);
    label(heading, 156, y + Math.floor((step - 40) / 2), 276, 46, fitLine(heading, 276, 28, 24), foreground, true);
    label(body, 449, textY, 771, y + step - textY - 4, bodySize, foreground);
  });
  if (page.takeaway) {
    elements.push({ type: "shape", shape: "rect", fill: surface, x: 60, y: bottom, width: 1160, height: 84 });
    elements.push({ type: "shape", shape: "rect", fill: accent, x: 60, y: bottom, width: 7, height: 84 });
    label(page.takeaway, 88, bottom + 21, 1106, 46, fitLine(page.takeaway, 1106, 28, 24), foreground, true);
  } else rule(bottom);
  return { title: page.title, layout: "canvas", elements, background, notes: page.notes, sources: page.sources, bullets: [] };
}
