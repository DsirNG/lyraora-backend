import { lessonCanvas } from "./agent-presentation-lesson.js";
import type { PresentationDeck, PresentationSlide, PresentationPalette, PresentationStat } from "../interfaces/agent-presentation.js";
import { parseElements, parsePalette, sceneColor } from "./agent-presentation-scene-validation.js";
import { themeById, themePalette, PRESENTATION_THEMES, type PresentationTheme } from "./agent-presentation-themes.js";
import { compilePresetLayout, PRESET_LAYOUTS, type LayoutInput, type PresetLayout } from "./agent-presentation-layouts.js";

export class PresentationError extends Error {
  constructor(readonly status: number, message: string) { super(message); this.name = "PresentationError"; }
}
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new PresentationError(400, "PPT 参数必须是对象");
  return value as Record<string, unknown>;
}
function text(value: unknown, max: number, optional = false): string {
  if (optional && value === undefined) return "";
  if (typeof value !== "string" || (!optional && !value.trim()) || value.length > max || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value)) {
    throw new PresentationError(400, "PPT 文字为空、过长或格式无效");
  }
  return value.trim();
}
export function parsePresentationSlide(value: unknown, palette?: PresentationPalette, theme?: PresentationTheme): PresentationSlide {
  const input = object(value);
  const layout = input.layout ?? "bullets";
  if (!["canvas", "lesson", "cover", "bullets", "columns", "cards", "process", "comparison", "chart", "closing", ...PRESET_LAYOUTS].includes(String(layout))) throw new PresentationError(400, "PPT 页面布局无效");
  const bullets = input.bullets ?? [];
  if (!Array.isArray(bullets)) throw new PresentationError(400, "PPT 页面要点格式无效");
  const sources = input.sources ?? [];
  if (!Array.isArray(sources)) throw new PresentationError(400, "PPT 来源格式无效");
  const rich: Partial<PresentationSlide> = {};
  if (input.background !== undefined) rich.background = sceneColor(input.background);
  if (input.elements !== undefined) rich.elements = parseElements(input.elements);
  for (const [key, max] of [["kicker", 28], ["subtitle", 80], ["takeaway", 100]] as const) {
    if (input[key] !== undefined) rich[key] = text(input[key], max, true);
  }
  if (input.blocks !== undefined) {
    if (!Array.isArray(input.blocks)) throw new PresentationError(400, "PPT 内容模块格式无效");
    rich.blocks = input.blocks.map(value => {
      const block = object(value);
      return { heading: text(block.heading, 32), body: text(block.body, 100) };
    });
  }
  if (input.stats !== undefined) {
    if (!Array.isArray(input.stats)) throw new PresentationError(400, "PPT 指标卡格式无效");
    rich.stats = input.stats.map(value => {
      const item = object(value);
      const stat: PresentationStat = { label: text(item.label, 24), value: text(item.value, 16) };
      if (item.note !== undefined) {
        const note = text(item.note, 40, true);
        if (note) stat.note = note;
      }
      return stat;
    });
  }
  if (input.chart !== undefined) {
    const chart = object(input.chart);
    if (chart.emphasis !== undefined || (chart.display !== undefined && !(layout === "bars" && chart.display === "bars")))
      throw new PresentationError(400, "指定 chart.display 或 chart.emphasis 请使用 layout=directed，已排版的 canvas 直接编辑元素");
    if (!Array.isArray(chart.points)) throw new PresentationError(400, "图表数据格式无效");
    rich.chart = { unit: text(chart.unit, 12, true), caption: text(chart.caption, 100, true), points: chart.points.map(value => {
      const point = object(value);
      if (typeof point.value !== "number" || !Number.isFinite(point.value) || point.value < 0 || point.value > 1e12) throw new PresentationError(400, "图表数据必须是有效非负数");
      return { label: text(point.label, 24), value: point.value };
    }) };
  }
  if (input.table !== undefined) {
    if (layout !== "table" && layout !== "rail") throw new PresentationError(400, `${String(layout)} 版式不接受 table；结构化表格请用 table 或 rail 版式`);
    const tbl = object(input.table);
    if (!Array.isArray(tbl.headers) || tbl.headers.length < 2 || tbl.headers.length > 6) {
      throw new PresentationError(400, "table 版式的 headers 需要 2 至 6 列");
    }
    const headers = tbl.headers.map(col => text(col, 32));
    if (!Array.isArray(tbl.rows) || tbl.rows.length < 1 || tbl.rows.length > 8) {
      throw new PresentationError(400, "table 版式的 rows 需要 1 至 8 行");
    }
    const rows = tbl.rows.map(rawRow => {
      if (!Array.isArray(rawRow) || rawRow.length !== headers.length) {
        throw new PresentationError(400, "table 版式每行单元格数量必须与 headers 列数一致");
      }
      return rawRow.map(cell => text(cell, 80, true));
    });
    rich.table = { headers, rows };
  }
  const slide = { ...rich, title: text(input.title, 70), layout: layout as PresentationSlide["layout"],
    bullets: bullets.map(bullet => text(bullet, 120)), notes: text(input.notes, 2000, true),
    sources: sources.map(value => {
      const source = object(value);
      const url = text(source.url, 2000);
      try {
        const parsed = new URL(url);
        if (!["https:", "http:"].includes(parsed.protocol) || parsed.username || parsed.password) throw new Error();
      } catch { throw new PresentationError(400, "PPT 来源链接无效"); }
      return { title: text(source.title, 120), url };
    }),
  };
  if ((PRESET_LAYOUTS as readonly string[]).includes(String(layout))) return compilePresetSlide(layout as PresetLayout, slide, palette, theme);
  if (layout !== "lesson") return slide;
  if (!rich.blocks || rich.blocks.length < 2 || rich.blocks.length > 4 ||
      rich.elements?.length || bullets.length || rich.chart || rich.background) {
    throw new PresentationError(400, "lesson 版式需要 2 至 4 个 blocks，使用整套配色。自定义背景、图表或图示请用 canvas。");
  }
  return lessonCanvas({ ...slide, blocks: rich.blocks }, palette);
}

