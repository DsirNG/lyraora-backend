import type { PresentationBlock, PresentationChart, PresentationElement, PresentationPalette, PresentationSlide, PresentationStat, PresentationTable } from "../interfaces/agent-presentation.js";
import type { PresentationTheme } from "./agent-presentation-themes.js";

/** 内置版式骨架：1280×720 固定网格，由结构化内容编译成可编辑 canvas 元素。 */
export const PRESET_LAYOUTS = [
  "hero", "agenda", "stats", "steps", "compare", "timeline", "points",
  "section", "bars", "quadrant", "quote", "outro", "layers", "table",
  "briefing", "scorecard", "rail", "flow", "architecture",
] as const;
export type PresetLayout = (typeof PRESET_LAYOUTS)[number];
/** Draft-only choice. Saved charts keep the measured canvas and original values. */
export const CHART_DISPLAYS = ["auto", "line", "columns", "dot", "bars", "partition"] as const;

/** 模型可见的选版式原则：结构页走精致复合骨架，空间/机制/视觉关系页用 canvas + SVG 图解与配图穿插。 */
export const PRESET_LAYOUT_GUIDANCE = "让内容决定阅读路径。多组数据与结论并列时优先用内置复合版式骨架。hero 用主题图形或实景做封面，agenda 导览，section 反转底色标记有意义的章节转折，outro 收尾。对照关系选 compare、quadrant 或 table，时间顺序选 timeline，流程用 steps 或 flow 搭配结论，层级用 layers，系统边界用 architecture。聚焦单个判断用 quote，分条展开用 points；数据序列用 directed 配 chart.display 选择最清楚的表达，关键数值可用 stats、左文右指标 briefing、上指标下解读 scorecard、表格与决策侧栏 rail。避免用空框充当图解。保持文字层级和网格一致，按叙事变化选择构图，尊重用户指定的色调与连续比较。";

type Fonts = PresentationTheme["fonts"];

export interface LayoutInput {
  title: string;
  kicker?: string;
  subtitle?: string;
  takeaway?: string;
  blocks?: PresentationBlock[];
  bullets: string[];
  photo?: PresentationElement;
  stats?: PresentationStat[];
  chart?: PresentationChart;
  table?: PresentationTable;
  notes: string;
  sources: PresentationSlide["sources"];
}

const W = 1280, H = 720, M = 58, CW = W - M * 2;
const CJK_OPENING = new Set(Array.from("（《【“‘(["));
const CJK_CLOSING = new Set(Array.from("，。；：！？、）》】”’)]"));
const CLAUSE_BREAKS = new Set(Array.from("，、；：｜|—/ "));

