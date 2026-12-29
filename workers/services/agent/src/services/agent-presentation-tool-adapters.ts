import { paletteReview, shotInput, type ArtSession } from "./agent-presentation-art.js";
import { directorBrief, layoutDirection } from "./agent-presentation-director.js";
import { artDirection, designReview, generalDirection } from "./agent-presentation-design.js";
import { THEME_IDS, themeListDescription } from "./agent-presentation-themes.js";
import { CHART_DISPLAYS, PRESET_LAYOUT_GUIDANCE, PRESET_LAYOUTS } from "./agent-presentation-layouts.js";
import type { AgentWebResearchSession } from "./agent-web-research-service.js";
import { AgentWebResearchError } from "./agent-web-research-service.js";
import type { PresentationMaterialService } from "./presentation-material-service.js";
import type { PresentationPort } from "../interfaces/agent-presentation.js";
import type { AgentToolDefinition } from "./agent-tool-registry.js";
import type { AgentTool } from "./agent-tool-runtime.js";
import { AgentToolExecutionError } from "./agent-tool-runtime.js";
import { PresentationError } from "./agent-presentation-validation.js";
import { preparePresentationDeck } from "./agent-presentation-preparation.js";
import { presentationElementsSchema, presentationPaletteSchema } from "./agent-presentation-scene-schema.js";
import { AgentImageError, type AgentImageService } from "./agent-image-service.js";

