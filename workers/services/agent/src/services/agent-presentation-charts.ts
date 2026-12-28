import type { PresentationElement, PresentationPalette, PresentationSlide } from "../interfaces/agent-presentation.js";

type ChartKind = "line" | "columns" | "dot";
type Point = { x: number; y: number };
const left = 58, right = 1222, baseline = 540;

// Leave room for wide Latin capitals and full-width unit labels. Never truncate the data.
function ems(label: string): number {
  return Array.from(label).reduce((width, ch) => width + (
    /[ :.,]/.test(ch) ? .36 : /[0-9a-z-]/.test(ch) && !/[mw]/.test(ch) ? .64 : 1
  ), 0);
}

function scale(max: number) {
  if (max === 0) return { ceiling: 1, ticks: [0, 1] };
  const magnitude = 10 ** Math.floor(Math.log10(max / 4));
  const step = [1, 2, 2.5, 5, 10].find(n => n * magnitude >= max / 4)! * magnitude;
  const count = Math.ceil(max / step);
  const ticks = Array.from({ length: count + 1 }, (_, i) => Number((i * step).toPrecision(12)));
  return { ceiling: ticks[count]!, ticks };
}

function luminance(hex: string) {
  const [r, g, b] = [1, 3, 5].map(i => {
    const v = Number.parseInt(hex.slice(i, i + 2), 16) / 255;
    return v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4;
  });
  return .2126 * r + .7152 * g + .0722 * b;
}

/** Recompose only the intact label/bar/value triples produced by the bars preset.
 * Returning the same slide signals that the original comparison is a safer fit. */