function paletteLuminance(hex: string): number {
  const channel = (offset: number) => {
    const v = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

function contrastRatio(hexA: string, hexB: string): number {
  const lumA = paletteLuminance(hexA), lumB = paletteLuminance(hexB);
  return (Math.max(lumA, lumB) + 0.05) / (Math.min(lumA, lumB) + 0.05);
}

/** 在反转深底或高亮焦点卡上保证强调色文字对比度 >= 4.5，不足时柔和提亮/回退到高对比反色。 */
function readableAccentOn(surfaceHex: string, fallbackInk: string, accentHex: string): string {
  if (contrastRatio(accentHex, surfaceHex) >= 4.5) return accentHex;
  const rgb = [1, 3, 5].map(i => Number.parseInt(accentHex.slice(i, i + 2), 16));
  const darkSurface = paletteLuminance(surfaceHex) < 0.25;
  const target = darkSurface ? 250 : 20;
  for (const weight of [0.45, 0.7, 0.88]) {
    const mixed = "#" + rgb.map(v => Math.round(v * (1 - weight) + target * weight).toString(16).padStart(2, "0")).join("").toUpperCase();
    if (contrastRatio(mixed, surfaceHex) >= 4.5) return mixed;
  }
  return fallbackInk;
}

function units(value: string): number {
  return Array.from(value).reduce((n, c) => n + (/[ -~]/.test(c) ? 0.6 : 1), 0);
}

/** 对跨两行的中文大标题优先在标点处断句或按视觉等宽均衡折行，避免尾部劈词孤行。 */
export function balanceHeading(value: string, size: number, width: number): string {
  if (!value || value.includes("\n") || size < 32 || !/[\u4e00-\u9fff]/.test(value)) return value;
  const total = units(value);
  const safeWidth = width * 0.96;
  if (total * size <= safeWidth) return value;
  const chars = Array.from(value);
  if (Math.ceil((total * size) / safeWidth) !== 2 || chars.length < 6) return value;
  let bestPunct = -1, bestPunctDist = Infinity;
  let bestEven = -1, bestEvenDist = Infinity;
  let leftUnits = 0;
  for (let i = 0; i < chars.length - 1; i++) {
    const ch = chars[i]!, next = chars[i + 1]!;
    leftUnits += /[ -~]/.test(ch) ? 0.6 : 1;
    const rightUnits = total - leftUnits;
    if (leftUnits * size > safeWidth || rightUnits * size > safeWidth) continue;
    if (CJK_OPENING.has(ch) || CJK_CLOSING.has(next)) continue;
    if (/[A-Za-z0-9]/.test(ch) && /[A-Za-z0-9]/.test(next)) continue;
    const ratio = leftUnits / total;
    const dist = Math.abs(leftUnits - rightUnits);
    if (CLAUSE_BREAKS.has(ch) && ratio >= 0.26 && ratio <= 0.74 && dist < bestPunctDist) {
      bestPunct = i + 1;
      bestPunctDist = dist;
    }
    if (i >= 2 && i <= chars.length - 3 && dist < bestEvenDist) {
      bestEven = i + 1;
      bestEvenDist = dist;
    }
  }
  const split = bestPunct > 0 ? bestPunct : bestEven;
  if (split <= 0) return value;
  const left = chars.slice(0, split).join("").trimEnd();
  const right = chars.slice(split).join("").trimStart();
  return left && right ? `${left}\n${right}` : value;
}

/** 在给定宽度与行数内放下文本的最大字号，夹在 preferred 与 minimum 之间。 */
function fitSize(value: string, width: number, preferred: number, minimum: number, lines = 1): number {
  const u = units(value);
  if (!u) return preferred;
  return Math.max(minimum, Math.min(preferred, Math.floor((width * lines) / u)));
}

function lineCount(value: string, size: number, width: number): number {
  if (value.includes("\n")) {
    return value.split("\n").reduce((sum, line) => sum + Math.max(1, Math.ceil((units(line) * size) / width)), 0);
  }
  return Math.max(1, Math.ceil((units(value) * size) / width));
}

function text(value: string, x: number, y: number, w: number, h: number, size: number, color: string,
  opts: { bold?: boolean; align?: "left" | "center" | "right"; font?: Fonts["body"]; opacity?: number } = {}): PresentationElement {
  const element: PresentationElement = {
    type: "text", x: Math.round(x), y: Math.round(y), width: Math.max(1, Math.round(w)), height: Math.max(1, Math.round(h)),
    text: value, fontSize: size, color, align: opts.align ?? "left",
  };
  if (opts.bold) element.bold = true;
  if (opts.font) element.fontFamily = opts.font;
  if (opts.opacity !== undefined) element.opacity = opts.opacity;
  return element;
}

function rect(x: number, y: number, w: number, h: number, fill?: string,
  opts: { radius?: number; opacity?: number; shadow?: boolean; stroke?: string; strokeWidth?: number; gradient?: [string, string]; gradientAngle?: number } = {}): PresentationElement {
  const element: PresentationElement = {
    type: "shape", shape: "rect", x: Math.round(x), y: Math.round(y), width: Math.max(1, Math.round(w)), height: Math.max(1, Math.round(h)),
  };
  if (fill !== undefined) element.fill = fill;
  if (opts.stroke !== undefined) element.stroke = opts.stroke;
  if (opts.strokeWidth !== undefined) element.strokeWidth = opts.strokeWidth;
  if (opts.radius !== undefined) element.radius = opts.radius;
  if (opts.opacity !== undefined) element.opacity = opts.opacity;
  if (opts.gradient) { element.gradient = opts.gradient; if (opts.gradientAngle !== undefined) element.gradientAngle = opts.gradientAngle; }
  if (opts.shadow) element.shadow = true;
  return element;
}

function ellipse(x: number, y: number, w: number, h: number, fill?: string,
  opts: { stroke?: string; strokeWidth?: number; opacity?: number } = {}): PresentationElement {
  const element: PresentationElement = {
    type: "shape", shape: "ellipse", x: Math.round(x), y: Math.round(y), width: Math.round(w), height: Math.round(h),
  };
  if (fill !== undefined) element.fill = fill;
  if (opts.stroke !== undefined) element.stroke = opts.stroke;
  if (opts.strokeWidth !== undefined) element.strokeWidth = opts.strokeWidth;
  if (opts.opacity !== undefined) element.opacity = opts.opacity;
  return element;
}

function svgBox(svg: string, x: number, y: number, w: number, h: number, alt: string): PresentationElement {
  return {
    type: "svg", svg, x: Math.round(x), y: Math.round(y),
    width: Math.max(1, Math.round(w)), height: Math.max(1, Math.round(h)), fit: "contain", alt,
  };
}

function arrowSvg(color: string): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 36 16"><line x1="2" y1="8" x2="29" y2="8" stroke="${color}" stroke-width="2" stroke-linecap="round"/><polyline points="23,3 31,8 23,13" fill="none" stroke="${color}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
}

function nodeIconSvg(index: number, color: string): string {
  const shapes = [
    `<circle cx="14" cy="14" r="10" fill="none" stroke="${color}" stroke-width="2"/><circle cx="14" cy="14" r="3.5" fill="${color}"/>`,
    `<rect x="4" y="4" width="20" height="20" rx="4" fill="none" stroke="${color}" stroke-width="2"/><line x1="9" y1="14" x2="19" y2="14" stroke="${color}" stroke-width="2"/><line x1="14" y1="9" x2="14" y2="19" stroke="${color}" stroke-width="2"/>`,
    `<polygon points="14,3 25,23 3,23" fill="none" stroke="${color}" stroke-width="2" stroke-linejoin="round"/><circle cx="14" cy="17" r="2" fill="${color}"/>`,
    `<rect x="5" y="5" width="8" height="8" rx="1.5" fill="${color}"/><rect x="15" y="5" width="8" height="8" rx="1.5" fill="none" stroke="${color}" stroke-width="2"/><rect x="5" y="15" width="8" height="8" rx="1.5" fill="none" stroke="${color}" stroke-width="2"/><rect x="15" y="15" width="8" height="8" rx="1.5" fill="none" stroke="${color}" stroke-width="2"/>`,
    `<path d="M5 14 L11 20 L23 8" fill="none" stroke="${color}" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>`,
  ];
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 28 28">${shapes[index % shapes.length]}</svg>`;
}

/** 封面图形只使用主题色和本地路径，用户输入不写入 SVG。 */
function coverArt(page: LayoutInput, p: PresentationPalette, y: number): PresentationElement {
  const subject = [page.title, page.kicker, page.subtitle].join(" ");
  const { accent, foreground: ink, background: paper } = p;
  const art = (alt: string, content: string) => svgBox(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 390">${content}</svg>`, 842, y, 380, 370, alt);
  if (/图书馆|书店|阅读|读书|出版|\b(librar(?:y|ies)|books?|reading|publishing)\b/i.test(subject)) {
    return art("书页与天光", `<path fill="${accent}" d="M54 286V158a146 146 0 0 1 292 0v128Z"/>
       <circle cx="243" cy="102" r="42" fill="${paper}"/>
       <path fill="${ink}" d="M10 202Q127 192 200 267Q273 192 390 202V332Q270 322 200 377Q130 322 10 332Z"/>
       <path fill="${paper}" stroke="${ink}" stroke-width="4" d="M26 177Q130 167 200 235Q270 167 374 177V305Q272 295 200 360Q128 295 26 305Z"/>
       <path fill="${paper}" stroke="${ink}" stroke-width="4" d="M200 360V235Q140 148 64 138V264Q140 274 200 360Q260 274 336 264V138Q260 148 200 235"/>
       <path fill="${accent}" d="M276 199l24-12v87l-12-4-12 17Z"/>`);
  }
  if (/建筑|空间设计|城建|城市更新|\b(architecture|urban|interior)\b/i.test(subject)) {
    return art("拱廊与投影", Array.from({ length: 5 }, (_, i) =>
      `<path transform="translate(${i * 32} ${i * 15})" fill="${i === 4 ? accent : ink}" stroke="${paper}" stroke-width="3"
        d="M10 310V130a125 125 0 0 1 250 0v180h-52V130a73 73 0 0 0-146 0v180Z"/>`).join(""));
  }
  if (/科技|软件|系统|算法|人工智能|\b(tech|ai|cloud|data|saas|software|platform)\b/i.test(subject)) {
    return art("技术分层", [3, 2, 1, 0].map(i =>
      `<path transform="translate(0 ${i * 66})" fill="${i === 0 ? accent : paper}" stroke="${ink}" stroke-width="4"
        d="M200 10 388 97 200 184 12 97Z"/>`).join(""));
  }
  return art("折页曲线", Array.from({ length: 16 }, (_, i) => {
    const step = 12 * i;
    return `<path fill="none" stroke="${i < 10 ? ink : accent}" stroke-width="${i < 10 ? 4 : 9}" d="M12 ${200 + step} C160 ${200 + step} 240 ${10 + step} 388 ${10 + step}"/>`;
  }).join(""));
}

/** 仅提取明确的章节序号；日期、统计数字、季度和没有编号的章节不生成装饰数字。 */
function chapterNumber(page: LayoutInput): string | undefined {
  const kicker = page.kicker ?? "";
  const source = `${kicker} ${page.title}`;
  const token = /第\s*(\d{1,2}|[一二三四五六七八九十两]{1,3})\s*(?:部分|单元|篇|章|节|幕|讲)/.exec(source)?.[1]
    ?? /\b(?:part|chapter|section|unit)\s*(\d{1,2})\b/i.exec(source)?.[1]
    ?? /^\s*(\d{1,2})(?=\s*(?:$|[|｜/·.、—](?!\d)))/.exec(kicker)?.[1];
  if (!token) return;
  const digit = (c: string) => "一二三四五六七八九".indexOf(c.replace("两", "二")) + 1;
  const tens = /^([一二三四五六七八九]?)十([一二三四五六七八九]?)$/.exec(token);
  const number = tens ? (digit(tens[1]) || 1) * 10 + (tens[2] ? digit(tens[2]) : 0)
    : /^\d+$/.test(token) ? Number(token) : token.length === 1 ? digit(token) : 0;
  return number > 0 ? String(number).padStart(2, "0") : undefined;
}

/** 统一出版物页眉：顶部眉题贯通细线（或粗细双线） + 大标题 + 副标题，返回内容起始 y。 */
function header(page: LayoutInput, p: PresentationPalette, f: Fonts, opts: { chrome?: boolean } = {}): { elements: PresentationElement[]; top: number } {
  const elements: PresentationElement[] = [];
  const chrome = opts.chrome !== false;
  let y = 34;
  if (chrome) {
    if (page.kicker) {
      const kickerW = Math.min(360, Math.max(120, Math.round(units(page.kicker) * 14 + 24)));
      elements.push(rect(M, 34, 4, 18, p.accent));
      elements.push(text(page.kicker, M + 14, 33, kickerW, 22, 14, p.accent, { bold: true, font: f.body }));
      const lineX = M + 14 + kickerW + 12;
      if (lineX < W - M - 24) {
        elements.push(rect(lineX, 42, W - M - lineX, 1, p.muted, { opacity: 0.28 }));
      }
    } else {
      elements.push(rect(M, 36, 52, 4, p.accent));
      elements.push(rect(M + 60, 38, CW - 60, 1, p.muted, { opacity: 0.26 }));
    }
    y = 62;
  } else if (page.kicker) {
    elements.push(text(page.kicker, 1008, 44, 214, 30, 14, p.accent, { bold: true, align: "right", font: f.body }));
  }
  const titleW = chrome ? CW : CW - (page.kicker ? 230 : 0);
  const titleSize = fitSize(page.title, titleW, 44, 24);
  const titleLines = lineCount(page.title, titleSize, titleW);
  const titleH = titleLines * Math.round(titleSize * 1.28);
  elements.push(text(page.title, M, y, titleW, titleH + 6, titleSize, p.foreground, { bold: true, font: f.heading }));
  y += titleH + 6;
  if (page.subtitle) {
    const subWidth = CW - 20;
    const subSize = fitSize(page.subtitle, subWidth, 21, 15, 2);
    const subH = lineCount(page.subtitle, subSize, subWidth) * Math.round(subSize * 1.35);
    elements.push(text(page.subtitle, M, y, subWidth, subH + 4, subSize, p.muted, { font: f.body }));
    y += subH + 4;
  }
  return { elements, top: Math.max(166, y + 18) };
}

function takeawayBar(value: string | undefined, p: PresentationPalette, f: Fonts): PresentationElement[] {
  if (!value) return [];
  return [
    rect(M, 636, CW, 1, p.muted, { opacity: 0.28 }),
    rect(M, 648, 4, 26, p.accent),
    text(value, M + 18, 647, CW - 36, 34, fitSize(value, CW - 36, 19, 14), p.foreground, { font: f.body }),
  ];
}

function heroLayout(page: LayoutInput, p: PresentationPalette, f: Fonts): PresentationElement[] {
  const elements: PresentationElement[] = [];
  if (page.photo) {
    const width = 590;
    elements.push({ ...page.photo, x: 700, y: 0, width: 580, height: 720, fit: "cover" });
    elements.push(rect(700, 0, 1, 720, p.muted, { opacity: 0.24 }));
    elements.push(rect(M, 64, 64, 5, p.accent));
    if (page.kicker) elements.push(text(page.kicker, M, 88, width, 34, 18, p.accent, { bold: true, font: f.body }));
    const size = fitSize(page.title, width, 84, 34, 2);
    const balancedTitle = balanceHeading(page.title, size, width);
    const height = Math.ceil(lineCount(balancedTitle, size, width) * size * 1.32);
    const top = Math.max(150, 290 - height / 2);
    elements.push(text(balancedTitle, M, top, width, height, size, p.foreground, { bold: true, font: f.heading }));
    if (page.subtitle) elements.push(text(page.subtitle, M, top + height + 20, width, 96,
      fitSize(page.subtitle, width, 26, 16, 2), p.muted, { font: f.body }));
    page.bullets.slice(0, 3).forEach((line, i) => elements.push(text(line, M, 540 + i * 33, width, 32,
      fitSize(line, width, 18, 13), p.muted, { font: f.body })));
    return elements.concat(takeawayBar(page.takeaway, p, f));
  }

  const accent = readableAccentOn(p.background, p.foreground, p.accent);
  const year = /\b(20\d{2})\b/.exec(`${page.kicker ?? ""} ${page.title}`)?.[1];
  if (page.kicker) elements.push(text(page.kicker, M, 54, 760, 32, 18, accent, { bold: true, font: f.body }));
  if (year) elements.push(text(year, 932, 30, 290, 76, 52, p.foreground, { bold: true, align: "right", font: f.heading, opacity: 0.42 }));

  const leftW = 752;
  const titleSize = fitSize(page.title, leftW * 0.96, 76, 32, units(page.title) <= 11 ? 1 : 2);
  const balancedTitle = balanceHeading(page.title, titleSize, leftW);
  const titleH = Math.ceil(lineCount(balancedTitle, titleSize, leftW) * titleSize * 1.35);
  const subSize = fitSize(page.subtitle ?? "", leftW, 26, 16, 2);
  const subH = page.subtitle ? Math.ceil(lineCount(page.subtitle, subSize, leftW) * subSize * 1.38) : 0;
  const center = page.bullets.length ? 318 : 354;
  const titleY = Math.max(136, center - (titleH + subH + 24) / 2);
  elements.push(coverArt(page, p, center - 185));
  elements.push(rect(M, titleY - 32, 96, 6, p.accent));
  elements.push(text(balancedTitle, M, titleY, leftW, titleH, titleSize, p.foreground, { bold: true, font: f.heading }));
  if (page.subtitle) elements.push(text(page.subtitle, M, titleY + titleH + 24, leftW, subH, subSize, p.muted, { font: f.body }));

  if (page.bullets.length) {
    const gap = 32;
    const colW = Math.floor((CW - gap * (page.bullets.length - 1)) / page.bullets.length);
    const y = page.takeaway ? 540 : 566;
    elements.push(rect(M, y, CW, 1, p.muted, { opacity: 0.48 }));
    page.bullets.forEach((line, i) => {
      const x = M + i * (colW + gap);
      elements.push(text(line, x, y + 20, colW, 72, fitSize(line, colW, 20, 15, 2), p.foreground, { font: f.body }));
    });
  }
  return elements.concat(takeawayBar(page.takeaway, p, f));
}

function agendaLayout(page: LayoutInput, p: PresentationPalette, f: Fonts): PresentationElement[] {
  const blocks = page.blocks ?? [];
  const elements: PresentationElement[] = [];
  elements.push(rect(62, 56, 56, 4, p.accent));
  const titleSize = fitSize(page.title, 340, 48, 30, 2);
  const titleH = lineCount(page.title, titleSize, 340) * Math.round(titleSize * 1.25);
  elements.push(text(page.title, 62, 76, 340, titleH + 6, titleSize, p.foreground, { bold: true, font: f.heading }));
  if (page.subtitle) {
    const subSize = fitSize(page.subtitle, 340, 19, 14, 2);
    const subH = lineCount(page.subtitle, subSize, 340) * Math.round(subSize * 1.4);
    elements.push(text(page.subtitle, 62, 76 + titleH + 18, 340, subH + 4, subSize, p.muted, { font: f.body }));
  }
  elements.push(rect(438, 62, 1, 558, p.muted, { opacity: 0.25 }));
  const top = 68, bottom = 618;
  const step = Math.min(104, Math.floor((bottom - top) / blocks.length));
  blocks.forEach((block, i) => {
    const y = top + i * step;
    elements.push(text(String(i + 1).padStart(2, "0"), 476, y + 2, 68, 40, 30, p.accent, { bold: true, font: f.body }));
    const headingSize = fitSize(block.heading, 650, 23, 15);
    elements.push(text(block.heading, 552, y, 650, 32, headingSize, p.foreground, { bold: true, font: f.heading }));
    if (block.body) {
      const bodySize = fitSize(block.body, 650, 18, 15, 2);
      elements.push(text(block.body, 552, y + 32, 650, 48, bodySize, p.muted, { font: f.body }));
    }
    if (i < blocks.length - 1) elements.push(rect(476, y + step - 12, 746, 1, p.muted, { opacity: 0.22 }));
  });
  return elements.concat(takeawayBar(page.takeaway, p, f));
}

function statsLayout(page: LayoutInput, p: PresentationPalette, f: Fonts): PresentationElement[] {
  const stats = page.stats ?? [];
  const head = header(page, p, f);
  const elements = [...head.elements];
  if (stats.length === 4) {
    // 098 风格：4 列无边框指标，顶部 1px 细线（首列强调色粗线）+ 巨字
    const gap = 22, colW = Math.floor((CW - gap * 3) / 4);
    const y = head.top + 36;
    stats.forEach((stat, i) => {
      const x = M + i * (colW + gap), lead = i === 0;
      elements.push(rect(x, y, colW, lead ? 4 : 1, lead ? p.accent : p.muted, { opacity: lead ? 1 : 0.45 }));
      const valSize = fitSize(stat.value, colW, 74, 28);
      elements.push(text(stat.value, x, y + 26, colW, 102, valSize, lead ? p.accent : p.foreground, { bold: true, font: f.heading }));
      elements.push(text(stat.label, x, y + 142, colW, 34, fitSize(stat.label, colW, 21, 15), p.foreground, { bold: true, font: f.body }));
      if (stat.note) elements.push(text(stat.note, x, y + 184, colW, 48, fitSize(stat.note, colW, 16, 13, 2), p.muted, { font: f.body }));
    });
    return elements.concat(takeawayBar(page.takeaway, p, f));
  }
  const split = stats.length > 1;
  if (split) elements.push(rect(640, head.top + 10, 1, 598 - head.top, p.muted, { opacity: 0.25 }));
  const row = Math.floor((610 - head.top) / Math.max(1, stats.length - 1));
  stats.forEach((stat, i) => {
    const lead = i === 0;
    const x = lead ? M : 684, w = lead ? (split ? 548 : CW) : 538;
    const y = lead ? head.top + (610 - head.top - 270) / 2 : head.top + 12 + row * (i - 1);
    const size = fitSize(stat.value, w, lead ? 112 : 52, 24);
    elements.push(rect(x, y, lead ? 86 : w, lead ? 6 : 1, lead ? p.accent : p.muted, { opacity: lead ? 1 : 0.42 }));
    elements.push(text(stat.label, x, y + (lead ? 24 : 12), w, 36, fitSize(stat.label, w, lead ? 26 : 20, 15), p.muted, { font: f.body }));
    elements.push(text(stat.value, x, y + (lead ? 68 : 48), w, lead ? 154 : 74, size, lead ? p.accent : p.foreground, { bold: true, font: f.heading }));
    if (stat.note) elements.push(text(stat.note, x, y + (lead ? 228 : 124), w, 34, fitSize(stat.note, w, 19, 14), p.muted, { font: f.body }));
  });
  return elements.concat(takeawayBar(page.takeaway, p, f));
}

function stepsLayout(page: LayoutInput, p: PresentationPalette, f: Fonts): PresentationElement[] {
  // 188-ai 风格：利落细描边卡片（零边角溢出）+ 箭头 SVG 连接
  const blocks = page.blocks ?? [];
  const head = header(page, p, f);
  const elements = [...head.elements];
  const arrowW = 30;
  const gap = arrowW + 8;
  const colW = Math.floor((CW - gap * (blocks.length - 1)) / blocks.length);
  const cardTop = Math.max(204, head.top + 14);
  const cardH = Math.min(340, 610 - cardTop);
  const arrowY = cardTop + Math.round(cardH / 2) - 8;
  blocks.forEach((block, i) => {
    const x = M + i * (colW + gap), last = i === blocks.length - 1;
    elements.push(rect(x, cardTop, colW, cardH, p.surface, { radius: 2, stroke: last ? p.accent : p.muted, strokeWidth: last ? 1.5 : 1 }));
    elements.push(rect(x, cardTop, colW, 4, last ? p.accent : p.foreground, { opacity: last ? 1 : 0.78 }));
    elements.push(text(String(i + 1).padStart(2, "0"), x + 22, cardTop + 26, 60, 38, 28, p.accent, { bold: true, font: f.body }));
    const headSize = fitSize(block.heading, colW - 44, 24, 18, 2);
    const headH = lineCount(block.heading, headSize, colW - 44) * Math.round(headSize * 1.3);
    elements.push(text(block.heading, x + 22, cardTop + 72, colW - 44, headH + 6, headSize, p.foreground, { bold: true, font: f.heading }));
    elements.push(rect(x + 22, cardTop + 82 + headH, colW - 44, 1, p.muted, { opacity: 0.22 }));
    const bodySize = fitSize(block.body, colW - 44, 20, 16, 7);
    elements.push(text(block.body, x + 22, cardTop + 98 + headH, colW - 44, cardH - headH - 114, bodySize, p.muted, { font: f.body }));
    if (!last) {
      elements.push(svgBox(arrowSvg(p.accent), x + colW + 4, arrowY, arrowW, 16, "步骤流向箭头"));
    }
  });
  return elements.concat(takeawayBar(page.takeaway, p, f));
}

function compareLayout(page: LayoutInput, p: PresentationPalette, f: Fonts): PresentationElement[] {
  const blocks = page.blocks ?? [];
  const head = header(page, p, f);
  const elements = [...head.elements];
  const panelW = Math.floor((CW - 28) / 2), panelTop = Math.max(head.top + 8, 204), panelH = 380;
  blocks.forEach((block, i) => {
    const x = M + i * (panelW + 28), accentSide = i === 1;
    elements.push(rect(x, panelTop, panelW, panelH, p.surface, { radius: 2, stroke: accentSide ? p.accent : p.muted, strokeWidth: accentSide ? 1.5 : 1 }));
    elements.push(rect(x, panelTop, panelW, 5, accentSide ? p.accent : p.muted, { opacity: accentSide ? 1 : 0.45 }));
    elements.push(text(String(i + 1).padStart(2, "0"), x + panelW - 76, panelTop + 30, 48, 34, 22, accentSide ? p.accent : p.muted, { bold: true, align: "right", font: f.body }));
    const headingSize = fitSize(block.heading, panelW - 116, 34, 20, 2);
    const headingH = lineCount(block.heading, headingSize, panelW - 116) * Math.round(headingSize * 1.3);
    elements.push(text(block.heading, x + 30, panelTop + 30, panelW - 116, headingH + 6, headingSize, p.foreground, { bold: true, font: f.heading }));
    elements.push(rect(x + 30, panelTop + 46 + headingH, panelW - 60, 1, p.muted, { opacity: 0.25 }));
    if (block.body) {
      const bodySize = fitSize(block.body, panelW - 60, 24, 18, 7);
      elements.push(text(block.body, x + 30, panelTop + 68 + headingH, panelW - 60, panelH - headingH - 96, bodySize, p.foreground, { font: f.body }));
    }
  });
  return elements.concat(takeawayBar(page.takeaway, p, f));
}

function timelineLayout(page: LayoutInput, p: PresentationPalette, f: Fonts): PresentationElement[] {
  const blocks = page.blocks ?? [];
  const head = header(page, p, f);
  const elements = [...head.elements];
  const slot = CW / blocks.length, axisY = 396;
  elements.push(rect(M, axisY, CW, 2, p.muted, { opacity: 0.35 }));
  blocks.forEach((block, i) => {
    const cx = M + slot * (i + 0.5);
    const above = i % 2 === 0;
    const cardW = Math.floor(slot - 20), cardX = cx - cardW / 2;
    const cardTop = above ? head.top + 8 : axisY + 26;
    const cardH = above ? axisY - 24 - cardTop : 620 - cardTop;
    elements.push(rect(cardX, cardTop, cardW, cardH, p.surface, { radius: 2, stroke: p.muted, strokeWidth: 1 }));
    elements.push(rect(cardX, cardTop, cardW, 3, p.accent));
    elements.push(rect(cx - 1, above ? cardTop + cardH : axisY + 9, 2, 16, p.accent, { opacity: 0.55 }));
    elements.push(ellipse(cx - 9, axisY - 8, 18, 18, p.accent));
    elements.push(text(block.heading, cardX + 16, cardTop + 16, cardW - 32, 34, fitSize(block.heading, cardW - 32, 23, 18), p.accent, { bold: true, font: f.heading }));
    if (block.body) {
      const bodySize = fitSize(block.body, cardW - 32, 19, 16, 4);
      elements.push(text(block.body, cardX + 16, cardTop + 56, cardW - 32, cardH - 68, bodySize, p.foreground, { font: f.body }));
    }
  });
  return elements.concat(takeawayBar(page.takeaway, p, f));
}

function pointsLayout(page: LayoutInput, p: PresentationPalette, f: Fonts): PresentationElement[] {
  // 三栏账本排布：编号 | 论点标题 | 右侧说明（参考 library-review S5，远比上下堆叠干净）
  const blocks = page.blocks ?? [];
  const head = header(page, p, f);
  const elements = [...head.elements];
  const top = head.top + 12, bottom = 620;
  const rowH = Math.min(132, Math.floor((bottom - top) / blocks.length));
  blocks.forEach((block, i) => {
    const y = top + i * rowH;
    elements.push(rect(M, y, CW, 1, p.muted, { opacity: 0.24 }));
    const cy = y + Math.round((rowH - 40) / 2);
    elements.push(text(String(i + 1).padStart(2, "0"), M, cy, 68, 42, 32, p.accent, { bold: true, font: f.body }));
    elements.push(text(block.heading, M + 86, cy, 340, 44, fitSize(block.heading, 340, 28, 18), p.foreground, { bold: true, font: f.heading }));
    if (block.body) {
      const bodySize = fitSize(block.body, 710, 21, 15, 2);
      elements.push(text(block.body, M + 454, y + Math.max(18, Math.round((rowH - bodySize * 2.4) / 2)), 710, rowH - 22, bodySize, p.muted, { font: f.body }));
    }
  });
  return elements.concat(takeawayBar(page.takeaway, p, f));
}

function sectionLayout(page: LayoutInput, p: PresentationPalette, f: Fonts): PresentationElement[] {
  const ink = p.background;
  const kickerColor = contrastRatio(p.accent, p.foreground) >= 4.5 ? p.accent : ink;
  const elements: PresentationElement[] = [];
  const chapter = chapterNumber(page);
  const x = chapter ? 320 : 82;
  const width = W - x - 82;
  const titleSize = fitSize(page.title, width * 0.96, 66, 32, units(page.title) <= width * 0.96 / 50 ? 1 : 2);
  const balancedTitle = balanceHeading(page.title, titleSize, width);
  const titleH = Math.ceil(lineCount(balancedTitle, titleSize, width) * titleSize * 1.35);
  const titleY = Math.max(190, 334 - titleH / 2);
  if (chapter) {
    elements.push(text(chapter, 62, titleY - 44, 218, 202, 143, kickerColor, { bold: true, font: f.heading }));
    elements.push(rect(278, 144, 1, 424, ink, { opacity: 0.22 }));
  }
  elements.push(rect(x, titleY - 92, 86, 5, p.accent));
  if (page.kicker) elements.push(text(page.kicker, x, titleY - 62, width, 34, 20, kickerColor, { bold: true, font: f.body }));
  elements.push(text(balancedTitle, x, titleY, width, titleH, titleSize, ink, { bold: true, font: f.heading }));
  if (page.subtitle) {
    const size = fitSize(page.subtitle, width, 25, 18, 2);
    const height = Math.ceil(lineCount(page.subtitle, size, width) * size * 1.4);
    elements.push(text(page.subtitle, x, titleY + titleH + 24, width, height, size, ink, { font: f.body, opacity: 0.84 }));
  }
  return elements.concat(page.takeaway ? [
    rect(M, 640, CW, 1, ink, { opacity: 0.25 }),
    rect(M, 650, 4, 34, p.accent),
    text(page.takeaway, M + 18, 652, CW - 36, 35, fitSize(page.takeaway, CW - 36, 20, 14), ink, { font: f.body }),
  ] : []);
}

function barsLayout(page: LayoutInput, p: PresentationPalette, f: Fonts): PresentationElement[] {
  // 保持 bar/label/value 精确位置契约，供 native_pptx.py 的 native_bars() 升级为原生图表
  const head = header(page, p, f);
  const elements = [...head.elements];
  const chart = page.chart!;
  const top = head.top + 8, bottom = 590;
  const step = Math.floor((bottom - top) / chart.points.length);
  const maximum = Math.max(...chart.points.map(point => point.value), 1) || 1;
  chart.points.forEach((point, i) => {
    const y = top + i * step;
    const size = Math.min(26, Math.max(13, Math.round(step * 0.42)));
    elements.push(text(point.label, M, y + (step - size * 1.35) / 2, 250, Math.ceil(size * 1.35), size, p.foreground, { font: f.body }));
    const barH = Math.max(8, Math.min(54, Math.round(step * 0.48)));
    elements.push(rect(320, y + Math.round((step - barH) / 2), Math.max(2, Math.round(690 * point.value / maximum)), barH, p.accent, { radius: 3 }));
    elements.push(text(`${point.value}${chart.unit}`, 1030, y + (step - size * 1.35) / 2, 190, Math.ceil(size * 1.35), size, p.foreground, { bold: true, align: "right", font: f.body }));
  });
  if (chart.caption) elements.push(text(chart.caption, M, 612, CW, 26, 14, p.muted, { font: f.body }));
  return elements.concat(takeawayBar(page.takeaway, p, f));
}

function quadrantLayout(page: LayoutInput, p: PresentationPalette, f: Fonts): PresentationElement[] {
  // 十字准星 2×2 矩阵，替代 4 个分散阴影方块
  const blocks = page.blocks ?? [];
  const head = header(page, p, f);
  const elements = [...head.elements];
  const top = head.top + 8, totalH = 616 - top;
  const halfW = Math.floor(CW / 2), halfH = Math.floor(totalH / 2);
  elements.push(rect(M, top, CW, totalH, p.surface, { radius: 4, stroke: p.muted, strokeWidth: 1 }));
  elements.push(rect(M + halfW, top + 16, 1, totalH - 32, p.muted, { opacity: 0.3 }));
  elements.push(rect(M + 16, top + halfH, CW - 32, 1, p.muted, { opacity: 0.3 }));
  elements.push(ellipse(M + halfW - 6, top + halfH - 6, 12, 12, p.accent));
  blocks.forEach((block, i) => {
    const col = i % 2, row = Math.floor(i / 2);
    const x = M + col * halfW + 32, y = top + row * halfH + 30, cellW = halfW - 64;
    elements.push(text(String(i + 1).padStart(2, "0"), x, y, 42, 28, 18, p.accent, { bold: true, font: f.body }));
    elements.push(text(block.heading, x + 46, y - 2, cellW - 46, 36, fitSize(block.heading, cellW - 46, 25, 18), p.foreground, { bold: true, font: f.heading }));
    elements.push(rect(x, y + 40, 36, 2, p.accent, { opacity: 0.75 }));
    elements.push(text(block.body, x, y + 54, cellW, halfH - 72,
      fitSize(block.body, cellW, 20, 18, Math.max(2, Math.floor((halfH - 72) / 28))), p.muted, { font: f.body }));
  });
  return elements.concat(takeawayBar(page.takeaway, p, f));
}

function quoteLayout(page: LayoutInput, p: PresentationPalette, f: Fonts): PresentationElement[] {
  const elements: PresentationElement[] = [];
  elements.push(rect(M, 88, CW, 516, p.surface, { radius: 0, stroke: p.muted, strokeWidth: 1 }));
  elements.push(rect(M, 88, 7, 516, p.accent));
  if (page.kicker) elements.push(text(page.kicker, 102, 122, 700, 26, 15, p.accent, { bold: true, font: f.body }));
  elements.push(text("“", 72, 154, 140, 132, 96, p.accent, { bold: true, font: f.heading }));
  const size = fitSize(page.title, 980, 48, 28, 3);
  const balancedTitle = balanceHeading(page.title, size, 980);
  const titleH = lineCount(balancedTitle, size, 980) * Math.round(size * 1.35);
  elements.push(text(balancedTitle, 102, 262, 980, titleH + 8, size, p.foreground, { bold: true, font: f.heading }));
  if (page.subtitle) {
    elements.push(rect(102, 272 + titleH + 22, 48, 2, p.accent));
    elements.push(text(page.subtitle, 162, 272 + titleH + 13, 840, 34, 20, p.muted, { font: f.body }));
  }
  return elements.concat(takeawayBar(page.takeaway, p, f));
}

function outroLayout(page: LayoutInput, p: PresentationPalette, f: Fonts): PresentationElement[] {
  const invert = paletteLuminance(p.background) > paletteLuminance(p.foreground);
  const bg = invert ? p.foreground : p.background;
  const ink = invert ? p.background : p.foreground;
  const accentColor = readableAccentOn(bg, ink, p.accent);
  const elements: PresentationElement[] = [];
  elements.push(rect(M, 88, CW, 1, ink, { opacity: 0.22 }));
  elements.push(rect(596, 148, 88, 4, accentColor));
  if (page.kicker) elements.push(text(page.kicker, 290, 174, 700, 28, 16, accentColor, { bold: true, align: "center", font: f.body }));
  const titleSize = fitSize(page.title, 920, 68, 40, 2);
  const balancedTitle = balanceHeading(page.title, titleSize, 920);
  const titleH = lineCount(balancedTitle, titleSize, 920) * Math.round(titleSize * 1.32);
  elements.push(text(balancedTitle, 180, 224, 920, titleH + 10, titleSize, ink, { bold: true, align: "center", font: f.heading }));
  const afterTitle = 224 + titleH + 24;
  if (page.subtitle) {
    elements.push(text(page.subtitle, 220, afterTitle, 840, 44, fitSize(page.subtitle, 840, 22, 18), ink, { align: "center", font: f.body, opacity: 0.82 }));
  }
  if (page.bullets.length) {
    const cols = page.bullets.slice(0, 3);
    const metaTop = Math.max(afterTitle + 72, 512);
    elements.push(rect(M, metaTop - 22, CW, 1, ink, { opacity: 0.2 }));
    const colW = Math.floor((CW - 32 * (cols.length - 1)) / cols.length);
    cols.forEach((line, i) => {
      const x = M + i * (colW + 32);
      elements.push(rect(x + Math.floor((colW - 36) / 2), metaTop - 4, 36, 2, i === 0 ? accentColor : ink, { opacity: i === 0 ? 1 : 0.35 }));
      elements.push(text(line, x, metaTop + 10, colW, 40, fitSize(line, colW, 18, 15), ink, { align: "center", font: f.body, opacity: 0.78 }));
    });
  }
  return elements.concat(page.takeaway ? [
    rect(M, 636, CW, 1, ink, { opacity: 0.25 }),
    rect(M, 648, 4, 26, accentColor),
    text(page.takeaway, M + 18, 647, CW - 36, 34, fitSize(page.takeaway, CW - 36, 19, 14), ink, { font: f.body }),
  ] : []);
}

function tableLayout(page: LayoutInput, p: PresentationPalette, f: Fonts): PresentationElement[] {
  const table = page.table!;
  const head = header(page, p, f);
  const elements = [...head.elements];
  const cols = table.headers.length;
  const rows = table.rows;
  const darkBg = paletteLuminance(p.background) < 0.25;
  const top = Math.max(head.top + 4, 174);
  const bottom = page.takeaway ? 618 : 648;
  const headerH = 50;
  const rowH = Math.min(72, Math.max(42, Math.floor((bottom - top - headerH) / rows.length)));
  const totalH = headerH + rowH * rows.length;
  elements.push(rect(M, top, CW, totalH, p.surface, { radius: 0, stroke: p.muted, strokeWidth: 1 }));
  elements.push(rect(M, top, CW, headerH, darkBg ? p.background : p.foreground, { radius: 0 }));
  if (darkBg) elements.push(rect(M, top + headerH - 2, CW, 2, p.accent));
  const weights = table.headers.map((h, col) => {
    const maxUnits = Math.max(units(h), ...rows.map(r => units(r[col] ?? "")));
    return Math.min(36, Math.max(8, maxUnits));
  });
  const weightSum = weights.reduce((a, b) => a + b, 0) || cols;
  const colWidths = weights.map(w => Math.floor((CW - 24) * w / weightSum));
  let cursorX = M + 12;
  table.headers.forEach((label, col) => {
    const w = col === cols - 1 ? M + CW - 12 - cursorX : colWidths[col]!;
    elements.push(text(label, cxOr(cursorX) + 10, top + 12, Math.max(40, w - 20), 28, fitSize(label, Math.max(40, w - 20), 18, 14), darkBg ? p.foreground : p.background, { bold: true, font: f.heading }));
    cursorX += w;
  });
  rows.forEach((row, rIdx) => {
    const y = top + headerH + rIdx * rowH;
    if (rIdx % 2 === 1) elements.push(rect(M + 1, y, CW - 2, rowH, p.background, { opacity: 0.45 }));
    if (rIdx > 0) elements.push(rect(M + 12, y, CW - 24, 1, p.muted, { opacity: 0.22 }));
    let cellX = M + 12;
    table.headers.forEach((_, col) => {
      const w = col === cols - 1 ? M + CW - 12 - cellX : colWidths[col]!;
      const value = row[col] ?? "";
      if (value) {
        const boxW = Math.max(40, w - 20);
        const maxLines = rowH >= 58 ? 2 : 1;
        const size = fitSize(value, boxW, 19, 14, maxLines);
        const textH = Math.min(rowH - 8, lineCount(value, size, boxW) * Math.round(size * 1.35));
        elements.push(text(value, cellX + 10, y + Math.max(6, Math.round((rowH - textH) / 2)), boxW, textH + 2, size, p.foreground, { bold: col === 0, font: col === 0 ? f.heading : f.body }));
      }
      cellX += w;
    });
  });
  return elements.concat(takeawayBar(page.takeaway, p, f));
}

function cxOr(v: number): number { return v; }

function layersLayout(page: LayoutInput, p: PresentationPalette, f: Fonts): PresentationElement[] {
  const blocks = page.blocks ?? [];
  const head = header(page, p, f);
  const elements = [...head.elements];
  const top = head.top + 6, bottom = 622, gap = 12;
  const rowH = Math.floor((bottom - top - gap * (blocks.length - 1)) / blocks.length);
  const labelW = 224, chipsLeft = M + labelW + 8, chipsRight = M + CW - 16, chipGap = 8;
  blocks.forEach((block, i) => {
    const y = top + i * (rowH + gap), cy = y + Math.round((rowH - 30) / 2);
    elements.push(rect(M, y, CW, rowH, p.surface, { radius: 0, stroke: i === 0 ? p.accent : p.muted, strokeWidth: i === 0 ? 1.5 : 1 }));
    elements.push(rect(M, y, 5, rowH, i === 0 ? p.accent : p.muted, { opacity: i === 0 ? 1 : 0.45 }));
    elements.push(text(String(i + 1).padStart(2, "0"), M + 20, cy, 32, 30, 16, p.accent, { bold: true, font: f.body }));
    elements.push(text(block.heading, M + 54, cy - 1, labelW - 60, 32, fitSize(block.heading, labelW - 60, 20, 15), p.foreground, { bold: true, font: f.heading }));
    const parts = block.body.split(/[、,，/]/).map(part => part.trim()).filter(Boolean);
    const chips = parts.length > 6 ? [...parts.slice(0, 5), parts.slice(5).join("、")] : parts;
    const chipW = Math.floor((chipsRight - chipsLeft - chipGap * (chips.length - 1)) / chips.length);
    const chipH = Math.min(rowH - 18, 50);
    chips.forEach((chip, j) => {
      const x = chipsLeft + j * (chipW + chipGap), chipY = y + Math.round((rowH - chipH) / 2);
      elements.push(rect(x, chipY, chipW, chipH, p.background, { radius: 2, stroke: p.muted, strokeWidth: 1 }));
      elements.push(text(chip, x + 4, chipY + Math.round((chipH - 26) / 2), chipW - 8, 26, fitSize(chip, chipW - 8, 18, 13), p.foreground, { align: "center", font: f.body }));
    });
  });
  return elements.concat(takeawayBar(page.takeaway, p, f));
}

/** 114 风格：左 68% 细线图标要点行 + 右 30% 竖线分隔的堆叠核心指标。 */
function briefingLayout(page: LayoutInput, p: PresentationPalette, f: Fonts): PresentationElement[] {
  const blocks = page.blocks ?? [];
  const stats = page.stats ?? [];
  const head = header(page, p, f);
  const elements = [...head.elements];
  const top = head.top + 10, bottom = 616;
  const dividerX = 876;
  const leftW = dividerX - M - 28;
  elements.push(rect(dividerX, top, 1, bottom - top, p.muted, { opacity: 0.28 }));

  const rowH = Math.floor((bottom - top) / blocks.length);
  blocks.forEach((block, i) => {
    const y = top + i * rowH;
    elements.push(svgBox(nodeIconSvg(i, p.accent), M, y + 6, 32, 32, block.heading));
    const textX = M + 48, textW = leftW - 48;
    const headSize = fitSize(block.heading, textW, 24, 18);
    elements.push(text(block.heading, textX, y + 4, textW, 34, headSize, p.foreground, { bold: true, font: f.heading }));
    const bodySize = fitSize(block.body, textW, 20, 18, 3);
    elements.push(text(block.body, textX, y + 42, textW, rowH - 52, bodySize, p.muted, { font: f.body }));
    if (i < blocks.length - 1) elements.push(rect(textX, y + rowH - 10, textW, 1, p.muted, { opacity: 0.22 }));
  });

  const rightX = dividerX + 28, rightW = W - M - rightX;
  const statH = Math.floor((bottom - top) / stats.length);
  stats.forEach((stat, i) => {
    const y = top + i * statH;
    const valSize = fitSize(stat.value, rightW, stats.length <= 2 ? 64 : 52, 24);
    elements.push(text(stat.value, rightX, y + 4, rightW, 74, valSize, i === 0 ? p.accent : p.foreground, { bold: true, font: f.heading }));
    elements.push(text(stat.label, rightX, y + 78, rightW, 28, fitSize(stat.label, rightW, 19, 16), p.foreground, { bold: true, font: f.body }));
    if (stat.note) elements.push(text(stat.note, rightX, y + 108, rightW, 44, fitSize(stat.note, rightW, 18, 15, 2), p.muted, { font: f.body }));
    if (i < stats.length - 1) elements.push(rect(rightX, y + statH - 10, rightW, 1, p.muted, { opacity: 0.22 }));
  });
  return elements.concat(takeawayBar(page.takeaway, p, f));
}

/** 同一组短文案尽量共用字阶，接近一行宽的中文句子避免把一两个字留在下一行。 */
function proseSize(blocks: PresentationBlock[], width: number, preferred: number) {
  return blocks.reduce((size, { body }) => {
    const count = units(body);
    if (!/[\u4e00-\u9fff]/.test(body) || body.includes("\n") || count * preferred <= width) return size;
    const fit = Math.floor(width / count);
    return fit >= preferred - 2 ? Math.min(size, fit) : size;
  }, preferred);
}

function typeBox(value: string, width: number, height: number, preferred: number, minimum = 15) {
  let size = preferred;
  const measure = () => Math.ceil(lineCount(value, size, width * 0.96) * size * 1.35);
  while (size > minimum && measure() > height) size--;
  return { size, height: Math.max(1, Math.min(measure(), height)) };
}

/** 指标采用同一字号和基线，解读按内容密度占一或两行。 */
function scorecardLayout(page: LayoutInput, p: PresentationPalette, f: Fonts): PresentationElement[] {
  const stats = page.stats ?? [];
  const blocks = page.blocks ?? [];
  const head = header(page, p, f);
  const elements = [...head.elements];
  const top = head.top + 12;
  const singleRow = blocks.length === 2;
  const gap = 32, colW = Math.floor((CW - gap * (stats.length - 1)) / stats.length);
  const valueSize = Math.min(...stats.map(s => fitSize(s.value, colW * 0.96, singleRow ? 80 : 58, 16)));
  const valueH = Math.ceil(valueSize * 1.35);
  const labelY = top + (singleRow ? 24 : 14) + valueH;
  const labelSize = Math.min(...stats.map(s => fitSize(s.label, colW * 0.96, singleRow ? 22 : 18, 16)));
  const labelsH = Math.max(...stats.map(s => Math.ceil(lineCount(s.label, labelSize, colW * .96) * labelSize * 1.35)));
  const noteY = labelY + labelsH + 4;
  let ruleY = singleRow ? 415 : 332;
  stats.forEach((stat, i) => {
    const x = M + i * (colW + gap), lead = i === 0;
    elements.push(rect(x, top, colW, lead ? 4 : 1, lead ? p.accent : p.muted, { opacity: lead ? 1 : 0.4 }));
    elements.push(text(stat.value, x, labelY - valueH, colW, valueH, valueSize, lead ? readableAccentOn(p.background, p.foreground, p.accent) : p.foreground, { bold: true, font: f.heading }));
    elements.push(text(stat.label, x, labelY, colW, labelsH, labelSize, p.foreground, { bold: true, font: f.body }));
    const note = stat.note ? typeBox(stat.note, colW, 62, 18, 14) : undefined;
    if (stat.note && note) elements.push(text(stat.note, x, noteY, colW, note.height, note.size, p.muted, { font: f.body }));
    ruleY = Math.max(ruleY, noteY + (note?.height ?? 0) + 16);
  });

  elements.push(rect(M, ruleY, CW, 1, p.muted, { opacity: 0.36 }));
  const itemW = Math.floor((CW - 42) / 2);
  const rowH = Math.floor(((page.takeaway ? 624 : 664) - ruleY) / (singleRow ? 1 : 2));
  const bodySize = proseSize(blocks, itemW - 20, singleRow ? 22 : 20);
  blocks.forEach((block, i) => {
    const x = M + (i % 2) * (itemW + 42), y = ruleY + Math.floor(i / 2) * rowH + (singleRow ? 36 : 14);
    const width = itemW - 20;
    const headSize = fitSize(block.heading, width * .96, singleRow ? 28 : 22, 16);
    const headH = Math.ceil(headSize * 1.35);
    elements.push(rect(x, y + 4, 4, headSize, p.accent));
    elements.push(text(block.heading, x + 18, y, width, headH, headSize, p.foreground, { bold: true, font: f.heading }));
    const offset = headH + (singleRow ? 14 : 6);
    const body = typeBox(block.body, width, rowH - offset - (singleRow ? 40 : 20), bodySize);
    elements.push(text(block.body, x + 18, y + offset, width, body.height, body.size, p.muted, { font: f.body }));
  });
  return elements.concat(takeawayBar(page.takeaway, p, f));
}

/** 表格与决策侧栏共用上下边界，短表居中，指标与表格行数独立。 */
function railLayout(page: LayoutInput, p: PresentationPalette, f: Fonts): PresentationElement[] {
  const table = page.table!;
  const stats = page.stats ?? [];
  const head = header(page, p, f);
  const elements = [...head.elements];
  const darkBg = paletteLuminance(p.background) < 0.25;
  const railX = 918, tableW = railX - M - 28;
  const cols = table.headers.length, rows = table.rows;
  const available = (page.takeaway ? 612 : 640) - head.top;
  const headerH = 52;
  const rowH = Math.min(122, Math.floor((available - headerH) / rows.length));
  const totalH = headerH + rowH * rows.length;
  const top = head.top + Math.floor((available - totalH) / 2);
  elements.push(rect(M, top, tableW, headerH, darkBg ? p.surface : p.foreground));
  elements.push(rect(M, top + totalH - 1, tableW, 1, p.muted, { opacity: 0.48 }));
  if (darkBg) elements.push(rect(M, top + headerH - 2, tableW, 2, p.accent));
  const weights = table.headers.map((h, col) => Math.min(30, Math.max(8, Math.max(units(h), ...rows.map(r => units(r[col] ?? ""))))));
  const weightSum = weights.reduce((a, b) => a + b, 0) || cols;
  const colWidths = weights.map(w => Math.floor((tableW - 16) * w / weightSum));
  let cx = M + 8;
  table.headers.forEach((label, col) => {
    const w = col === cols - 1 ? M + tableW - 8 - cx : colWidths[col]!;
    const cell = typeBox(label, w - 16, headerH - 8, 19, 13);
    elements.push(text(label, cx + 8, top + (headerH - cell.height) / 2, w - 16, cell.height, cell.size, darkBg ? p.foreground : p.background, { bold: true, font: f.heading }));
    cx += w;
  });
  rows.forEach((row, rIdx) => {
    const y = top + headerH + rIdx * rowH;
    if (rIdx > 0) elements.push(rect(M + 8, y, tableW - 16, 1, p.muted, { opacity: 0.22 }));
    let cellX = M + 8;
    table.headers.forEach((_, col) => {
      const w = col === cols - 1 ? M + tableW - 8 - cellX : colWidths[col]!;
      const value = row[col] ?? "";
      if (value) {
        const boxW = Math.max(36, w - 16);
        const cell = typeBox(value, boxW, rowH - 14, rows.length <= 4 ? 22 : 20, 14);
        elements.push(text(value, cellX + 8, y + (rowH - cell.height) / 2, boxW, cell.height, cell.size, p.foreground, { bold: col === 0, font: col === 0 ? f.heading : f.body }));
      }
      cellX += w;
    });
  });

  const rightX = railX + 30, rightW = W - M - rightX;
  const railH = Math.max(totalH, Math.min(available, stats.length * 148));
  const railTop = head.top + Math.floor((available - railH) / 2);
  elements.push(rect(railX, railTop, 1, railH, p.muted, { opacity: 0.3 }));
  const statH = Math.floor(railH / stats.length);
  stats.forEach((stat, i) => {
    const large = stats.length === 1 && statH > 220;
    const label = typeBox(stat.label, rightW, 48, large ? 22 : 18);
    const valueSize = fitSize(stat.value, rightW * .96, large ? 80 : stats.length === 2 ? 56 : 40, 16);
    const valueH = Math.ceil(valueSize * 1.35);
    const note = stat.note ? typeBox(stat.note, rightW, Math.max(38, statH - label.height - valueH - 18), large ? 20 : 17, 14) : undefined;
    const spacing = large ? 16 : 4;
    const contentH = label.height + spacing + valueH + (note ? spacing + note.height : 0);
    const y = railTop + i * statH + Math.max(0, Math.floor((statH - contentH) / 2));
    elements.push(text(stat.label, rightX, y, rightW, label.height, label.size, p.foreground, { bold: true, font: f.body }));
    elements.push(text(stat.value, rightX, y + label.height + spacing, rightW, valueH, valueSize, i === 0 ? readableAccentOn(p.background, p.foreground, p.accent) : p.foreground, { bold: true, font: f.heading }));
    if (note && stat.note) elements.push(text(stat.note, rightX, y + label.height + valueH + 2 * spacing, rightW, note.height, note.size, p.muted, { font: f.body }));
    if (i < stats.length - 1) elements.push(rect(rightX, railTop + (i + 1) * statH, rightW, 1, p.muted, { opacity: 0.22 }));
  });
  return elements.concat(takeawayBar(page.takeaway, p, f));
}

/** 连续序号和箭头表示先后关系，结论独立成带，避免给每一步套上相同的框。 */
function flowLayout(page: LayoutInput, p: PresentationPalette, f: Fonts): PresentationElement[] {
  const blocks = page.blocks ?? [];
  const bullets = page.bullets;
  const head = header(page, p, f);
  const elements = [...head.elements];
  const top = head.top + 18;
  const bottom = page.takeaway ? 614 : 638;
  const gap = 42, colW = Math.floor((CW - gap * (blocks.length - 1)) / blocks.length);
  const accent = readableAccentOn(p.background, p.foreground, p.accent);
  const bandW = Math.floor((CW - 32) / bullets.length);
  const bulletBoxes = bullets.map(item => typeBox(item, bandW - 42, 108, 21, 15));
  const bandH = Math.max(104, ...bulletBoxes.map(box => box.height + 30));
  const bandTop = bottom - bandH;
  const headBoxes = blocks.map(b => typeBox(b.heading, colW, 76, 28, 16));
  const bodyY = top + 106 + Math.max(...headBoxes.map(box => box.height));
  const bodySize = proseSize(blocks, colW, 22);
  blocks.forEach((block, i) => {
    const x = M + i * (colW + gap);
    elements.push(text(String(i + 1).padStart(2, "0"), x, top, 96, 78, 56, accent, { bold: true, font: f.heading }));
    elements.push(rect(x + 100, top + 38, colW - 100, 1, p.muted, { opacity: 0.38 }));
    if (i < blocks.length - 1) elements.push(svgBox(arrowSvg(p.accent), x + colW + 2, top + 30, 36, 16, "流程箭头"));
    const label = headBoxes[i];
    elements.push(text(block.heading, x, top + 90, colW, label.height, label.size, p.foreground, { bold: true, font: f.heading }));
    const body = typeBox(block.body, colW, bandTop - bodyY - 18, bodySize);
    elements.push(text(block.body, x, bodyY, colW, body.height, body.size, p.muted, { font: f.body }));
  });

  elements.push(rect(M, bandTop, CW, bandH, p.foreground));
  bullets.forEach((item, i) => {
    const x = M + 16 + i * bandW;
    const box = bulletBoxes[i];
    if (i > 0) elements.push(rect(x, bandTop + 20, 1, bandH - 40, p.background, { opacity: 0.3 }));
    elements.push(text(item, x + 21, bandTop + (bandH - box.height) / 2, bandW - 42, box.height, box.size, p.background, { bold: true, align: "center", font: f.body }));
  });
  return elements.concat(takeawayBar(page.takeaway, p, f));
}

/** 188-ai S3 / 100-aos 风格：细线外框 + 压边切口标题牌 + 主次分明的系统节点。 */
function architectureLayout(page: LayoutInput, p: PresentationPalette, f: Fonts): PresentationElement[] {
  const blocks = page.blocks ?? [];
  const head = header(page.kicker ? { ...page, kicker: undefined } : page, p, f);
  const elements = [...head.elements];
  const frameTop = head.top + 22, frameH = 602 - frameTop;
  elements.push(rect(M, frameTop, CW, frameH, undefined, { radius: 6, stroke: p.accent, strokeWidth: 1.5 }));
  const badgeText = page.kicker || "SYSTEM BOUNDARY";
  const badgeW = Math.min(480, Math.max(190, Math.round(units(badgeText) * 18 + 40)));
  elements.push(rect(M + 26, frameTop - 16, badgeW, 32, p.background));
  elements.push(rect(M + 26, frameTop - 16, badgeW, 32, p.surface, { radius: 2, stroke: p.accent, strokeWidth: 1 }));
  elements.push(text(badgeText, M + 38, frameTop - 12, badgeW - 24, 26, fitSize(badgeText, badgeW - 24, 18, 14), p.accent, { bold: true, align: "center", font: f.body }));

  const focus = Math.floor(blocks.length / 2);
  const arrowW = 28, gap = arrowW + 6, innerW = CW - 64;
  const colW = Math.floor((innerW - gap * (blocks.length - 1)) / blocks.length);
  const nodeY = frameTop + 56, nodeH = Math.min(276, frameH - 96);
  const focusNumColor = readableAccentOn(p.foreground, p.background, p.accent);
  blocks.forEach((block, i) => {
    const x = M + 32 + i * (colW + gap), isFocus = i === focus;
    const ny = isFocus ? nodeY - 12 : nodeY, nh = isFocus ? nodeH + 24 : nodeH;
    elements.push(rect(x, ny, colW, nh, isFocus ? p.foreground : p.surface, { radius: 4, stroke: isFocus ? p.accent : p.muted, strokeWidth: isFocus ? 2 : 1 }));
    elements.push(text(String(i + 1).padStart(2, "0"), x + 20, ny + 20, 44, 24, 16, isFocus ? focusNumColor : p.accent, { bold: true, font: f.body }));
    elements.push(text(block.heading, x + 20, ny + 52, colW - 40, 52, fitSize(block.heading, colW - 40, isFocus ? 25 : 22, 18, 2), isFocus ? p.background : p.foreground, { bold: true, font: f.heading }));
    elements.push(rect(x + 20, ny + 112, 44, 2, isFocus ? focusNumColor : p.accent, { opacity: isFocus ? 0.85 : 0.65 }));
    elements.push(text(block.body, x + 20, ny + 128, colW - 40, nh - 152, fitSize(block.body, colW - 40, 19, 17, 4), isFocus ? p.background : p.muted, { font: f.body }));
    if (i < blocks.length - 1) {
      elements.push(svgBox(arrowSvg(p.accent), x + colW + 3, frameTop + Math.round(frameH / 2) - 8, arrowW, 16, "模块流向箭头"));
    }
  });
  return elements.concat(takeawayBar(page.takeaway, p, f));
}

const LAYOUT_BUILDERS: Record<PresetLayout, (page: LayoutInput, p: PresentationPalette, f: Fonts) => PresentationElement[]> = {
  hero: heroLayout, agenda: agendaLayout, stats: statsLayout, steps: stepsLayout, compare: compareLayout, timeline: timelineLayout,
  points: pointsLayout, section: sectionLayout, bars: barsLayout, quadrant: quadrantLayout, quote: quoteLayout, outro: outroLayout,
  layers: layersLayout, table: tableLayout, briefing: briefingLayout, scorecard: scorecardLayout, rail: railLayout, flow: flowLayout, architecture: architectureLayout,
};

export function compilePresetLayout(layout: PresetLayout, page: LayoutInput, palette: PresentationPalette, fonts: Fonts): PresentationSlide {
  const invertDeckEnd = layout === "section" || (layout === "outro" && paletteLuminance(palette.background) > paletteLuminance(palette.foreground));
  return {
    title: page.title, layout: "canvas", background: invertDeckEnd ? palette.foreground : palette.background,
    ...(layout === "bars" ? { chart: page.chart } : {}),
    elements: LAYOUT_BUILDERS[layout](page, palette, fonts),
    notes: page.notes, sources: page.sources, bullets: [],
  };
}
