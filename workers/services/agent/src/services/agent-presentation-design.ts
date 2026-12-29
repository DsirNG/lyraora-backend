import type { PresentationDeck, PresentationElement } from "../interfaces/agent-presentation.js";

// Only static art direction reaches the tool schema. Never interpolate user input.
const directions: [RegExp, string][] = [
  [/波普|潮流|pop art/i,"波普拼贴（#F2EA4E柠黄/#111111墨黑/#E8591E朱红，无衬线80px粗标题）：高饱和撞色分块、超大编号与简洁图形穿插"],
  [/水墨|国风|新中式|非遗|东方美学/,"东方画册（#F7F5EE宣纸白/#1B2420墨黑/#A44821朱砂/#FFFFFF卡片，衬线标题）：沿主体视线方向留白，用1px细线索引、山水或空间SVG线稿配合偏轴排版"],
  [/极简|minimal/i,"极简杂志（#ECE8E1雾白/#191B1D炭黑/#A44821点缀，轻字重标题与极小标签）：集中留白、单一几何细线母题、零阴影零渐变"],
  [/复古|vintage/i,"复古印刷（#F6EBD9奶油纸/#3B2A20深棕/#A8352A氧化红，衬线标题配等宽页码）：粗细双线页眉与期号角标，用briefing/quote/canvas穿插"],
  [/电影|cinema/i,"电影叙事（#0F1116暗银幕/#F4F1EA柔白/#D99B4E暖金）：宽幅暗部留字、高对比章节转折与大字短句"],
  [/财报|经营|季度|分析报告|汇报|复盘|financial|quarterly|review/i,"经营简报（#FAFAF7纸白底/#172E44深墨蓝/#E4572E朱红偏差强调/#FFFFFF卡片）：按要回答的问题安排关键指标与趋势或比较图，每页标题直接写结论，可比指标对齐基线，转折时突出决策"],
  [/论文|答辩|科研|research/i,"科研图版（#F8FAFC冷白/#0F2338墨蓝/#1F5D9B孔雀蓝/#FFFFFF卡片）：顶部粗细双线页眉，用briefing/rail/table呈现结论-证据-局限三层结构"],
  [/宠物|狗粮|猫粮|食品|餐饮|pet food/i,"生活杂志（#F7F3EA燕麦白/#19332D松绿/#D66837柿橙/#FFFFFF卡片，衬线短标题）：自然侧光照片展现质感，数据页突出有依据的比较"],
  [/教育|儿童|绘本|kids/i,"绘本课堂（#F8FAFF天空浅底/#1B2C3E深蓝/#E8862E杏橙/#FFFFFF卡片）：连续场景、清晰分区与启发式提问"],
  [/建筑|空间设计|图书馆|architecture/i,"建筑图录（#F6F3EC暖纸白/#222526炭黑/#B5472F朱砂索引/#FFFFFF卡片）：禁止手画空心方框，无照片页用canvas编排自包含SVG平面/剖面线稿或table/briefing/points，以轴线或空间进深组织阅读顺序"],
  [/旅行|旅游|travel/i,"旅行手记（#F6F2E8砂岩浅底/#14363B深青/#C9643B赭红/#FFFFFF卡片）：全幅地景、SVG路线图与points风物卡穿插"],
  [/奢侈|珠宝|腕表|luxury/i,"精品橱窗（#111216黑丝绒底/#F6F2E8暖白/#C8A862细线暖金，衬线标题）：极高留白与1px金线框"],
  [/游戏|电竞|gaming/i,"竞技海报（#121324深紫黑/#F7FAFF冷白/#B9F27C荧光绿）：高对比色块、超大指标数字与flow/architecture机制页"],
  [/环保|可持续|能源|climate/i,"生态纪实（#F4F6F4岩灰白/#182C25苔绿/#2D7A5E森林绿）：按观察尺度展示实测数据，路径关系可用SVG地图"],
  [/人工智能|科技|机器人|\bai\b|tech|agent|saas/i,"编辑科技风（按题材选深炭#171B1E、暖纸#F5F0E6或蓝图深蓝#07111F；主强调#36D8E8青或#D7BE46明黄）：无图时多用flow/architecture/briefing/scorecard，细描边+1px网线+箭头流向替代厚重投影大白块"],
  [/品牌|设计|design|brand/i,"瑞士平面（#F7F4EE米白/#17181A墨黑/#E8591E电橙/#FFFFFF卡片）：非对称网格、巨型编号(80-120px)与粗细双线"]
];

