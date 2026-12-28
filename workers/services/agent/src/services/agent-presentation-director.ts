import type { PresentationChart, PresentationDeck, PresentationElement, PresentationPalette, PresentationSlide } from "../interfaces/agent-presentation.js";
import { composeChart } from "./agent-presentation-charts.js";
import { balanceHeading, CHART_DISPLAYS } from "./agent-presentation-layouts.js";
import { themeById, themePalette } from "./agent-presentation-themes.js";
import { parsePresentationDeck, parsePresentationSlide, PresentationError } from "./agent-presentation-validation.js";

// Reference profiles are aggregate geometry, not template assets. See examples/template_metrics.py.
const editions = {
  journal: { inset: 60, heading: 46, palette: { background: "#F7F4EC", foreground: "#123C32", muted: "#435B51", accent: "#A44821", surface: "#FFFFFF" } },
  ledger: { inset: 58, heading: 40, palette: { background: "#FAFAF7", foreground: "#172E44", muted: "#43596A", accent: "#025F80", surface: "#FFFFFF" } },
  studio: { inset: 56, heading: 46, palette: { background: "#141824", foreground: "#FFFDF7", muted: "#C4CBD8", accent: "#D5EF85", surface: "#1F2536" } },
};

export function editionFor(topic: string) {
  if (/财报|季度|收入|数据|经营|financial|metrics/i.test(topic)) return "ledger";
  if (/科技|发布|游戏|tech|launch/i.test(topic)) return "studio";
  return "journal";
}

const editorialChoices = {
  journal: "让一个与题材相关的细节建立辨识度。用图注与正文的对齐关系控制阅读顺序，照片只有在传递信息时才出现。",
  ledger: "先给判断，再给读者可复核的比较基准。数字与单位相邻，同类图表统一刻度和颜色语义，只突出影响决策的差异。",
  studio: "从产品或体验中提取一个能反复辨认的动作、轮廓或材质。先让主体占据视线，再用局部特写或带标注的图解说明原理。",
};

export function directorBrief(topic: string) {
  const key = editionFor(topic);
  const spec = editions[key];
  return "建议视觉基调 " + key + "。" + editorialChoices[key] +
    "可从版心边距" + spec.inset + "px、内页标题约" + spec.heading + "px 起排，按品牌、观看距离和内容密度调整。";
}

export const layoutDirection = [
  "先确定本页要回答的问题和读者应当先看到的证据，再选版式。无图可用文字、数字、间距组织层次，勿将每个要点都装进卡片。",
  "同类数据比较保持基线与顺序，只有先后关系才用流程箭头。空间动线、剖面或机制可用 canvas 的自包含 SVG，标注用独立 text 紧邻对象。",
  "实景照片可用 hero 或 directed。确认主体及可裁范围，避开人脸、产品细节和高纹理区域排字。找不到干净区域时用 canvas 将图文分栏。",
  "通读页面顺序，比较页保持同一网格，转折页再改变尺度、疏密或明暗。用户指定风格优先。"
].join("");

