import type { PresentationPalette } from "../interfaces/agent-presentation.js";

export type PresentationFontFamily = "Noto Sans CJK SC" | "Noto Serif CJK SC" | "Noto Sans Mono CJK SC";

export interface PresentationTheme {
  id: string;
  name: string;
  summary: string;
  palette: PresentationPalette;
  /** 可替换的强调色，保留基座配色，用于贴合品牌色或更换点缀气质。 */
  accents: string[];
  fonts: { heading: PresentationFontFamily; body: PresentationFontFamily };
}

/** 基座主题只定配色与字体气质，版式由每页构图决定。 */
export const PRESENTATION_THEMES: readonly PresentationTheme[] = [
  {
    id: "navy", name: "商务深蓝", summary: "汇报、提案、述职竞聘、年度总结",
    palette: { background: "#0B192B", foreground: "#F5F8FC", muted: "#A9BDD2", accent: "#60DDCC", surface: "#142A42" },
    accents: ["#60DDCC", "#F2B84B", "#7AA7FF", "#FF8A65"],
    fonts: { heading: "Noto Sans CJK SC", body: "Noto Sans CJK SC" },
  },
  {
    id: "paper", name: "纸白极简", summary: "通用、学术、极简叙事",
    palette: { background: "#F7F5EF", foreground: "#192C35", muted: "#596B73", accent: "#167B70", surface: "#FFFFFF" },
    accents: ["#167B70", "#B4552D", "#2F5D8A", "#6B4E9E"],
    fonts: { heading: "Noto Serif CJK SC", body: "Noto Sans CJK SC" },
  },
  {
    id: "wine", name: "咨询酒红", summary: "战略、咨询、麦肯锡式分析",
    palette: { background: "#F7F4EE", foreground: "#2B2B2B", muted: "#6B655C", accent: "#7A2B22", surface: "#FFFFFF" },
    accents: ["#7A2B22", "#1F3A5F", "#3E6B4F", "#8A6A2F"],
    fonts: { heading: "Noto Sans CJK SC", body: "Noto Sans CJK SC" },
  },
  {
    id: "forest", name: "学术墨绿", summary: "论文答辩、开题报告、科研",
    palette: { background: "#F5F2EA", foreground: "#1F3A2E", muted: "#5A6B5F", accent: "#8A6A2F", surface: "#FFFFFF" },
    accents: ["#8A6A2F", "#1F5F4A", "#7A2B22", "#2F4E6E"],
    fonts: { heading: "Noto Serif CJK SC", body: "Noto Serif CJK SC" },
  },
  {
    id: "graphite", name: "科技石墨", summary: "产品发布、技术方案、AI 与互联网",
    palette: { background: "#0E1116", foreground: "#E8EEF7", muted: "#8A97A8", accent: "#5B8DEF", surface: "#161B22" },
    accents: ["#5B8DEF", "#7EE0C3", "#F2B84B", "#FF7A6B"],
    fonts: { heading: "Noto Sans CJK SC", body: "Noto Sans CJK SC" },
  },
  {
    id: "classroom", name: "教学暖橙", summary: "课件、培训、少儿与公开课",
    palette: { background: "#FFF8EF", foreground: "#2E2A24", muted: "#7A6F60", accent: "#E8862E", surface: "#FFFFFF" },
    accents: ["#E8862E", "#2E86AB", "#3FA34D", "#C8553D"],
    fonts: { heading: "Noto Sans CJK SC", body: "Noto Sans CJK SC" },
  },
  {
    id: "crimson", name: "党政红金", summary: "党建、思政、主题教育",
    palette: { background: "#FFF9F0", foreground: "#2A1A14", muted: "#7A6A5C", accent: "#A8181C", surface: "#FFFFFF" },
    accents: ["#A8181C", "#C9A227", "#8B1E1E", "#B23A2E"],
    fonts: { heading: "Noto Serif CJK SC", body: "Noto Sans CJK SC" },
  },
  {
    id: "vivid", name: "插画活力", summary: "创意活动、互联网、年轻化传播",
    palette: { background: "#101014", foreground: "#FFFFFF", muted: "#9AA0B4", accent: "#FFD447", surface: "#1A1B24" },
    accents: ["#FFD447", "#4F4FFF", "#FF5CA8", "#3CE0C4"],
    fonts: { heading: "Noto Sans CJK SC", body: "Noto Sans CJK SC" },
  },
];

export const THEME_IDS: string[] = PRESENTATION_THEMES.map(theme => theme.id);

export function themeById(id: string): PresentationTheme | undefined {
  return PRESENTATION_THEMES.find(theme => theme.id === id);
}

export function themePalette(theme: PresentationTheme, accent?: string): PresentationPalette {
  return accent ? { ...theme.palette, accent } : { ...theme.palette };
}

function fontLabel(family: PresentationFontFamily): string {
  return family === "Noto Serif CJK SC" ? "衬线" : family === "Noto Sans Mono CJK SC" ? "等宽" : "无衬线";
}

/** 模型可见的主题清单，与枚举同源生成，避免两处漂移。 */
export function themeListDescription(): string {
  return "整套风格主题（决定配色与字体气质）：" + PRESENTATION_THEMES.map(theme =>
    `${theme.id} ${theme.name}（${theme.summary}；${fontLabel(theme.fonts.heading)}标题）`).join("、");
}