const teaching = /课件|授课|公开课|教学|微课|课堂|说课|讲课|年级|\b(?:courseware|lessons?|lectures?|teaching|classroom)\b/i;

const productDirection = "产品介绍可按核心主张(hero)、旧流程痛点(flow)、系统架构(architecture)、核心指标与能力(briefing/scorecard)、真实案例(table/canvas)和下一步(outro)组织，按实际证据取舍，避免无内容的过渡页。";
const lessonDirection = [
  "课堂课件：按年级和课时设计。用户题目、指定页数、教材和版式优先。首屏用可回答的情境问题引入；正文按观察、讲解、示范、辨错、练习、反馈展开。每页有能单独看懂的具体内容。",
  "讲解用有标注的图示或原文证据配解释。数学分步写出等式和依据，科学展示变量和观察，人文给出材料与分析。用颜色对应图文，图形要表达真实比例与关系。",
  "例题或分步讲解可用lesson，图解和对照用canvas。建议纸白底、墨绿标题、橙色突出变化。1280×720正文26–32px，标题42–50px；讲解页至少有两层信息，避免整页单句、目录填页、巨字海报或把关键信息全藏进备注。",
  "安排独立练习，答案和过程放后页或教师备注。notes写具体提问、预计回答、易错点。交付前逐页核对答案、图形比例、步骤、投影可读性，空洞页补例子或合并。"
].join("");

export function artDirection(topic: string, topicOnly = false): string {
  if (teaching.test(topic)) return lessonDirection;
  const style = directions.find(([pattern]) => pattern.test(topic))?.[1] ??
    "现代编辑风格，可从纸白#F7F5EF、深墨#151827与单一强调色起步。让对齐、疏密和字号区分主题、证据与图注";
  return [
    /产品介绍|产品发布|product (?:intro|launch)/i.test(topic) ? productDirection : "",
    "仅用于新稿，用户要求、参考稿和品牌规范优先。建议方向：" + style + "。",
    topicOnly ? "" : generalDirection,
  ].join("");
}

export const generalDirection = [
  "先明确受众要记住的一个判断。用两种不同的叙事或构图在内部比较，看哪种能让关键证据更易读、更贴近品牌，再选定一种。贯穿整套的视觉母题应来自具体题材，删去换任何主题都成立的装饰。",
  "在1280×720画布上先定边距、标题基线和列宽。可从封面64–84px、内页标题40–48px、正文20–26px起排，按内容密度与观看距离调整。中文换行保留词组，数字紧跟单位，注释贴近所指对象。缩小时还能辨认主旨，放大后能查到依据。",
  "新稿先逐页规划视觉主体。除非明确要求纯文字、禁图或固定模板，主动在关键页落实配图或图解。实物和场景优先用可用照片，流程、机制、空间关系直接在layout=canvas的elements中写type=svg、x、y、width、height、alt和svg源码，不调用生图工具。标题、说明和图中标签用独立可编辑text。战略汇报可用汇聚图表示资源取舍、路径与分支表示里程碑和停止条件，不编造数据。",
  "提交前检查图是否已实际嵌入，若整稿只有细线、文字分栏或小图标，重排最需要解释的页面，让主图与文字互补。",
  "比较页统一尺度与位置，叙事转折可通过留白、取景远近、版式疏密或明暗变化体现。需要图解时用canvas和安全SVG同时表达结构与标注，照片保留主体和视线空间。不要用矩形卡片代替所有关系。仅根据实际提供的图像与数据做判断。"
].join("");