type Raw = Record<string, unknown>;
function isDirectionInput(value: unknown): value is Raw {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function luminance(hex: string): number {
  function linear(index: number) {
    const channel = Number.parseInt(hex.slice(index, index + 2), 16) / 255;
    return channel <= .04045 ? channel / 12.92 : ((channel + .055) / 1.055) ** 2.4;
  }
  return .2126 * linear(1) + .7152 * linear(3) + .0722 * linear(5);
}

function composeDirectedPage(slide: PresentationSlide, palette: PresentationPalette, inset: number, heading: number,
  mode: "spread" | "portrait" | "route" | "statement"): PresentationSlide {
  const elements: PresentationElement[] = [];
  const photo = slide.elements?.find(e => e.type === "image");
  const full = mode === "spread";
  // A translucent dark overlay supports the lighter theme ink on full-bleed photos.
  const invert = full && luminance(palette.background) > luminance(palette.foreground);
  const ink = invert ? palette.background : palette.foreground;
  const body = full ? ink : palette.muted;
  const width = mode === "portrait" ? 520 : full ? 710 : 1160;
  const x = mode === "portrait" ? 690 : inset;
  function type(text: string | undefined, left: number, y: number, w: number, height: number,
    fontSize: number, color: string, bold = false) {
    if (text) elements.push({
      type: "text", text, x: left, y, width: w, height, fontSize, color, bold,
      fontFamily: bold && fontSize >= 36 ? "Noto Serif CJK SC" : "Noto Sans CJK SC",
    });
  }
  if (photo) {
    elements.push({ ...photo, x: 0, y: 0, width: full ? 1280 : 610, height: 720, fit: "cover" });
    if (full) elements.push({ type: "shape", x: 0, y: 0, width: 1280, height: 720, fill: invert ? palette.foreground : palette.background, opacity: .32 });
  }
  const statement = mode === "statement";
  const route = mode === "route";
  if (statement) {
    elements.push({ type: "shape", shape: "rect", x: inset, y: 108, width: 1280 - inset * 2, height: 504, fill: palette.surface, radius: 10, stroke: palette.muted, strokeWidth: 1 });
    elements.push({ type: "shape", shape: "rect", x: inset, y: 108, width: 7, height: 504, fill: palette.accent });
  }
  const textX = statement ? inset + 48 : x;
  const textWidth = statement ? width - 96 : width;
  type(slide.kicker, textX, statement ? 148 : 54, textWidth, 48, 20, full ? ink : palette.accent);
  const size = route ? heading : full ? 76 : mode === "portrait" ? 56 : 64;
  const titleY = route ? 105 : statement ? 214 : 186;
  const units = Array.from(slide.title).reduce((n, c) => n + (c.charCodeAt(0) < 128 ? .64 : 1), 0);
  const fitted = Math.min(size, Math.floor(textWidth * (route ? 1 : 2) / units));
  if (fitted < 26) throw new PresentationError(400, "标题过长，请缩短标题或使用 canvas 布局");
  const displayTitle = route ? slide.title : balanceHeading(slide.title, fitted, textWidth);
  type(displayTitle, textX, titleY, textWidth, route ? 78 : 232, fitted, ink, true);
  if (mode === "portrait") {
    elements.push({ type: "shape", shape: "rect", x: textX, y: 426, width: 64, height: 4, fill: palette.accent });
  }
  type(slide.subtitle, textX, route ? 188 : 444, textWidth, route ? 85 : 136, route ? 24 : full ? 23 : 26, body);
  if (route) {
    const blocks = slide.blocks!;
    const gap = 24;
    const cardW = Math.floor((1280 - inset * 2 - gap * (blocks.length - 1)) / blocks.length);
    const step = cardW + gap;
    elements.push({ type: "shape", shape: "rect", x: inset, y: 308, width: 1280 - inset * 2, height: 1, fill: palette.muted, opacity: .3 });
    blocks.forEach((block, i) => {
      const left = inset + i * step, last = i === blocks.length - 1;
      elements.push({ type: "shape", shape: "ellipse", x: left + 14, y: 299, width: 18, height: 18, fill: last ? palette.accent : palette.foreground });
      elements.push({ type: "shape", shape: "rect", x: left, y: 338, width: cardW, height: 278, fill: palette.surface, stroke: last ? palette.accent : palette.muted, strokeWidth: last ? 1.5 : 1, radius: 8 });
      elements.push({ type: "shape", shape: "rect", x: left, y: 338, width: cardW, height: 4, fill: last ? palette.accent : palette.muted, opacity: last ? 1 : .45 });
      type(block.heading, left + 20, 362, cardW - 40, 70, 25, ink, true);
      type(block.body, left + 20, 442, cardW - 40, 154, 20, body);
    });
  }
  type(slide.takeaway, textX, statement ? 548 : 642, textWidth, 52, 20, body);
  return { title: slide.title, layout: "canvas", background: palette.background, elements, notes: slide.notes, sources: slide.sources, bullets: [] };
}

// A line has equally spaced vertices. Only infer it for an ordered, evenly
// sampled series; never sort the author's labels or fill in missing periods.
function period(label: string): [string, number] | undefined {
  const key = label.normalize("NFKC").replace(/\s+/g, "").toLowerCase();
  const clock = /^([01]?\d|2[0-3])(?::([0-5]\d)|[时点]([0-5]?\d)?分?)$/.exec(key);
  if (clock) return ["time", +clock[1] * 60 + Number(clock[2] ?? clock[3] ?? 0)];
  const year = /^((?:19|20)\d{2})年?$/.exec(key);
  if (year) return ["year", +year[1]];
  const quarter = /^(?:(\d{4})年?)?(?:q([1-4])|第?([1-4一二三四])季度)$/.exec(key);
  if (quarter) {
    const number = Number(quarter[2] ?? quarter[3]) || "一二三四".indexOf(quarter[3]) + 1;
    return ["quarter", Number(quarter[1] ?? 0) * 4 + number];
  }
  const month = /^(?:(\d{4})[-/年](0?[1-9]|1[0-2])月?|(0?[1-9]|1[0-2])月)$/.exec(key);
  if (month) return ["month", Number(month[1] ?? 0) * 12 + Number(month[2] ?? month[3])];
  const date = /^(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})日?$/.exec(key);
  if (date) {
    const stamp = Date.UTC(+date[1], +date[2] - 1, +date[3]);
    if (new Date(stamp).getUTCDate() === +date[3] && +date[2] > 0 && +date[2] <= 12) return ["day", stamp];
  }
  const day = /^(?:星期|周)([一二三四五六日天])$/.exec(key);
  if (day) return ["weekday", "一二三四五六日".indexOf(day[1].replace("天", "日"))];
  const months = ["jan","feb","mar","apr","may","jun","jul","aug","sep","oct","nov","dec"];
  if (months.includes(key)) return ["month", months.indexOf(key) + 1];
}