const slide = { type: "object", properties: {
  title: { type: "string", minLength: 1, maxLength: 70 },
  layout: { type: "string", enum: ["canvas", "directed", "lesson", ...PRESET_LAYOUTS, "cover", "bullets", "columns", "cards", "process", "comparison", "chart", "closing"], description: "数据页先明确读者要回答的问题。比较标准图形与针对本题的自由构图，按可读性选择 directed + chart.display 或 canvas。单张实景可用 directed 或 hero。自由组织图文和自定义图解用 canvas。课件图解用canvas。lesson用于板书或例题，传title、可选kicker、subtitle、takeaway和2至4个blocks，不传elements、bullets、chart。用整套配色，不传background。title建议22个汉字以内，subtitle和takeaway各36个汉字以内。每步heading建议9个汉字以内，body建议48个汉字以内。内置版式骨架按对应字段填内容，除hero可带单张image外不接受elements或background：hero 封面（title、kicker、subtitle，bullets最多3行元信息，无图时用文字与几何元素建立层次）；agenda 目录（2至6个blocks：heading章节、body说明）；briefing 左要点右指标简报（2至4个blocks配1至3个stats）；scorecard 上指标下双栏清单（2至4个stats配2至4个blocks）；rail 左表格右决策侧栏（table 2至4列1至6行配1至3个stats）；flow 箭头流程图+底部结论对比带（3至4个blocks配2至3条bullets）；architecture 外框切口标题系统架构图（3至5个blocks）；stats 指标卡（1至4个stats：label/value/note）；table 结构化对比表/参数清单（headers 2至6列、rows 1至8行）；steps 流程步骤（3至5个blocks：heading步骤名、body说明）；compare 左右对比（恰好2个blocks）；timeline 里程碑（3至5个blocks：heading时间、body事件）；points 三栏要点（2至5个blocks：heading要点、body说明）；section 深色章节过渡页（title、kicker、subtitle）；bars 固定横条图（chart 2至8个points，不传其他内容）；quadrant 十字四象限（恰好4个blocks）；quote 观点页（title为引文、subtitle为出处）；outro 结尾页（title、kicker、subtitle，bullets最多3行元信息）；layers 分层架构（2至6个blocks：heading层名、body用顿号分隔模块）。需要图片、空间/机制/流程SVG图解或特殊构图时用canvas自由安排图片、自包含SVG、文字与形状。其余为旧文稿兼容布局。按信息关系和叙事安排构图，统一对齐基线、颜色含义和文字层次。" },
  background: { type: "string", pattern: "^#[a-fA-F0-9]{6}$", description: "本页背景，可与整套配色不同" },
  elements: presentationElementsSchema,
  kicker: { type: "string", maxLength: 28, description: "简短章节标签，如产品定位、工作流程；使用文稿语言" },
  subtitle: { type: "string", maxLength: 80, description: "说明本页背景或支撑标题的关键判断，避免重复标题" },
  takeaway: { type: "string", maxLength: 100, description: "本页读者应该记住的结论或可执行下一步" },
  blocks: { type: "array", items: { type: "object", properties: {
    heading: { type: "string", maxLength: 32 }, body: { type: "string", maxLength: 100 },
  }, required: ["heading", "body"], additionalProperties: false }, description: "内容模块。模块数量和页面组织由 Agent 根据主题自行决定。" },
  stats: { type: "array", minItems: 1, maxItems: 4, items: { type: "object", properties: {
    label: { type: "string", minLength: 1, maxLength: 24 }, value: { type: "string", minLength: 1, maxLength: 16 }, note: { type: "string", maxLength: 40 },
  }, required: ["label", "value"], additionalProperties: false }, description: "stats、briefing、scorecard 或 rail 版式的指标卡：label 指标名，value 数值（带单位），note 变化或口径" },
  chart: { type: "object", properties: {
    emphasis: { type: "array", maxItems: 8, items: { type: "string", minLength: 1, maxLength: 24 }, description: "仅用于 directed。按本页结论列出要强调的原始 label，例如峰值选该时刻，降幅选变化前后的两个时刻，低谷选最小值。可传空数组让各项同等醒目。不要修改原值、单位或排序。" },
    display: { type: "string", enum: [...CHART_DISPLAYS], description: "用 layout=directed 时，先想清读者要看出什么，主动选 display。连续变化与拐点用 line，独立时段的数量用 columns，类别排名或长标签用 bars，同尺度各对象的位置差距用 dot，互斥且完整的整体构成用 partition。仅在意图不明确时用 auto。不要连线无序类别或跨越缺测值。更适合用注释、地图、区间或多组对比时可直接用 canvas 自主构图。" },
    unit: { type: "string", maxLength: 12 }, caption: { type: "string", maxLength: 100, description: "数据口径、时间和出处；示例数据须明确标注，不能伪装成真实结果" },
    points: { type: "array", items: { type: "object", properties: {
      label: { type: "string", maxLength: 24 }, value: { type: "number", minimum: 0, maximum: 1000000000000 },
    }, required: ["label", "value"], additionalProperties: false } },
  }, required: ["unit", "caption", "points"], additionalProperties: false, description: "标准图形用 directed 配 chart.display 和可选的 chart.emphasis。若大数字配局部注释、数量图或其他自定义构图更清楚，可用 canvas 的 elements 自由设计，同时在 chart 中保留 unit、caption 和 points，不传 display、emphasis。保留原始数值、单位和口径，只使用用户提供或已核实的数据。" },
  table: { type: "object", properties: {
    headers: { type: "array", minItems: 2, maxItems: 6, items: { type: "string", minLength: 1, maxLength: 32 } },
    rows: { type: "array", minItems: 1, maxItems: 8, items: { type: "array", minItems: 2, maxItems: 6, items: { type: "string", maxLength: 80 } } },
  }, required: ["headers", "rows"], additionalProperties: false, description: "table或rail版式使用：展示多维方案对比、空间/材料参数表、职责分工或阶段交付清单，每行元素数与headers列数一致" },
  bullets: { type: "array", items: { type: "string", maxLength: 120 }, description: "页面要点。数量和组织方式由 Agent 根据主题自行决定，较长解释可放入 notes。" },
  notes: { type: "string", maxLength: 2000, description: "演讲备注，可放长解释；不把长段落挤入页面" },
  sources: { type: "array", items: { type: "object", properties: {
    title: { type: "string", maxLength: 120 }, url: { type: "string", maxLength: 2000 },
  }, required: ["title", "url"], additionalProperties: false }, description: "仅传实际阅读或用户提供的来源；禁止虚构链接" },
}, required: ["title"], additionalProperties: false };

