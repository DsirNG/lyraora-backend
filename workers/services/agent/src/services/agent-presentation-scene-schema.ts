const color = { type: "string", pattern: "^#[a-fA-F0-9]{6}$" };
export const presentationPaletteSchema = {
  type: "object", additionalProperties: false,
  description: "整套自定义配色（5 个色号），优先级高于 theme 与 accent；用户给出品牌色时传入",
  properties: { background: color, foreground: color, muted: color, accent: color, surface: color },
  required: ["background", "foreground", "muted", "accent", "surface"],
};
export const presentationElementsSchema = {
  type: "array", maxItems: 200,
  description: "自由构图，1280×720坐标。每页元素可部分超出画布，超出部分会被裁切，重要文字应完整可见。线框宽高至少1，字号8至160，透明度单独传opacity，颜色只用#RRGGBB。按数组顺序从底层到顶层。每页根据内容决定图片、SVG、原生文字和形状，无固定模板。文字与背景分开以便编辑。canvas页面必须把全部可见内容写在elements；title只作为目录标题。",
  items: { type: "object", additionalProperties: false, required: ["type", "x", "y", "width", "height"], properties: {
    type: { type: "string", enum: ["text", "shape", "image", "svg"] },
    x: { type: "number", minimum: -2560, maximum: 2560 }, y: { type: "number", minimum: -1440, maximum: 1440 },
    width: { type: "number", minimum: 1, maximum: 2560 }, height: { type: "number", minimum: 1, maximum: 1440 },
    text: { type: "string", maxLength: 4000 }, fontSize: { type: "number", minimum: 8, maximum: 160, description: "画布像素字号，正文通常24至30，标题44至72，按实际构图决定" },
    fontFamily: { type: "string", enum: ["Noto Sans CJK SC", "Noto Serif CJK SC", "Noto Sans Mono CJK SC"], description: "按场景选择字体：无衬线适合产品与商务，衬线适合文化与叙事，等宽适合代码与参数；标题与正文可分别选择，保持层级统一" },
    color, bold: { type: "boolean" }, align: { type: "string", enum: ["left", "center", "right"] },
    fill: color, stroke: color, strokeWidth: { type: "number", minimum: 0, maximum: 30 },
    gradient: { type: "array", minItems: 2, maxItems: 2, items: color, description: "形状的线性渐变两色（起点色、终点色），覆盖 fill；用于背景块、强调条等需要层次的形状" },
    gradientAngle: { type: "number", minimum: 0, maximum: 360, description: "渐变角度：0 从左到右，90 从上到下" },
    shadow: { type: "boolean", description: "形状柔和投影，用于卡片或浮层，克制使用" },
    shape: { type: "string", enum: ["rect", "ellipse", "line"] }, radius: { type: "number", minimum: 0, maximum: 360 },
    opacity: { type: "number", minimum: 0, maximum: 1 },
    attachmentId: { type: "integer", minimum: 1, description: "用户上传的图片附件ID，与assetId二选一；不可猜测" },
    assetId: { type: "integer", minimum: 1, description: "prepare_presentation_image、import_presentation_image或素材查询返回的已保存图片素材ID，与attachmentId二选一；等待图片保存成功再引用" },
    svg: { type: "string", maxLength: 32000, description: "直接编写自包含 <svg viewBox='0 0 600 360'>…</svg>，比例匹配元素。用path、基本图形、渐变、分组和显式fill/stroke，箭头用polygon。禁用style、marker、use。禁止脚本、foreignObject、外部链接、图片和网络资源。适合图标、关系图、抽象插图，不用无关圆环代替主题配图" },
    alt: { type: "string", maxLength: 300, description: "图片或插图的内容说明" },
    fit: { type: "string", enum: ["cover", "contain"], description: "cover居中裁切填满，contain完整显示；产品包装和证据截图优先contain" },
  } },
};