function compilePresetSlide(layout: PresetLayout, slide: PresentationSlide, palette: PresentationPalette | undefined, theme: PresentationTheme | undefined): PresentationSlide {
  const photo = layout === "hero" && slide.elements?.length === 1 && slide.elements[0].type === "image" ? slide.elements[0] : undefined;
  if ((slide.elements?.length && !photo) || slide.background !== undefined) {
    throw new PresentationError(400, `${layout} 版式由内置骨架生成，不接受 elements 或 background；自由构图请用 canvas`);
  }
  if (layout !== "bars" && slide.chart) throw new PresentationError(400, `${layout} 版式不接受 chart；图表请用 directed 并选择 chart.display`);
  const blocks = slide.blocks ?? [];
  if (layout === "hero") {
    if (blocks.length || slide.stats) throw new PresentationError(400, "hero 版式只接受 title、kicker、subtitle 和最多 3 条 bullets 元信息");
    if (slide.bullets.length > 3) throw new PresentationError(400, "hero 版式最多 3 条 bullets 元信息");
  } else if (layout === "agenda") {
    if (blocks.length < 2 || blocks.length > 6) throw new PresentationError(400, "agenda 版式需要 2 至 6 个 blocks（heading 章节名，body 说明）");
    if (slide.bullets.length || slide.stats) throw new PresentationError(400, "agenda 版式使用 blocks，不接受 bullets 或 stats");
  } else if (layout === "stats") {
    if (!slide.stats || slide.stats.length < 1 || slide.stats.length > 4) throw new PresentationError(400, "stats 版式需要 1 至 4 个 stats（label、value、可选 note）");
    if (blocks.length || slide.bullets.length) throw new PresentationError(400, "stats 版式使用 stats，不接受 blocks 或 bullets");
  } else if (layout === "compare") {
    if (blocks.length !== 2) throw new PresentationError(400, "compare 版式需要恰好 2 个 blocks（左、右两栏）");
    if (slide.bullets.length || slide.stats) throw new PresentationError(400, "compare 版式使用 blocks，不接受 bullets 或 stats");
  } else if (layout === "points") {
    if (blocks.length < 2 || blocks.length > 5) throw new PresentationError(400, "points 版式需要 2 至 5 个 blocks（heading 要点、body 说明）");
    if (slide.bullets.length || slide.stats) throw new PresentationError(400, "points 版式使用 blocks，不接受 bullets 或 stats");
  } else if (layout === "quadrant") {
    if (blocks.length !== 4) throw new PresentationError(400, "quadrant 版式需要恰好 4 个 blocks（四个象限）");
    if (slide.bullets.length || slide.stats) throw new PresentationError(400, "quadrant 版式使用 blocks，不接受 bullets 或 stats");
  } else if (layout === "bars") {
    if (!slide.chart || slide.chart.points.length < 2 || slide.chart.points.length > 8) throw new PresentationError(400, "bars 版式需要 chart 且包含 2 至 8 个 points");
    if (blocks.length || slide.bullets.length || slide.stats) throw new PresentationError(400, "bars 版式使用 chart，不接受 blocks、bullets 或 stats");
  } else if (layout === "section") {
    if (blocks.length || slide.stats || slide.bullets.length) throw new PresentationError(400, "section 版式只接受 title、kicker 和 subtitle");
  } else if (layout === "quote") {
    if (blocks.length || slide.stats || slide.bullets.length) throw new PresentationError(400, "quote 版式只接受 title（引文）、subtitle（出处）和 kicker");
  } else if (layout === "layers") {
    if (blocks.length < 2 || blocks.length > 6) throw new PresentationError(400, "layers 版式需要 2 至 6 个 blocks（heading 层名、body 用顿号分隔模块）");
    if (slide.bullets.length || slide.stats) throw new PresentationError(400, "layers 版式使用 blocks，不接受 bullets 或 stats");
  } else if (layout === "outro") {
    if (blocks.length || slide.stats) throw new PresentationError(400, "outro 版式只接受 title、kicker、subtitle 和最多 3 条 bullets 元信息");
    if (slide.bullets.length > 3) throw new PresentationError(400, "outro 版式最多 3 条 bullets 元信息");
  } else if (layout === "table") {
    if (!slide.table) throw new PresentationError(400, "table 版式需要 table（headers 2 至 6 列，rows 1 至 8 行）");
    if (blocks.length || slide.bullets.length || slide.stats) throw new PresentationError(400, "table 版式使用 table，不接受 blocks、bullets 或 stats");
  } else if (layout === "briefing") {
    if (blocks.length < 2 || blocks.length > 4 || !slide.stats || slide.stats.length < 1 || slide.stats.length > 3) {
      throw new PresentationError(400, "briefing 版式需要 2 至 4 个 blocks 与 1 至 3 个 stats");
    }
    if (slide.bullets.length || slide.table) throw new PresentationError(400, "briefing 版式使用 blocks 和 stats，不接受 bullets 或 table");
  } else if (layout === "scorecard") {
    if (!slide.stats || slide.stats.length < 2 || slide.stats.length > 4 || blocks.length < 2 || blocks.length > 4) {
      throw new PresentationError(400, "scorecard 版式需要 2 至 4 个 stats 与 2 至 4 个 blocks");
    }
    if (slide.bullets.length || slide.table) throw new PresentationError(400, "scorecard 版式使用 stats 和 blocks，不接受 bullets 或 table");
  } else if (layout === "rail") {
    if (!slide.table || slide.table.headers.length > 4 || slide.table.rows.length > 6 || !slide.stats || slide.stats.length < 1 || slide.stats.length > 3) {
      throw new PresentationError(400, "rail 版式需要 table（2 至 4 列、1 至 6 行）与 1 至 3 个 stats");
    }
    if (blocks.length || slide.bullets.length) throw new PresentationError(400, "rail 版式使用 table 和 stats，不接受 blocks 或 bullets");
  } else if (layout === "flow") {
    if (blocks.length < 3 || blocks.length > 4 || slide.bullets.length < 2 || slide.bullets.length > 3) {
      throw new PresentationError(400, "flow 版式需要 3 至 4 个 blocks 与 2 至 3 条 bullets");
    }
    if (slide.stats || slide.table) throw new PresentationError(400, "flow 版式使用 blocks 和 bullets，不接受 stats 或 table");
  } else if (layout === "architecture") {
    if (blocks.length < 3 || blocks.length > 5) throw new PresentationError(400, "architecture 版式需要 3 至 5 个 blocks");
    if (slide.bullets.length || slide.stats || slide.table) throw new PresentationError(400, "architecture 版式使用 blocks，不接受 bullets、stats 或 table");
  } else {
    if (blocks.length < 3 || blocks.length > 5) throw new PresentationError(400, `${layout} 版式需要 3 至 5 个 blocks`);
    if (slide.bullets.length || slide.stats) throw new PresentationError(400, `${layout} 版式使用 blocks，不接受 bullets 或 stats`);
  }
  const themeSpec = theme ?? PRESENTATION_THEMES[0];
  const page: LayoutInput = {
    title: slide.title, kicker: slide.kicker, subtitle: slide.subtitle, takeaway: slide.takeaway,
    photo, blocks, bullets: slide.bullets, stats: slide.stats, chart: slide.chart, table: slide.table, notes: slide.notes, sources: slide.sources,
  };
  return compilePresetLayout(layout, page, palette ?? themePalette(themeSpec), themeSpec.fonts);
}
function hexLum(hex: string): number {
  const c = (i: number) => {
    const v = Number.parseInt(hex.slice(i, i + 2), 16) / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * c(1) + 0.7152 * c(3) + 0.0722 * c(5);
}

/** 为 3 页及以上的整套画册内页补齐克制的出版物页脚与页码锚点，不覆盖满幅图片页或已自定义底栏的页面。 */
function addEditorialFolio(slides: PresentationSlide[], deckTitle: string, resolvedPalette: PresentationPalette, headingFont: PresentationTheme["fonts"]["body"]): PresentationSlide[] {
  if (slides.length < 3) return slides;
  const total = String(slides.length).padStart(2, "0");
  const runningTitle = deckTitle.slice(0, 36);
  return slides.map((slide, idx) => {
    if (idx === 0 || slide.layout !== "canvas" || !slide.elements || slide.elements.length > 195) return slide;
    const hasFullBleedImage = slide.elements.some(e => e.type === "image" && e.width >= 1200 && e.height >= 680);
    const hasBottomChrome = slide.elements.some(e => e.y + e.height >= 696
      || (e.type === "text" && e.y >= 640 && (e.opacity ?? 1) >= .35
        && ((e.width <= 480 && (e.fontSize ?? 28) <= 20) || /^\s*\d{1,2}(?:\s*\/\s*\d{1,2})?\s*$/.test(e.text ?? ""))));
    if (hasFullBleedImage || hasBottomChrome) return slide;
    const bg = slide.background ?? resolvedPalette.background;
    const darkBg = hexLum(bg) < 0.25;
    const folioColor = darkBg
      ? (hexLum(resolvedPalette.background) > 0.5 ? resolvedPalette.background : resolvedPalette.muted)
      : (hexLum(resolvedPalette.muted) < hexLum(bg) ? resolvedPalette.muted : resolvedPalette.foreground);
    const folioOpacity = darkBg ? 0.55 : 0.72;
    return {
      ...slide,
      elements: [
        ...slide.elements,
        { type: "text", x: 58, y: 696, width: 460, height: 18, text: runningTitle, fontSize: 11, color: folioColor, opacity: folioOpacity, fontFamily: headingFont, align: "left" },
        { type: "text", x: 1120, y: 696, width: 102, height: 18, text: `${String(idx + 1).padStart(2, "0")} / ${total}`, fontSize: 11, color: folioColor, opacity: folioOpacity, fontFamily: headingFont, align: "right" },
      ],
    };
  });
}

export function parsePresentationDeck(value: unknown): PresentationDeck {
  const input = object(value);
  if (!Array.isArray(input.slides) || input.slides.length < 1 || input.slides.length > 20) throw new PresentationError(400, "PPT 需要 1 到 20 页");
  const language = input.language ?? "zh-CN", theme = input.theme ?? "navy";
  const spec = themeById(String(theme));
  if (!["zh-CN", "en-US"].includes(String(language)) || !spec) throw new PresentationError(400, "PPT 语言或主题无效");
  const accent = input.accent === undefined ? undefined : sceneColor(input.accent);
  let palette = input.palette === undefined ? undefined : parsePalette(input.palette);
  // navy/paper 不传 palette 时沿用渲染器内置默认色，保持旧文稿行为；其余主题与显式 accent 解析成整套配色。
  if (!palette && (accent !== undefined || (theme !== "navy" && theme !== "paper"))) palette = themePalette(spec, accent);
  const deckTitle = text(input.title, 100);
  const parsedSlides = input.slides.map((value, index) => {
    try {
      return parsePresentationSlide(value, palette, spec);
    } catch (error) {
      if (error instanceof PresentationError && error.status === 400) {
        throw new PresentationError(400, "PPT 第 " + (index + 1) + " 页：" + error.message);
      }
      throw error;
    }
  });
  const slides = addEditorialFolio(parsedSlides, deckTitle, palette ?? themePalette(spec), spec.fonts.body);
  const deck: PresentationDeck = { title: deckTitle, language: language as PresentationDeck["language"],
    theme: spec.id, slides };
  if (palette) deck.palette = palette;
  if (new TextEncoder().encode(JSON.stringify(deck)).length > 512 * 1024) throw new PresentationError(413, "PPT 内容超过安全大小限制");
  return deck;
}