function chartChoice(display: unknown, chart: PresentationChart, title: string) {
  const explicit = CHART_DISPLAYS.find(kind => kind === display);
  if (display !== undefined && !explicit)
    throw new PresentationError(400, "图表表达方式无效，请使用 line、columns、dot、bars、partition 或 auto");
  const context = title + " " + chart.caption;
  const percent = /[%％]/.test(chart.unit);
  const total = chart.points.reduce((sum, point) => sum + point.value, 0);
  const whole = (!percent || Math.abs(total - 100) < .01) && !/多选|非互斥|重叠|独立|overlap|multiple choice/i.test(context);
  if (explicit === "partition" && !whole)
    throw new PresentationError(400, "分区图需要完整互斥的分项，百分比之和应为 100%。可改用 bars 或 dot 保留原值");
  if (explicit && explicit !== "auto" && explicit !== "line") return explicit;
  const periods = chart.points.map(point => period(point.label));
  const [start, next] = periods;
  if (start && next && periods.every(p => p?.[0] === start[0])) {
    const step = next[1] - start[1];
    const regular = step > 0 && periods.every((p, i) => p?.[1] === start[1] + step * i);
    if (explicit === "line") {
      if (!regular) throw new PresentationError(400, "时间点乱序、重复或间距不等，请用 columns 比较或用 canvas 按实际时间间距排点");
      return explicit;
    }
    const trend = /走势|趋势|变化|波动|增长|上升|下降|峰值|回落|逐[年月日季周]|trend|peak|over time|growth/i.test(context);
    const compare = /对比|比较|各时段|分时段|分组|各季度|各月份|月度销量|季度收入|compare|comparison|by period/i.test(context);
    return regular && periods.length >= 3 && (trend || !compare) ? "line" : "columns";
  }

  if (explicit === "line") return explicit;
  const share = /构成|占比|份额|占地分配|面积分配|分区面积|配比|allocation|breakdown|composition|share of|market share/i.test(context);
  if (share && whole) return "partition";
  const buckets = chart.points.every(({ label }) => /\d\s*[-–—~～至到]\s*\d|^(清晨|早上|上午|中午|下午|傍晚|晚上|夜间|凌晨)$/.test(label));
  if (buckets) return "columns";
  if (/评分|得分|满意度|评级|rating|score/i.test(context) || (percent && !share)) return "dot";
  return "bars";
}

// A single partition preserves area ratios. Keep zero and very small values in
// the original native comparison so that no category or unit disappears.
function partition(parsed: PresentationSlide, palette: PresentationPalette, emphasis?: ReadonlySet<string>): PresentationSlide {
  const chart = parsed.chart!;
  const total = chart.points.reduce((sum, p) => sum + p.value, 0);
  if (!total || chart.points.length > 4 || chart.points.some(p => p.value / total < .06 || p.label.length > 12 || String(p.value).length + chart.unit.length > 12)) return parsed;
  const rows = parsed.elements!;
  const first = rows.findIndex(e => e.type === "shape" && e.radius === 3) - 1;
  if (first < 0 || rows.slice(0, first).some(e => e.y + e.height > 212)) return parsed;
  const elements = rows.slice(0, first);
  const column = Math.floor(1160 / chart.points.length);
  let offset = 60;
  let neutral = 0, highlighted = 0;
  chart.points.forEach((point, i) => {
    const width = 1160 * point.value / total;
    const focus = emphasis?.has(point.label) ?? i === 0;
    const fill = focus ? palette.accent : palette.foreground;
    const x = 60 + i * column;
    const opacity = 1 - (focus ? highlighted++ : neutral++) * .2;
    elements.push({ type: "shape", x: offset, y: 234, width: width - 3, height: 152, fill, opacity },
      { type: "shape", x, y: 440, width: 22, height: 22, fill, opacity },
      { type: "text", x: x + 34, y: 431, width: column - 42, height: 72, fontSize: 22, color: palette.foreground, text: point.label },
      { type: "text", x, y: 510, width: column - 12, height: 78, fontSize: Math.min(42, Math.floor((column - 12) / (String(point.value).length + chart.unit.length))), bold: true, color: palette.foreground, text: point.value + chart.unit });
    offset += width;
  });
  elements.push(...rows.slice(first + chart.points.length * 3));
  return { ...parsed, elements };
}