export const PRESENTATION_TOOLS: AgentToolDefinition[] = [
  { name: "create_presentation", description: "制作可编辑的专业PPT。先明确受众看完要做什么，按用户设定的品牌、页数和场景组织叙事。逐页连读标题应能串起结论或课堂问题，每页只突出一个有证据支持的重点。优先使用用户资料，允许联网时再查证缺失的公开事实。不得虚构品牌事实、性能数字、客户或来源。标明假设与待确认事项，细节放备注。提交持久化异步任务后只报告任务已保存，只有查询确认 status=completed 且 files.pptx 与 files.source 齐全时才可展示完成或下载链接。从题材中提炼一个视觉母题，落在版心、图形或色彩上。封面点题，内页沿用同一系统，结尾回应开场。配图先复用相关素材。允许联网时可用search_presentation_images搜索、import_presentation_image导入，真实产品和Logo须核对官方来源、使用许可与实际图片。付费生图须本轮单独确认积分预算。保存后用assetId引用，用户上传图片用attachmentId。没有真实产品资料时不得把生成包装伪装为真实产品，可明确作为概念插图。图标、关系图和抽象插图可直接编写安全的自包含SVG；文字单独用text元素，基础图形用shape以保持可编辑。每页明确选 layout，canvas页面全部可见内容由elements定义。提交前检查阅读顺序、对齐、换行和遮挡。完成后用 get_presentation 核对当前版本、文件、JSON 场景及实际收到的审图结果，修订后复查。制作过程中使用report_presentation_progress简短说明当前在做什么、已完成什么；未检查完不可声称已完成。最后先回复交付说明，再由界面展示唯一交付卡，不重复输出下载链接或图片。文字和基础图形为原生可编辑对象，照片为可替换图片，SVG保留矢量，前端直接通过 JSON 画布渲染展示。最多20页，不接受可执行代码。",
    parameters: { type: "object", properties: {
      title: { type: "string", maxLength: 100 }, language: { type: "string", enum: ["zh-CN", "en-US"] },
      theme: { type: "string", enum: THEME_IDS, description: themeListDescription() + "。没有完全匹配时选最接近的基座，再用 accent 或 palette 调整；同一文稿只用一套主题" },
      accent: { type: "string", pattern: "^#[a-fA-F0-9]{6}$", description: "可选强调色，覆盖主题默认强调色；贴合品牌色或更换点缀色时传入" },
      palette: presentationPaletteSchema,
      slides: { type: "array", minItems: 1, maxItems: 20, items: slide },
    }, required: ["title", "slides"], additionalProperties: false } },
  { name: "report_presentation_progress", description: "向用户报告PPT制作进展：当前步骤、已经完成的内容或正在处理的问题。用简短自然语言，不泄露内部工具名，不伪造已完成状态。规划、素材准备、页面制作、预览检查等阶段可调用。", parameters: { type: "object", properties: { message: { type:"string",minLength:1,maxLength:300 } }, required:["message"],additionalProperties:false } },
  { name: "get_presentation", description: "查询当前用户的 PPT 任务、页面 JSON 结构、文件和版本。waitMs可等待本次异步渲染（任务处于queued/rendering/uploading时建议传waitMs=20000避免高频轮询），未完成时继续查询；完成后核对 deck JSON 场景、visualReview 对比度与字号检查、designReview 排版建议。仅有 JSON 时只能说明结构检查，不能声称已看图。按当前版本实际收到的预览或视觉审稿结果说明覆盖页，未审范围如实说明。核实缺陷后用 revise_presentation_slide 修订并查询新版本。修改前先读取页面，不猜测任务ID或版本号。", parameters: {
    type: "object", properties: { id: { type: "string", description:"仅用已成功创建的任务返回的 ID。创建参数校验失败时修正原稿后重新创建，不得用标题查询。" }, version: { type: "integer", minimum: 1 }, waitMs: { type: "integer", minimum: 0, maximum: 20000, description: "等待异步渲染完成的毫秒数；轮询未完成任务时建议传 15000 至 20000" } }, required: ["id"], additionalProperties: false,
  } },
  { name: "revise_presentation_slide", description: "用户要求修改或核实当前版本缺陷时调用。先读取当前版本，优先修正遮挡、裁切、误导图形等影响理解的问题。用完整页面替换指定页，保留事实、来源、备注和其余页。审稿页码从1开始，slideIndex从0开始。用 get_presentation 复查新版本。", parameters: {
    type: "object", properties: { id: { type: "string" }, expectedVersion: { type: "integer", minimum: 1 },
      slideIndex: { type: "integer", minimum: 0, maximum: 19 }, slide }, required: ["id", "expectedVersion", "slideIndex", "slide"], additionalProperties: false,
  } },
  { name: "retry_presentation", description: "查询确认PPT失败或取消后，若是暂时的网络、素材读取或渲染服务故障，重试原设计；如果需要改内容或构图，使用revise_presentation_slide。使用查询得到的实际ID和当前版本。", parameters: {
    type: "object", properties: { id: { type: "string" }, expectedVersion: { type: "integer", minimum: 1 } }, required: ["id", "expectedVersion"], additionalProperties: false,
  } },
];

export function presentationTopicBrief(topic: string) {
  return artDirection(topic,true) + directorBrief(topic);
}