function hexLum(hex: string): number {
  const ch = (i: number) => {
    const v = Number.parseInt(hex.slice(i, i + 2), 16) / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * ch(1) + 0.7152 * ch(3) + 0.0722 * ch(5);
}

function warmPaper(hex: string): boolean {
  const [r, g, b] = [1, 3, 5].map(i => Number.parseInt(hex.slice(i, i + 2), 16));
  const light = hexLum(hex);
  return light > .42 && light < .82 && r >= g && g > b && r - b > 30 && r - g < 36;
}

type Ink = { x: number; y: number; width: number; height: number };
type Collision = { page: number; element: number; other: number; kind: "overlap" | "occluded" };

// The renderer uses top-anchored Noto text with 1.35em leading. Estimate ink per
// line, leaving out whitespace and the unused area of oversized text frames.
function textInk(e: PresentationElement): Ink[] {
  const size = e.fontSize ?? 28;
  const lines: Ink[] = [];
  const mono = e.fontFamily === "Noto Sans Mono CJK SC";
  const align = e.align === "right" ? 1 : e.align === "center" ? .5 : 0;
  let y = e.y + .3 * size;
  let advance = 0, start = 0, end = 0;
  const flush = () => {
    if (end > start) {
      const x = e.x + align * (e.width - advance) + start;
      lines.push({ x, y, width: end - start, height: .83 * size });
    }
    y += size * 1.35;
    advance = start = end = 0;
  };
  for (const ch of e.text ?? "") {
    if (ch === "\n") { flush(); continue; }
    const em = !/[ -~]/.test(ch) ? 1 : mono ? .5 : /[ ilI.,:;!|']/.test(ch) ? .25
      : /[mwMW]/.test(ch) ? .85 : /[A-Z]/.test(ch) ? .63 : .54;
    const width = em * size;
    if (advance > 0 && advance + width > e.width) flush();
    if (y >= e.y + e.height) break;
    advance += width;
    if (!/\s/.test(ch)) end = advance;
    else if (end === 0) start = advance;
  }
  flush();
  return lines;
}

// Only later, opaque fills can definitively cover text. An SVG, photo or
// stroked outline can have transparent regions that require visual inspection.
function opaqueFill(e: PresentationElement): Ink[] {
  if (e.type !== "shape" || e.shape === "line" || (!e.fill && !e.gradient) || (e.opacity ?? 1) < .95) return [];
  // Use an inscribed rectangle, never the empty corners of a curved shape.
  if (e.shape === "ellipse") {
    return [{ x: e.x + e.width * .15, y: e.y + e.height * .15, width: e.width * .7, height: e.height * .7 }];
  }
  const inset = Math.min(e.radius ?? 0, e.width / 2, e.height / 2) * .3;
  return [{ x: e.x + inset, y: e.y + inset, width: e.width - 2 * inset, height: e.height - 2 * inset }];
}

// Each set contains disjoint rows sorted from top to bottom. Scan them in
// linear time and require substantial overlap on both axes to allow font drift.
function collisionScore(a: Ink[], b: Ink[], covering: boolean): number {
  let best = 0;
  for (let i = 0, j = 0; i < a.length && j < b.length;) {
    const p = a[i], q = b[j];
    const bottom = p.y + p.height, otherBottom = q.y + q.height;
    const h = Math.min(bottom, otherBottom) - Math.max(p.y, q.y);
    const w = Math.min(p.x + p.width, q.x + q.width) - Math.max(p.x, q.x);
    const height = covering ? p.height : Math.min(p.height, q.height);
    const width = covering ? p.width : Math.min(p.width, q.width);
    if (h >= height * .5 && w >= Math.min(width * .45, height * 2)) {
      best = Math.max(best, (h / height) * (w / width));
    }
    if (bottom <= otherBottom) i++;
    if (otherBottom <= bottom) j++;
  }
  return best;
}

/** One highest-confidence conflict per page. Page and element numbers are 1-based. */
export function presentationCollisions(deck: PresentationDeck): Collision[] {
  const result: Collision[] = [];
  deck.slides.forEach((slide, page) => {
    if (slide.layout !== "canvas" || !slide.elements) return;
    const elements = slide.elements;
    const regions = elements.map(e => e.type === "text"
      ? (e.opacity ?? 1) < .35 ? [] : textInk(e)
      : opaqueFill(e));
    let best = 0, conflict: Collision | undefined;
    for (let i = 0; i < elements.length && best < 1; i++) {
      if (elements[i].type !== "text" || !regions[i].length) continue;
      for (let j = i + 1; j < elements.length; j++) {
        if (!regions[j].length) continue;
        const covering = elements[j].type !== "text";
        const score = collisionScore(regions[i], regions[j], covering);
        if (score <= best) continue;
        best = score;
        conflict = { page: page + 1, element: i + 1, other: j + 1, kind: covering ? "occluded" : "overlap" };
      }
    }
    if (conflict) result.push(conflict);
  });
  return result;
}

// Advisory only: repeated grids can be intentional, particularly in financial reports.
function preserveTextLayout(topic: string) {
  return /纯文字|纯文本|只用文字|仅用文字|禁图|无图版|(?:不要|不用|不加|不放|不使用|禁止)(?:任何)?(?:配图|图片|插图|图形|图解|图示|图像|图表|SVG)|(?:保持|保留|沿用|遵循|固定|严格按)(?:原有?|现有|指定)?(?:模板|版式|布局)|text[- ]only|no (?:images|visuals|illustrations|graphics)|(?:preserve|keep|follow) (?:the )?(?:original )?(?:template|layout)/i.test(topic);
}

// Advisory only. A slide with a tiny logo or a mostly cropped image may still be a text column.
function visualCoverage(deck: PresentationDeck): string[] {
  if (deck.slides.length < 4) return [];
  const sparse: number[] = [];
  const columns = new Map<string, number[]>();
  const visibleArea = (e: PresentationElement) => Math.max(0, Math.min(1280, e.x + e.width) - Math.max(0, e.x))
    * Math.max(0, Math.min(720, e.y + e.height) - Math.max(0, e.y));
  deck.slides.forEach((slide, i) => {
    if (slide.chart || slide.layout === "chart" || slide.layout === "process") return;
    const visible = (slide.elements ?? []).filter(e => (e.opacity ?? 1) >= .35);
    if (visible.some(e => (e.type === "image" || e.type === "svg") && visibleArea(e) >= 1280 * 720 * .05)) return;
    // Preserve native diagrams with substantial connected objects, excluding rules and page backgrounds.
    const objects = visible.filter(e => e.type === "shape" && e.shape !== "line" && Math.min(e.width, e.height) >= 36
      && visibleArea(e) >= 4800 && visibleArea(e) < 450000);
    if (objects.length >= 3 && (objects.some(e => e.shape === "ellipse") || visible.some(e => e.shape === "line" && e.width > 8 && e.height > 8))) return;
    const body = visible.filter(e => e.type === "text" && e.text?.trim() && e.y >= 130 && e.y < 610 && e.width >= 120);
    if (body.length < 3 && !slide.blocks?.length && !slide.bullets?.length) return;
    sparse.push(i + 1);
    const anchors = [...new Set(body.map(e => Math.round(e.x / 80)))].sort((a,b) => a - b);
    if (anchors.length < 2 || anchors.length > 4) return;
    // Ignore small horizontal shifts between otherwise identical text grids.
    const key = [...columns.keys()].find(existing => {
      const grid = existing.split(",").map(Number);
      return grid.length === anchors.length && grid.every((x, index) => Math.abs(x - anchors[index]!) <= 2);
    }) ?? anchors.join(",");
    columns.set(key, [...(columns.get(key) ?? []), i + 1]);
  });
  const notes: string[] = [];
  if (sparse.length >= Math.max(3, Math.ceil(deck.slides.length * .6))) {
    const target = sparse.find(page => /阶段|路线|流程|路径|roadmap|process/i.test(deck.slides[page - 1]!.title));
    const suggestion = target ? "第" + target + "页可直接画SVG路径，标明节点和推进条件" : "选取关键关系用自包含SVG图解，场景页复用相关图片";
    notes.push("全稿有" + sparse.length + "页以文字为主，" + suggestion + "，标签保留可编辑文字。仅在有助理解时调整，勿重复生图。");
  }
  const repeated = [...columns.values()].find(pages => pages.length >= 3);
  if (repeated) notes.push("第" + repeated.join("、") + "页文字分栏重复，除连续对照外，选择一页改用图文主次构图或关系图。");
  return notes;
}

export function designReview(deck: PresentationDeck, topic = ""): string[] {
  const isLesson = teaching.test(topic) || teaching.test(deck.title);
  const findings = presentationCollisions(deck).map(({ page, element, other, kind }) => kind === "overlap"
    ? `第${page}页元素${element}与元素${other}文字重叠，请错开两段文字的位置，保留完整内容并复查换行`
    : `第${page}页元素${element}的文字被元素${other}遮挡，请将衬底移到文字下层或移开遮挡图形`);
  const preserveLayout = preserveTextLayout(topic);
  if (!preserveLayout) findings.push(...visualCoverage(deck));
  let previous = "", run = 0;
  deck.slides.forEach((slide, i) => {
    const bg = slide.background ?? deck.palette?.background;
    const elements = slide.elements ?? [];
    const texts = elements.filter(e => e.type === "text" && e.text?.trim() && (e.opacity ?? 1) >= .35);
    if (texts.some(e => e.x < 0 || e.y < 0 || e.x + e.width > 1280 || e.y + e.height > 720))
      findings.push("第" + (i + 1) + "页文本框部分超出画布，核对可见文字是否被裁切。留白或有意出血无需修改。");
    if (isLesson && (i > 0 || deck.slides.length === 1) && slide.layout === "canvas") {
      // Count visible content only. A large diagram can be the entire learning activity.
      const copy = texts.map(e => e.text).join("").replace(/\s/g, "");
      const visual = elements.some(e => (e.type === "image" || e.type === "svg") && e.width * e.height > 150000)
        || elements.filter(e => e.type === "shape").length >= 6;
      if (copy.length < 40 && !visual)
        findings.push("第" + (i + 1) + "页课件信息偏少，核对是否需要补充例题、依据或带标注图解");
    }
    const sizes = texts.map(e => e.fontSize ?? 28);
    if (sizes.length >= 3 && Math.max(...sizes) < 1.3 * Math.min(...sizes))
      findings.push("第" + (i + 1) + "页字号接近，检查主次层级");
    if (slide.layout === "canvas" && sizes.length >= 3 && Math.max(...sizes) < 34)
      findings.push("第" + (i + 1) + "页最大标题偏小（不足34px），核对投影可读性，可用字号、字重或留白区分层级");
    if (texts.some(e => (e.fontSize ?? 28) < 20 && (e.text?.length ?? 0) > 40))
      findings.push("第" + (i + 1) + "页长段小字，考虑精简或移至备注");
    if (slide.layout === "canvas" && !slide.chart && elements.length >= 4) {
      const hasMediaOrVector = elements.some(e => e.type === "image" || e.type === "svg");
      const largeBoxes = elements.filter(e => e.type === "shape" && e.width >= 180 && e.height >= 120).length;
      const hairlines = elements.filter(e => e.type === "shape" && (e.width <= 3 || e.height <= 3)).length;
      if (!preserveLayout && !hasMediaOrVector && largeBoxes >= 2 && hairlines <= 1 && i > 0) {
        findings.push("第" + (i + 1) + "页缺少SVG图解/配图且存在大片纯矩形框，建议改用briefing/scorecard/rail/flow或补充SVG示意图");
      }
    }
    if (bg && warmPaper(bg) && !/复古|暖黄|米黄|羊皮纸|vintage|sepia|parchment/i.test(topic)) {
      findings.push("第" + (i + 1) + "页浅色底偏暗发黄（" + bg + "），若无品牌或材质要求可提亮纸色");
    }
    const signature = slide.layout !== "canvas" ? slide.layout : elements
      .filter(e => e.type !== "shape" && (e.opacity ?? 1) >= .35)
      .map(e => [e.type, ...[e.x, e.y, e.width, e.height].map(v => Math.round(v / 48))].join(","))
      .sort().join("|");
    run = signature && signature === previous ? run + 1 : 1;
    if (run === 3 && !preserveLayout) findings.push("第" + (i - 1) + "至" + (i + 1) + "页构图相似，若无连续对照需求，可改变图文比例或信息密度来突出重点");
    previous = signature;
  });
  return findings.slice(0, 6);
}