export function composeChart(kind: ChartKind, parsed: PresentationSlide, palette: PresentationPalette, emphasis?: ReadonlySet<string>): PresentationSlide {
  const { elements: source, chart } = parsed;
  if (parsed.layout !== "canvas" || !source || !chart || chart.points.length < 2 || chart.points.length > 8) return parsed;
  const { points, unit } = chart;
  const first = source.findIndex(e => e.type === "shape" && e.radius === 3 && e.x === 320) - 1;
  if (first < 0 || points.some(({ label, value }, i) => {
    const start = first + 3 * i;
    const bar = source[start + 1];
    return !Number.isFinite(value) || value < 0 || /[\n\r]/.test(label + unit)
      || source[start]?.text !== label || bar?.type !== "shape" || bar.radius !== 3 || bar.x !== 320
      || source[start + 2]?.text !== `${value}${unit}`;
  })) return parsed;

  const elements = source.slice(0, first);
  const footer = source.slice(first + points.length * 3);
  const top = Math.max(158, ...elements.map(e => e.y + e.height + 14));
  if (top > 248 || footer.some(e => e.y < 600)) return parsed;
  const max = Math.max(...points.map(point => point.value));
  if (max > 0 && max < 1e-12) return parsed;
  const { ceiling, ticks } = scale(max);
  const values = points.map(p => String(p.value) + unit);
  const valueWidth = Math.max(...values.map(ems));
  const labelWidth = Math.max(...points.map(p => ems(p.label)));
  const fontFamily = source[first].fontFamily ?? "Noto Sans CJK SC";
  const background = parsed.background ?? palette.background;
  const { foreground: ink, accent } = palette;
  const contrast = (color: string) => {
    const ratio = (luminance(color) + .05) / (luminance(background) + .05);
    return Math.max(ratio, 1 / ratio);
  };
  const muted = contrast(palette.muted) >= 4.5 ? palette.muted : ink;
  const signal = contrast(accent) >= 3 ? accent : ink;
  const highlight = contrast(accent) >= 4.5 ? accent : ink;
  const varied = points.some(p => p.value !== max);
  const emphasized = (i: number) => emphasis?.has(points[i].label) ?? (varied && points[i].value === max);
  const uniform = emphasis ? !emphasis.size : !varied;
  const text = (value: string, x: number, cy: number, width: number, size: number, color: string,
                align: "left" | "center" | "right" = "center", bold = false) => {
    const height = Math.ceil(size * 1.36);
    elements.push({ type: "text", text: value, fontFamily, x, y: cy - height / 2, width, height, fontSize: size, color, align, bold });
  };
  const rect = (x: number, y: number, width: number, height: number, fill: string, opacity = 1) =>
    elements.push({ type: "shape", shape: "rect", x, y, width, height, fill, opacity });
  const mark = ({ x, y }: Point, focus: boolean) => {
    const radius = focus ? 10 : 7;
    elements.push({ type: "shape", shape: "ellipse", x: x - radius, y: y - radius, width: radius * 2, height: radius * 2,
      fill: focus ? signal : background, stroke: signal, strokeWidth: 4 });
  };

  if (kind === "dot") {
    const x0 = Math.max(240, left + labelWidth * 21 + 46);
    const x1 = right - Math.max(104, valueWidth * 23 + 30);
    const step = (baseline + 4 - top) / points.length;
    if (x1 - x0 < 490 || step < 38 || ticks.some(t => ems(String(t)) * 16 > 114)) return parsed;
    const toX = (v: number) => x0 + (x1 - x0) * v / ceiling;
    for (const tick of ticks) {
      const x = toX(tick);
      rect(x, top, 1, baseline + 4 - top, muted, tick ? .16 : .44);
      text(String(tick), x - 64, 570, 128, 16, muted);
    }
    points.forEach((p, i) => {
      const x = toX(p.value), y = top + step * (i + .5);
      rect(x0, y, x1 - x0, 1, muted, .19);
      if (x - x0 >= 1) rect(x0, y - 1, x - x0, 2, signal, .68);
      mark({ x, y }, emphasized(i));
      text(p.label, left, y, x0 - left - 28, 21, ink, "left", emphasized(i));
      const w = ems(values[i]) * 23 + 8;
      rect(x + 18, y - 16, w, 32, background);
      text(values[i], x + 22, y, w - 4, 23, emphasized(i) ? highlight : ink, "left", true);
    });
  } else {
    const axisW = Math.max(56, ...ticks.map(t => ems(String(t)) * 16 + 4));
    const x0 = left + axisW + 16;
    // Reserve space below low points for labels at a steep local minimum.
    const bottom = kind === "line" ? baseline - 42 : baseline;
    const plotTop = top + 58, plotHeight = bottom - plotTop;
    const plotWidth = right - x0;
    const cell = plotWidth / points.length;
    const labelSize = Math.min(21, Math.floor((cell - 16) / labelWidth));
    const valueSize = Math.min(24, Math.floor((cell - 20) / valueWidth));
    if (axisW > 156 || labelSize < 16 || valueSize < 16) return parsed;
    const toY = (v: number) => bottom - plotHeight * v / ceiling;
    const edge = kind === "columns" ? cell / 2 : Math.max(58, Math.max(labelWidth * labelSize, valueWidth * valueSize) / 2 + 8);
    const step = (plotWidth - 2 * edge) / (points.length - 1);
    const coords = points.map((p, i) => ({ x: x0 + edge + step * i, y: toY(p.value) }));
    if (kind === "columns" && coords.some((p, i) => points[i].value > 0 && baseline - p.y < 1)) return parsed;
    for (const tick of ticks) {
      const y = toY(tick);
      text(String(tick), left, y, axisW, 16, muted, "right");
      rect(x0, y, plotWidth, 1, muted, tick ? .22 : .5);
    }
    if (kind === "line") {
      // Keep straight segments between observations. A single transparent vector
      // carries the polyline; symbols, values and categories are editable objects.
      const path = coords.map(({ x, y }) => `${x - x0},${y - plotTop + 4}`).join(" ");
      elements.push({ type: "svg", x: x0, y: plotTop - 4, width: plotWidth, height: plotHeight + 8, fit: "contain",
        svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${plotWidth} ${plotHeight + 8}"><polyline points="${path}" stroke="${signal}" fill="none" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/></svg>` });
    }
    coords.forEach(({ x, y }, i) => {
      const focus = emphasized(i);
      const h = bottom - y;
      const w = Math.min(126, cell * .56);
      if (kind === "line") mark({ x, y }, focus);
      else if (h >= 1) rect(x - w / 2, y, w, h, focus || uniform ? signal : ink, focus || uniform ? 1 : .74);
      const valueW = ems(values[i]) * valueSize + 10;
      let center = y - 27, valueX = x;
      if (kind === "line") {
        const before = y - (coords[i - 1]?.y ?? y);
        const after = y - (coords[i + 1]?.y ?? y);
        // If either rising segment enters the space above a point, put the
        // number below, or move it sideways on a steep continuous slope.
        const limit = 32 * step / valueW;
        const above = Math.max(before, after) <= limit || Math.min(before, after) < -limit;
        center = y + (above ? -35 : 35);
        if (above && Math.max(before, after) > limit) {
          valueX += (before > after ? 1 : -1) * (valueW / 2 - 16 * step / Math.max(before, after));
        }
      }
      rect(valueX - valueW / 2, center - 17, valueW, 34, background);
      text(values[i], valueX - valueW / 2, center, valueW, valueSize, focus ? highlight : ink, "center", true);
      const labelW = labelWidth * labelSize + 8;
      text(points[i].label, x - labelW / 2, 575, labelW, labelSize, focus ? highlight : ink, "center", focus);
    });
  }
  return { ...parsed, elements: elements.concat(footer) };
}