function chartEmphasis(input: unknown, chart: PresentationChart): Set<string> | undefined {
  if (input === undefined) return;
  if (!Array.isArray(input) || input.length > chart.points.length || new Set(input).size !== input.length ||
      input.some(label => typeof label !== "string" || chart.points.filter(p => p.label === label).length !== 1))
    throw new PresentationError(400, "chart.emphasis 请使用图表中唯一且完全匹配的 label，不强调时传空数组");
  return new Set(input);
}

function emphasizeBars(slide: PresentationSlide, palette: PresentationPalette, emphasis?: ReadonlySet<string>) {
  if (!emphasis?.size) return slide;
  const elements = slide.elements!;
  let row = 0;
  for (const [index, bar] of elements.entries()) {
    if (bar.type !== "shape" || bar.x !== 320 || bar.radius !== 3) continue;
    if (emphasis.has(slide.chart!.points[row++].label)) elements[index - 1].bold = true;
    else { bar.fill = palette.foreground; bar.opacity = .7; }
  }
  return slide;
}

/** Compile only explicitly delegated pages. Never reinterpret saved canvas edits. */
export function directPresentation(value: unknown, topic = ""): PresentationDeck {
  if (!isDirectionInput(value) || !Array.isArray(value.slides) || !value.slides.some(s => isDirectionInput(s) && s.layout === "directed"))
    return parsePresentationDeck(value);
  const edition = editions[editionFor(topic || String(value.title))];
  const selected = themeById(String(value.theme ?? "paper"));
  if (!selected || value.slides.length > 20) throw new PresentationError(400, "PPT 主题或页数无效");
  const base = value.theme ? themePalette(selected) : edition.palette;
  const validated = parsePresentationDeck({
    ...value, theme: selected.id, palette: value.palette ??
      { ...base, accent: value.accent ?? base.accent }, slides: [{ layout: "cover", title: "_" }],
  });
  const palette = validated.palette!;

  const slides = value.slides.map((page, i) => {
    if (!isDirectionInput(page) || page.layout !== "directed") return page;
    const hasBlocks = Array.isArray(page.blocks) && page.blocks.length > 0;
    const hasStats = Array.isArray(page.stats) && page.stats.length > 0;
    const hasBullets = Array.isArray(page.bullets) && page.bullets.length > 0;
    const hasImage = Array.isArray(page.elements) && page.elements.length > 0;
    const kind = page.table && hasStats ? "rail"
      : page.table ? "table"
      : page.chart ? "bars"
      : hasStats && hasBlocks ? (Array.isArray(page.stats) && page.stats.length >= 2 ? "scorecard" : "briefing")
      : hasStats ? "stats"
      : hasBlocks && hasBullets && Array.isArray(page.blocks) && page.blocks.length >= 3 && Array.isArray(page.bullets) && page.bullets.length >= 2 ? "flow"
      : hasBlocks ? (Array.isArray(page.blocks) && page.blocks.length === 2 ? "compare" : "steps") : "hero";
    // The bars preset contributes a measured header, rows and footer. Choice and
    // emphasis are authoring instructions only. Save the final scene and source data.
    if (kind === "bars" && isDirectionInput(page.chart)) {
      const { display: requested, emphasis: labels, ...chart } = page.chart;
      const parsed = parsePresentationSlide({ ...page, chart, layout: kind }, palette, selected);
      const display = chartChoice(requested, parsed.chart!, [parsed.title, page.subtitle].join(" "));
      const emphasis = chartEmphasis(labels, parsed.chart!);
      if (display === "bars") return emphasizeBars(parsed, palette, emphasis);
      const composed = display === "partition" ? partition(parsed, palette, emphasis) : composeChart(display, parsed, palette, emphasis);
      if (composed === parsed && requested === display) {
        throw new PresentationError(400, display === "partition"
          ? "分区图需要 2 至 4 个完整分项，每项至少占 6%。请缩短标签或改用 canvas 自行排版"
          : "所选图表在本页无法完整显示，请缩短标题、标签和单位，或改用 canvas 自行排版");
      }
      return composed === parsed ? emphasizeBars(parsed, palette, emphasis) : composed;
    }
    const parsed = parsePresentationSlide({ ...page, layout: kind }, palette, selected);
    if ((kind !== "steps" && kind !== "hero") || (Array.isArray(page.bullets) && page.bullets.length)) return parsed;
    const content = parsePresentationSlide({ ...page, layout: "bullets" }, palette, selected);
    const mode = hasBlocks ? "route" : !hasImage ? "statement" : i === 0 ? "spread" : "portrait";
    return composeDirectedPage(content, palette, edition.inset, edition.heading, mode);
  });
  return parsePresentationDeck({ ...validated, slides });
}