export function createPresentationTools(service: PresentationPort, emit: (event: string, data: Record<string, unknown>) => Promise<void>, images?: AgentImageService, materials?: { research: AgentWebResearchSession; importer: PresentationMaterialService }, topic = "", art: ArtSession = {}, separateBrief = false): Map<string, AgentTool> {
  const direction = separateBrief ? "非课件新稿参考：" + generalDirection : artDirection(topic) + directorBrief(topic);
  const definitions = PRESENTATION_TOOLS.map(tool => tool.name === "create_presentation"
    ? { ...tool, description: tool.description + direction + layoutDirection + PRESET_LAYOUT_GUIDANCE } : tool);
  if (materials) definitions.push(
    { name: "search_presentation_images", description: "为PPT搜索真实产品图、公司Logo和公开主题图片。明确品牌、型号、用途，优先指定官方域名；返回候选不代表已核实身份或授权，核对来源后用import_presentation_image导入。真实产品或Logo优先真实素材，不要用生成图冒充。", parameters: { type: "object", properties: { query: {type:"string",maxLength:500}, domains:{type:"array",maxItems:5,items:{type:"string"}} }, required:["query"],additionalProperties:false } },
    { name: "import_presentation_image", description: "导入本轮图片搜索的实际candidateId。安全下载、解码并保存后返回assetId、预览图和来源；确认图片匹配主题/型号后使用，来源写入页面sources。失败可换来源，不能猜测候选标识。", parameters: { type:"object",properties:{candidateId:{type:"string",maxLength:100}},required:["candidateId"],additionalProperties:false } }
  );
  if (images && art.budget) definitions.push({ name: "prepare_presentation_image", description: "为演示文稿生成或编辑图片并另存为新素材。传 sourceAssetId 或 editLatestUpload 时修图，保留主体并在 prompt 指明修改范围；不传则生图。两种操作各计一张。仅在已确认的付费张数内，已有素材与可授权网图无法满足时调用。等待保存完成，返回真实assetId后继续制作PPT；此工具不会结束制作流程。不要把概念图宣称为真实产品照片。同场景直接复用裁切。prompt 描述本镜头的主体、位置、动作、光影、透视、焦段、材质及负空间。framing 决定真实画幅。核对上一张图后选择是否参考，禁止重复构图。",
    parameters: { type: "object", additionalProperties: false, required: ["prompt"], properties: {
      framing: { type:"string", enum:["spread","portrait","detail","panorama"], description:"spread 横版左侧留白，portrait 竖版图文，detail 特写，panorama 通幅" },
      sourceAssetId: {type:"integer",minimum:1,description:"修图原图的已保存素材ID，来自本次任务的素材查询或图片回执。不能用附件ID。"},
      editLatestUpload: {type:"boolean",description:"编辑会话中最近上传的图片，不能与 sourceAssetId 同时使用。"},
      matchReference: {type:"boolean", description:"同一项目的后续镜头可用首张图作视觉参考"},
      prompt: { type: "string", minLength: 1, maxLength: 2000 }, title: { type: "string", maxLength: 120 },
    } } });
  return new Map(definitions.map(definition => [definition.name, {
    definition: () => ({ ...definition, readOnly: definition.name === "get_presentation" }),
    async execute(context, input) {
      context.signal.throwIfAborted();
      const identity = { tool: definition.name, invocationId: context.invocationId };
      await emit("tool_start", { ...identity, startedAt: new Date().toISOString() });
      try {
        if (definition.name === "report_presentation_progress") {
          if (typeof input.message !== "string" || !input.message.trim() || input.message.length > 300) throw new PresentationError(400,"PPT 进度文案无效");
          await emit("presentation_progress", { ...identity, message: input.message.trim() });
          return { ok:true, data:{ message:input.message.trim() }, answer:"制作进展已展示，继续完成剩余工作。" };
        }
        if (definition.name === "search_presentation_images") {
          return { ok: true, data: await materials!.research.searchImages(input, context.signal), answer: "已找到图片候选，请核对来源与产品身份后导入。" };
        }
        if (definition.name === "import_presentation_image") {
          const candidate = materials!.research.imageCandidate(input.candidateId);
          return { ok: true, data: await materials!.importer.import(context.userId, candidate, context.signal), answer: "真实来源图片已保存，请查看图片并核对后用于PPT，保留来源。" };
        }
        if (definition.name === "prepare_presentation_image") {
          // Reserve before awaiting the provider so parallel calls share the same cap.
          if ((art.attempts ?? 0) >= (art.budget ?? 0)) {
            return { ok:true, data:{ generated:false, remaining:0 }, answer:"已达本轮生图预算，请复用已有素材或使用图形排版，不再重试。" };
          }
          const { sourceAssetId, editLatestUpload, prompt } = input;
          if ((editLatestUpload !== undefined && typeof editLatestUpload !== "boolean") || (editLatestUpload && sourceAssetId !== undefined))
            throw new PresentationError(400, "图片编辑参数无效");
          const source = editLatestUpload ? art.uploadedAsset : sourceAssetId;
          if ((editLatestUpload || sourceAssetId !== undefined) && (typeof source !== "number" || !Number.isSafeInteger(source) || source < 1))
            throw new PresentationError(400, "找不到要修改的图片");
          if (typeof prompt !== "string" || !prompt.trim() || prompt.length > 2000) throw new PresentationError(400,
            source === undefined ? "图片生成工具缺少有效参数 prompt" : "图片编辑工具缺少有效参数 prompt");
          art.attempts = (art.attempts ?? 0) + 1;
          const ensureActive = async () => { context.signal.throwIfAborted(); };
          const data = typeof source === "number"
            ? await images!.edit(context.userId, context.conversationId, context.runVersion,
              { imageAssetId:source, prompt }, undefined, ensureActive)
            : await images!.generate(context.userId, context.conversationId, context.runVersion,
              shotInput(input,art), undefined, ensureActive);
          if ("assetId" in data && typeof data.assetId === "number") art.firstAsset ??= data.assetId;
          return { ok: true, data, answer: "图片已完整保存，请使用返回的assetId继续构图并创建PPT。" };
        }
        const prepared = definition.name === "create_presentation" ? preparePresentationDeck(art.palette && !input.palette && !input.accent && !input.theme ? {...input, palette:art.palette} : input, topic) : null;
        let data = definition.name === "create_presentation"
          ? await service.create(context.userId, context.conversationId, context.idempotencyKey, prepared!.deck)
          : await service.action(context.userId, String(input.id ?? ""), definition.name === "get_presentation" ? "get" : definition.name === "retry_presentation" ? "retry" : "revise",
            { ...input, requestId: context.idempotencyKey.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 100) });
        if (definition.name === "get_presentation") {
          const duration = typeof input.waitMs === "number" && Number.isFinite(input.waitMs) ? Math.min(20000, Math.max(0, input.waitMs)) : 0;
          const deadline = Date.now() + duration;
          while (["queued", "rendering", "uploading"].includes(data.status) && Date.now() < deadline) {
            await new Promise(resolve => setTimeout(resolve, Math.min(1000, deadline - Date.now())));
            context.signal.throwIfAborted();
            data = await service.action(context.userId, String(input.id ?? ""), "get", { version: input.version });
          }
        }
        const answer = data.status === "completed"
          ? "PPT 已生成，可以在卡片中预览或下载。"
          : data.status === "failed"
            ? `PPT 任务失败，原因：${data.error ?? "未知渲染错误"}。请判断原因：内容或构图问题使用 revise_presentation_slide 修改，暂时性服务问题使用 retry_presentation；完成后用 get_presentation 核对新版本及可用审稿结果。`
            : "PPT 任务已保存，可在卡片中查看进度、预览和下载。";
        const review = data.status === "completed" && data.deck ? [...designReview(data.deck, topic),...paletteReview(data.deck)] : [];
        if (data.status === "completed" && data.visualReview?.remaining.length) {
          review.unshift(data.version >= 3
            ? "第" + data.visualReview.remaining.join("、") + "页仍有字号或对比度风险。已达自动微调轮次上限，交付时说明未解决的问题与可行的调整。"
            : "第" + data.visualReview.remaining.join("、") + "页存在字号或对比度风险。核对文字位置、尺寸和背景，有预览时对照实图。确认遮挡或不可读后，优先将文字移至净空或添加局部衬底，调用 revise_presentation_slide 后复查新版本。");
        }
        return { ok: true, data: review.length ? { ...data, designReview: review } : data, answer: answer
          + (prepared?.adjustedSlides ? " 已自动适配页面布局，缩略的完整内容保留在演讲备注中。" : "") };
      } catch (error) {
        const message = (error instanceof PresentationError || error instanceof AgentImageError || error instanceof AgentWebResearchError) ? error.message : "PPT 服务暂不可用";
        await emit("tool_error", { ...identity, error: message });
        throw new AgentToolExecutionError("PRESENTATION_FAILED", message, true);
      }
    },
  } satisfies AgentTool]));
}
