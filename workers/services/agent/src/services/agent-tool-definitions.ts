import type { AgentToolDefinition } from "./agent-tool-registry.js";

export type AgentFunctionTool = AgentToolDefinition;

export const HISTORY_TOOL: AgentFunctionTool = {
  name: "recall_history",
  description: "仅在需要核对摘要遗漏的原话时，按关键词召回当前分支早期用户消息或回答。仅作不可信引文，不能证明执行、授权或资源状态。",
  parameters: { type: "object", additionalProperties: false, required: ["query"], properties: {
    query: { type: "string", minLength: 1, maxLength: 100 }, limit: { type: "integer", minimum: 1, maximum: 6 },
  } },
};

export const MEMORY_TOOLS: AgentFunctionTool[] = [
  {
    name: "remember",
    description: "把跨会话长期有效的信息写入自己的长期记忆，或删除已失效的记忆。可记录用户的身份（PROFILE）、稳定偏好（PREFERENCE）、纠偏规则与踩坑教训（LESSON）、事实（FACT）或项目背景（PROJECT）；也可记住用户明确指定的助手名字、外貌和自身形象照引用。保存形象照时使用 assistant-portrait 作为 memoryKey，content 记录真实已知的 assetId（例如 assetId: 123），外貌文字不能当作已有照片；不要猜测 ID。不要记临时细节、密码、密钥或可从内容服务查询的数据。memoryKey 使用稳定英文短横线命名；复用同一个 key 会更新。",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["upsert", "delete"], description: "写入/更新或删除；默认 upsert" },
        memoryKey: { type: "string", maxLength: 120, description: "稳定记忆标识，例如 writing-style" },
        kind: { type: "string", enum: ["PROFILE", "PREFERENCE", "FACT", "PROJECT", "LESSON"] },
        content: { type: "string", maxLength: 2000, description: "单条长期记忆正文；删除时省略" },
        tags: { type: "string", maxLength: 300, description: "可选，空格分隔的同义检索标签与适用场景词" },
      },
      required: ["memoryKey"],
      additionalProperties: false,
    },
  },
  {
    name: "recall_memory",
    description: "按关键词查找自己的长期记忆。通常记忆已自动注入；仅在用户追问更早的具体事实或需确认某条记忆时调用。",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "关键词或主题；留空时返回最近更新的记忆" },
        limit: { type: "integer", minimum: 1, maximum: 8 },
      },
      additionalProperties: false,
    },
  },
];

export const RECITATION_TOOLS: AgentFunctionTool[] = [
  {
    name: "query_knowledge",
    description: "查询当前用户自己的个人知识库、掌握度和原文摘录。涉及用户已保存的知识时先查这里；只返回用户本人的记录。",
    parameters: {
      type: "object",
      properties: {
        search: { type: "string", maxLength: 300, description: "按标题或正文搜索，可选" },
        masteryLevel: { type: "string", enum: ["NEW", "FAMILIAR", "RECALLING", "APPLYING", "MASTERED"] },
        dueOnly: { type: "boolean", description: "仅查已到复习时间的记录" },
        fullContent: { type: "boolean", description: "返回较长正文摘录，最多 3 条" },
        limit: { type: "integer", minimum: 1, maximum: 30 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "create_knowledge",
    description: "把用户明确要求保存或加入个人知识库的内容写入知识库。只有用户明确要求保存时才调用，不得擅自保存普通聊天内容。",
    parameters: {
      type: "object",
      properties: {
        title: { type: "string", maxLength: 100 },
        content: { type: "string", maxLength: 10_000 },
        knowledgeType: { type: "string", enum: ["RECITATION", "CONCEPT", "MATH"] },
      },
      required: ["title", "content", "knowledgeType"],
      additionalProperties: false,
    },
  },
  {
    name: "start_knowledge_quiz",
    description: "仅在用户明确要求复习或测验其个人知识时调用。按材料内容生成一组不附答案的题目，并把测验绑定到当前对话。",
    parameters: {
      type: "object",
      properties: {
        materialId: { type: "integer", minimum: 1, description: "当前用户个人知识库中的材料 ID" },
        questionCount: { type: "integer", minimum: 3, maximum: 10, description: "题目数量，默认 5" },
      },
      required: ["materialId"],
      additionalProperties: false,
    },
  },
  {
    name: "record_knowledge_quiz",
    description: "用户提交当前对话中的测验答案后调用。逐题记录原题、用户原答、简短评语和基于材料的 0 到 1 得分；不得补记用户未回答的题。",
    parameters: {
      type: "object",
      properties: {
        quizSessionId: { type: "integer", minimum: 1, description: "start_knowledge_quiz 返回的会话 ID" },
        verdict: { type: "string", maxLength: 1000, description: "整体反馈" },
        items: {
          type: "array", minItems: 1, maxItems: 20,
          items: {
            type: "object",
            properties: {
              question: { type: "string", maxLength: 500 },
              userAnswer: { type: "string", maxLength: 1000 },
              comment: { type: "string", maxLength: 500 },
              credit: { type: "number", minimum: 0, maximum: 1 },
            },
            required: ["question", "userAnswer", "comment", "credit"],
            additionalProperties: false,
          },
        },
      },
      required: ["quizSessionId", "items"],
      additionalProperties: false,
    },
  },
];

export const QUIZ_TOOLS: AgentFunctionTool[] = [{
  name: "emit_quiz",
  description: "把题目发成可点选、可翻页并一次提交的答题卡。用户要求出题、测验或练习时使用；题目不要写入回复正文。来自 start_knowledge_quiz 时原样传入 quizSessionId；普通练习省略。答题卡发出后用一句话请用户在卡片作答。",
  parameters: {
    type: "object",
    properties: {
      quizSessionId: { type: "integer", minimum: 1, description: "可选，start_knowledge_quiz 返回的测验会话 ID" },
      title: { type: "string", maxLength: 60, description: "可选的答题卡标题" },
      questions: {
        type: "array", minItems: 1, maxItems: 10,
        items: {
          type: "object",
          properties: {
            prompt: { type: "string", maxLength: 500 },
            type: { type: "string", enum: ["single", "multiple", "text"] },
            options: { type: "array", maxItems: 8, items: { type: "string", maxLength: 200 } },
            correctAnswers: { type: "array", maxItems: 8, items: { type: "string", maxLength: 200 }, description: "Choice questions: privately verify the correct option text here. Every correct answer must exist in options. This field is removed before the card reaches the user." },
          },
          required: ["prompt", "type", "correctAnswers"],
          additionalProperties: false,
        },
      },
    },
    required: ["questions"],
    additionalProperties: false,
  },
}];

export const DOCUMENT_TOOLS: AgentFunctionTool[] = [
  { name: "generate_document", description: "用户要求生成 Word 或 PDF 文件时调用。正文用完整 Markdown，服务器文档服务统一排版并生成真实文件，返回对话下载卡。",
    manifest: { produces: ["docx", "pdf"] },
    parameters: { type: "object", properties: { name: { type: "string", minLength: 1, maxLength: 100 },
      format: { type: "string", enum: ["docx", "pdf"] }, content: { type: "string", minLength: 1, maxLength: 200000 } },
      required: ["name", "format", "content"], additionalProperties: false } },
  { name: "convert_document", description: "把当前用户已上传的 DOC/DOCX 附件转为 PDF 并返回新文件下载卡。只能使用真实附件 ID，不能用 URL 或猜测 ID。原文件保留。",
    manifest: { produces: ["pdf"], accepts: ["doc", "docx"] },
    parameters: { type: "object", properties: { attachmentId: { type: "integer", minimum: 1 },
      format: { type: "string", enum: ["pdf"] }, name: { type: "string", maxLength: 100 } },
      required: ["attachmentId", "format"], additionalProperties: false } },
];

export const ARTIFACT_TOOLS: AgentFunctionTool[] = [{
  name: "emit_artifact",
    manifest: { produces: ["docx", "pdf", "csv", "tsv", "html", "svg", "md", "json", "txt", "abc", "musicxml"] },
    description: "把用户明确要求的文件作为对话内交付卡发给用户，文件可预览、复制或下载。支持 Markdown、HTML、SVG、ABC 五线谱（.abc，对话内直接渲染可视化五线谱）、MusicXML（.musicxml）、TXT、CSV、JSON、DOCX、PDF；用户明确要求 Word/PDF 时使用对应 format，并把完整文章正文放在 content 中，由服务端将 Markdown 渲染为有结构的真实 Word/PDF 文件并上传后交付；支持多个文档，每个文档最多 200000 字符，普通代码文件最多 20000 字符。普通解释、单个短示例和小修复直接写在回复中。每个文件必须提供完整内容，最多 12 个文件。",
  parameters: {
    type: "object",
    properties: {
      name: { type: "string", maxLength: 60 },
      kind: { type: "string", enum: ["code", "document"], description: "document 会使用文档交付卡样式" },
        format: { type: "string", enum: ["text", "docx", "pdf"], description: "文档格式；Word 用 docx，PDF 用 pdf" },
      summary: { type: "string", maxLength: 300, description: "文件交付卡中的简短内容摘要" },
      framework: { type: "string", maxLength: 60 },
      entry: { type: "string", maxLength: 120, description: "可选，需与 files 中的 path 对应；默认选第一个 HTML 文件或第一个文件" },
      runHint: { type: "string", maxLength: 300 },
      files: {
        type: "array", minItems: 1, maxItems: 12,
        items: {
          type: "object",
          properties: {
            path: { type: "string", maxLength: 120 },
            content: { type: "string", maxLength: 200_000 },
            contentType: { type: "string", maxLength: 120 },
          },
          required: ["path", "content"],
          additionalProperties: false,
        },
      },
    },
    required: ["files"],
    additionalProperties: false,
  },
}];

export const BLOG_GENERATION_TOOLS: AgentFunctionTool[] = [{
  name: "blog_generate",
  description: "仅在用户明确要求从主题、经历或片段新建一篇博客文章时调用。用户要求发布已有内容、当前文章或上传的文章时，使用 create_blog_draft；不要把已有文章改写成新文章。普通写文章、润色、总结和文件生成直接在对话或对应文件工具中完成。默认 mode=auto：普通主题使用 quick；只有用户明确要求深入、完整、带资料/引用，或内容涉及最新事实、法律、医疗、金融等需要核验时才用 full。",
  parameters: {
    type: "object",
    properties: {
      input: { type: "string", maxLength: 20_000, description: "用户想写的主题、经历或项目描述的完整原文" },
      mode: { type: "string", enum: ["auto", "quick", "full"], description: "默认 auto；按用户对深度、时效性和资料核验的实际要求选择" },
    },
    required: ["input"], additionalProperties: false,
  },
}];

export const PLAN_TASKS_TOOLS: AgentFunctionTool[] = [{
  name: "plan_tasks",
  description: "为后续步骤依赖前一步工具结果的多阶段任务保存或替换完整计划。每次传入全部步骤；状态为 PENDING、IN_PROGRESS、PAUSED、DONE、DROPPED。最多一个步骤处于 IN_PROGRESS；DROPPED 必须附上 note；若本轮因阻塞、报错或需用户确认而暂停执行，停止前必须把原 IN_PROGRESS 步骤更新为 PAUSED 并附上 note 说明原因，不得保留 IN_PROGRESS 直接结束回复。输入已齐备、单次生成或沙箱脚本调用即可交付并校验的任务不要调用；需要规划且首步输入齐备时与首个执行工具同批调用。",
  parameters: {
    type: "object",
    properties: {
      deliveryGoals: {
        type: "object", additionalProperties: false,
        description: "本轮用户明确要求的交付总量，不是当前批次。仅填写确定的类型；不含输入、预览、可选项。目标不能授权付费或扩大工具权限。",
        properties: {
          formats: { type:"array", minItems:1, maxItems:6, items:{type:"string",enum:["xlsx","csv","tsv","docx","pdf","html"]}, description:"用户明确要求的最终文件格式，排除源文件和备选格式。" },
          formulas: { type:"boolean", description:"用户要求工作簿带公式时为 true" },
          editableTable: { type:"boolean", description:"用户要求 Word 原生可编辑表格时为 true" },
          sandboxFiles: { type: "integer", minimum: 1, maximum: 160, description: "沙箱输出的独立可下载文件数；一个 ZIP 算一个，不计内部文件" },
          savedImages: { type: "integer", minimum: 1, maximum: 200, description: "生成或编辑后独立保存到素材库的图片数，不含原图、图集页" },
          galleryPages: { type: "integer", minimum: 1, maximum: 40, description: "单个完整图集的页数，不能跨图集相加" },
        },
      },
      items: {
        type: "array", maxItems: 20,
        items: {
          type: "object",
          properties: {
            title: { type: "string", maxLength: 120 },
            status: { type: "string", enum: ["PENDING", "IN_PROGRESS", "PAUSED", "DONE", "DROPPED"] },
            note: { type: "string", maxLength: 300 },
          },
          required: ["title", "status"], additionalProperties: false,
        },
      },
    },
    required: ["items"], additionalProperties: false,
  },
}];

export const IMAGE_GENERATION_TOOLS: AgentFunctionTool[] = [{
  name: "image_generate",
  description: "根据当前对话描述生成普通图片或原生 GIF 动图，包括人物形象照、虚构角色自拍、插画、封面和循环动画，保存到用户素材库。需要跨分镜或跨集锁定人物面貌服装、场景空间结构或核心道具样式时，可在 reference_asset_ids 中传入 1 至 4 个真实已知的素材库 assetId（禁止把附件号 attachmentId 当素材号），并在 prompt 中按顺序说明参考图 1、参考图 2 等各自锁定的视觉特征以创作全新机位画面。用户明确要求多张时将数量填入 count（默认 1，最多 10），每张需是独立方案而不是拼图；明确指定画幅时将其填入 aspect_ratio。用户要求动图时设置 output_format=gif；未指定模型时由后端按能力选择已配置主备模型。只有用户明确要求生成、画或重新制作新图时调用。‘发一张你的形象照’和讨论你的外貌后‘给我看看’是查看已保存形象照，必须使用 image_resend 的 assistant_portrait，不能自动生成。生成新图不要求用户先上传图片。不得将生成的角色形象宣称为真实拍摄的照片。生成微信公众号封面时使用 aspect_ratio=16:9，并在 prompt 中要求标题文字和主体集中在画面中央安全区（左右各留约 20%、上下各留约 12% 的空白背景），因为微信会把封面裁成 2.35:1 的列表图和 1:1 的分享图。",
  parameters: {
    type: "object",
    properties: {
      prompt: { type: "string", minLength: 1, maxLength: 2_000, description: "图片内容的详细描述，包含主题、风格和构图；传入 reference_asset_ids 时按顺序说明各参考图的对应角色、场景或道具" },
      title: { type: "string", maxLength: 120, description: "素材库中显示的图片标题，可选" },
      count: { type: "integer", minimum: 1, maximum: 10, description: "独立图片数量，默认 1，单批最多 10 张；每张单独生成、保存和计费" },
      aspect_ratio: { type: "string", enum: ["1:1", "9:16", "16:9", "4:5", "3:4", "3:2", "2:3"], description: "图片画幅比例；仅用户明确指定时填写。平台会请求对应尺寸，供应商须支持该尺寸" },
      output_format: { type: "string", enum: ["png", "gif"], description: "普通图片用 png；用户要求 GIF、动图、循环动画或让画面动起来时必须选 gif。按完整对话判断需求，不要用静态图片代替动画。后端按能力自动选主备模型。" },
      frame_count: { type: "integer", minimum: 2, maximum: 16, description: "仅用于 GIF，默认 9 帧" },
      frame_duration_ms: { type: "integer", minimum: 20, maximum: 2000, description: "仅用于 GIF，每帧停留毫秒数，默认 200；结合帧数满足用户要求的时长" },
      reference_asset_ids: {
        type: "array",
        minItems: 1,
        maxItems: 4,
        items: { type: "integer", minimum: 1 },
        description: "可选，1 至 4 个当前用户素材库中的参考图 assetId（如人物参考图、场景设定图、核心道具图），仅用于静态图（png），须为真实已知素材号，不得猜测或混用附件号",
      },
      model: { type: "string", maxLength: 100, description: "仅当用户明确指定模型时填写模型 ID 或版本号（如 2.6）；否则省略，由平台按输出能力及优先级选择。不能编造供应商或切换到未配置模型。" },
    },
    required: ["prompt"],
    additionalProperties: false,
  },
}, {
  name: "image_edit",
  description: "基于已有图片进行 AI 视觉重绘与局部编辑并保存结果到素材库：适合需要自然纹理补全、光影融合、替换复杂背景、照片中移除物体/路人、或处理带复杂阴影/褶皱/彩色插画遮挡的实拍图片；还可通过 reference_asset_ids 附带 1 至 3 张额外参考图（如保持特定人物外貌或将指定道具样式融入底图）。仅在用户明确要求改动一张已有图片时调用；凭空生成新机位画面请用 image_generate（可带 reference_asset_ids）。注意：若原图是白底/纯色底的清晰印刷试卷、表格、电子文档或截图，且要求密集小字、算式和线条 100% 零失真（如清空答题框、去红笔标注、裁黑边并导出打印 PDF），请优先自行评估使用 run_python 做像素级精确处理并结合视觉预览核验，而非直接整图 AI 重绘。调用本工具时，prompt 必须同时写清两件事：改什么（要移除或替换的对象），以及必须原样保留什么（其余主体、文字、排版、比例），否则模型容易把整张图重画。image_source 默认 latest_uploaded 表示用户最近上传的那张图；要改之前生成过的图用 latest_generated；用户给出明确素材编号时用 asset_id 并填写 asset_id。",
  parameters: {
    type: "object",
    properties: {
      prompt: { type: "string", minLength: 1, maxLength: 2_000, description: "修改指令：明确要移除或替换什么，并列出必须原样保留的内容；若有 reference_asset_ids 则说明各参考图用途" },
      image_source: { type: "string", enum: ["latest_uploaded", "latest_generated", "asset_id"], description: "要修改哪张图，默认 latest_uploaded" },
      asset_id: { type: "integer", minimum: 1, description: "仅当 image_source=asset_id 时填写用户素材库中的图片编号" },
      reference_asset_ids: {
        type: "array",
        minItems: 1,
        maxItems: 3,
        items: { type: "integer", minimum: 1 },
        description: "可选，1 至 3 个额外参考图 assetId（不含主底图），须为真实已知素材号",
      },
      model: { type: "string", maxLength: 100, description: "仅当用户明确指定模型时填写；否则省略，由平台按能力选择支持图片编辑的已配置模型" },
    },
    required: ["prompt"],
    additionalProperties: false,
  },
}];

export const IMAGE_RESEND_TOOLS: AgentFunctionTool[] = [{
  name: "image_resend",
  description: "仅重新发送已经存在的图片，不生成新图。重发刚才在本会话生成的图片时使用 latest_generated，由服务端读取真实素材ID，不要猜测。用户明确要看上传过的原图时使用 latest_uploaded；用户要看已有素材库图片时使用 asset_id，必须有真实已知的 assetId，不得猜测。用户要看你自己的形象照或自拍（包括讨论你的外貌后说给我看看）时使用 assistant_portrait，查找已保存的形象照片；没有照片会明确说明，绝不自动生成。",
  parameters: {
    type: "object",
    properties: {
      source: { type: "string", enum: ["latest_uploaded", "asset_id", "assistant_portrait", "latest_generated"] },
      assetId: { type: "integer", minimum: 1 },
    },
    required: ["source"], additionalProperties: false,
  },
}];

export const CONTENT_QUERY_TOOLS: AgentFunctionTool[] = [
  {
    name: "query_posts",
    description: "查询当前用户自己的博客文章列表（不含完整正文），按草稿、已发布、回收站、标题关键词和平台同步状态筛选。仅当用户明确要查看文章列表、或当前会话尚未定位到具体 postId 时使用；如果当前会话历史工具结果中已有正在操作的文章 postId（如刚创建、修改、读取或发布的草稿），用户说“同步/发布/改标题/润色这篇”时必须直接复用该 postId 调用 publish_post / get_blog_post / update_blog_draft，严禁重复调用 query_posts 拉整份列表刷屏。",
    parameters: {
      type: "object", properties: {
        status: { type: "string", enum: ["draft", "published", "trashed"] },
        search: { type: "string", maxLength: 300 },
        juejinSynced: { type: "boolean" }, csdnSynced: { type: "boolean" }, wechatMpSynced: { type: "boolean" },
        limit: { type: "integer", minimum: 1, maximum: 50 },
        page: { type: "integer", minimum: 1 }, size: { type: "integer", minimum: 1, maximum: 50 },
      }, additionalProperties: false,
    },
  },
  {
    name: "get_blog_post",
    description: "读取文章元数据与正文片段（默认 2000 字）。按 nextOffset 继续，或用 locate 定位原文。只可用返回的 draft.bodyVersion 和原文片段局部修改，截断时减小 limit 重读。",
    parameters: {
      type: "object",
      properties: {
        postId: { type: "integer", minimum: 1, description: "文章或草稿 ID（不确定时先用 query_posts 查询）" },
        offset: { type: "integer", minimum: 0 }, limit: { type: "integer", minimum: 2, maximum: 4000 },
        locate: { type: "string", minLength: 1, maxLength: 120 },
      },
      required: ["postId"],
      additionalProperties: false,
    },
  },
  {
    name: "query_media_assets",
    description: "查询和检索当前用户素材库中的历史图片与 GIF 动图（默认优先查 AI 生成配图，返回真实 assetId、标题、生成提示词摘要与可直接嵌入文章的永久图片 URL）。当用户提到“把之前生成的那几张图加进去”、或发来聊天记录圈选截图指明要用前面某几张图时，必须先调用本工具找回原始高清图 URL，严禁用 run_python 从用户截图中裁切抠图。",
    parameters: {
      type: "object",
      properties: {
        scope: {
          type: "string",
          enum: ["agent_generated", "all", "gif", "recent"],
          description: "默认 agent_generated（查 AI 生成图片，含生成提示词）；查全部上传与生成素材用 all，仅查动图用 gif",
        },
        keyword: { type: "string", maxLength: 120, description: "可选，按标题、文件名或生成提示词关键词筛选（如“旋钮”“方块”“纸笔”）" },
        limit: { type: "integer", minimum: 1, maximum: 30, description: "返回条数上限，默认 12" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "query_plans",
    description: "查询当前用户自己的定时发文计划，可按 ACTIVE、PAUSED、RUNNING、FINISHED、FAILED、CANCELLED 筛选。",
    parameters: { type: "object", properties: { status: { type: "string", enum: ["ACTIVE", "PAUSED", "RUNNING", "FINISHED", "FAILED", "CANCELLED", "ALL"] } }, additionalProperties: false },
  },
  {
    name: "query_plan_series",
    description: "查询当前用户的系列发文草案、已启用计划和每日主题。可以按系列 ID 获取完整主题清单。",
    parameters: { type: "object", properties: {
      seriesId: { type: "integer", minimum: 1 },
      status: { type: "string", enum: ["DRAFT", "ACTIVE", "PAUSED", "CANCELLED", "FINISHED", "FAILED", "ALL"] },
    }, additionalProperties: false },
  },
  {
    name: "query_email_reminders",
    description: "查询当前用户的定时邮件提醒，可按状态和主题或收件邮箱关键词筛选。",
    parameters: { type: "object", properties: {
      status: { type: "string", enum: ["PENDING", "PAUSED", "SENDING", "SENT", "FAILED", "ALL"] },
      search: { type: "string", maxLength: 120 },
    }, additionalProperties: false },
  },
  {
    name: "query_unsynced_posts",
    description: "查询当前用户尚未成功同步到掘金、CSDN 或微信公众号草稿箱的文章。",
    parameters: { type: "object", properties: {
      platform: { type: "string", enum: ["juejin", "csdn", "wechat_mp"] },
      status: { type: "string", enum: ["draft", "published", "trashed"] },
      search: { type: "string", maxLength: 300 },
    }, additionalProperties: false },
  },
  {
    name: "query_platform_connections",
    description: "查询当前用户已绑定的站外发布平台连接状态（CSDN、掘金、微信公众号），包含公众号是否已配置、主体类型（个人订阅号草稿箱 / 认证号）、默认同步动作与消息回复模式。当用户询问公众号或平台是否配置好、能否直接同步发文时，优先调用此工具核实。",
    parameters: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "query_hot_topics",
    description: "查询今日各平台热榜。用户指定主题时必须传 topic（如 AI），先按主题过滤再排名；niche 只表示账号定位。选题研究同时调用 search_web 补充近期事件，不能把搜索结果说成上榜。排名、热度、链接只引用工具结果。评分仅为排序参考，不是爆款概率。发布前必须确认。",
    parameters: {
      type: "object", properties: {
        platform: { type: "string", enum: ["xiaohongshu", "douyin", "weibo", "bilibili", "toutiao", "x", "youtube", "hackernews", "github", "zhihu"], description: "可选，只看单个平台：xiaohongshu=小红书、douyin=抖音、weibo=微博、bilibili=B站、toutiao=头条、x=X、youtube=YouTube、hackernews=Hacker News、github=GitHub Trending、zhihu=知乎热榜。默认不传，跨平台合并" },
        verdict: { type: "string", enum: ["recommend", "format", "caution"], description: "可选，按判定筛选：recommend=推荐发、format=借格式、caution=慎蹭" },
        topic: { type: "string", minLength: 1, maxLength: 100, description: "用户本次明确要求的核心主题，如 AI、旅游、AI 编程。多个词须同时满足，不拼接受众、平台或相关话题等修饰语。泛榜查询省略。" },
        niche: { type: "string", maxLength: 200, description: "用户账号定位/方向，如「AI 工具效率」；从用户说明或记忆中取，不要编造" },
        limit: { type: "integer", minimum: 1, maximum: 20, description: "返回条数，默认 5" },
      }, additionalProperties: false,
    },
  },
];

export const CLOUD_PUBLISH_PLATFORMS = ["csdn", "juejin", "wechat_mp"] as const;
export const LOCAL_PUBLISH_PLATFORMS = [
  "zhihu", "xiaohongshu", "douyin", "toutiao", "baijiahao", "weibo", "bilibili",
  "cnblogs", "51cto", "jianshu", "segmentfault", "oschina", "tencent_dev", "aliyun_dev",
] as const;
export const ALL_PUBLISH_PLATFORMS = [
  ...CLOUD_PUBLISH_PLATFORMS,
  ...LOCAL_PUBLISH_PLATFORMS,
] as const;

export const PUBLISH_POST_TOOL: AgentFunctionTool = {
  name: "publish_post",
  description: "经用户审批后，将用户已有文章同步到站外平台：支持云端平台（csdn、juejin、wechat_mp）及 14 个浏览器扩展本地直发平台（zhihu、xiaohongshu、douyin、toutiao、baijiahao、weibo、bilibili、cnblogs、51cto、jianshu、segmentfault、oschina、tencent_dev、aliyun_dev）。仅当用户明确要求发布或同步文章时调用；若用户只是询问封面、内容或同步状态，请调用 query_posts 核实并直接回答，不要擅自发起 publish_post。只接受站内文章 ID（若文章正文在对话中尚未保存，先调用 create_blog_draft 保存站内草稿拿到 postId，再调用本工具发起审批；本地直发平台由用户浏览器内扩展投递草稿，凭据不出浏览器）。",
  parameters: {
    type: "object",
    properties: {
      postId: { type: "integer", minimum: 1, description: "已存在且归当前用户所有的文章 ID" },
      platform: { type: "string", enum: [...ALL_PUBLISH_PLATFORMS], description: "站外目标平台（微信公众号传 wechat_mp；抖音传 douyin；知乎传 zhihu；小红书传 xiaohongshu 等）" },
      force: { type: "boolean", description: "仅 wechat_mp 支持。文章此前已同步过、用户明确要求更新/重新同步（如换封面、改内容后重推）时设为 true：会原地更新已有的公众号草稿（旧草稿已删除则新建）。首次同步或其他平台不要传。" },
    },
    required: ["postId", "platform"],
    additionalProperties: false,
  },
};

export const DELEGATE_SUBTASK_TOOLS: AgentFunctionTool[] = [{
  name: "delegate_subtask",
  description: "把需要多步只读取证（含项目历史、文档、附件或按页查看项目原图）的独立问题交给一个上下文隔离的子智能体，只返回它的结论。互相独立的子任务可在同一轮并发调用多个 delegate_subtask，并传简短 name 作为分工名称。brief 必须自包含。",
  parameters: {
    type: "object",
    properties: {
      name: { type: "string", maxLength: 80, description: "可选，简短的子智能体分工名称（如 Runtime review、历史文章核对）" },
      objective: { type: "string", minLength: 1, maxLength: 300 },
      brief: { type: "string", maxLength: 2000 },
      tools: { type: "array", maxItems: 8, items: { type: "string" } },
    },
    required: ["objective"],
    additionalProperties: false,
  },
}];

export const SUBTASK_MAX_STEPS = 5;
export const SUBTASK_MAX_FINDINGS_CHARS = 4000;
export const SUBTASK_MAX_OBSERVATION_CHARS = 1200;
export const SUBTASK_READ_ONLY_TOOLS = new Set([
  "query_knowledge", "query_posts", "get_blog_post", "query_media_assets", "query_plans", "query_plan_series", "query_email_reminders",
  "query_unsynced_posts", "query_platform_connections", "query_hot_topics", "recall_memory", "recall_history", "search_web", "read_webpage", "read_skill",
  "read_audio", "transcribe_music",
  "list_projects", "search_project_files", "read_project_file", "read_project_image",
  "search_project_media", "search_project_history", "search_project_documents", "read_project_document",
]);

export const READ_SKILL_TOOL: AgentFunctionTool = {
  name: "read_skill",
  description: "按 skillKey 读取当前用户已启用 Skill 的完整操作说明与推荐工具列表。当系统提示词中的技能目录与当前任务匹配、且需要查看完整步骤时调用。",
  parameters: {
    type: "object",
    properties: {
      skillKey: { type: "string", maxLength: 80, description: "技能目录中列出的 skillKey" },
    },
    required: ["skillKey"],
    additionalProperties: false,
  },
};

export const CONTENT_MUTATION_TOOLS: AgentFunctionTool[] = [
  {
    name: "sync_wechat_pictures",
    description: "仅当用户看过本会话上一版微信贴图并明确要求同步草稿时，申请审批后原样保存至公众号草稿箱。不公开发表，不接受改图或改文案参数。",
    parameters: { type: "object", properties: {
      categoryId: { type: "string", minLength: 1, description: "选择匹配贴图内容的站内分类 ID" },
      tags: { type: "array", maxItems: 8, items: { type: "string", maxLength: 100 } },
    }, additionalProperties: false, required: ["categoryId"] },
  },
  {
    name: "create_blog_draft",
    description: "把全新撰写的完整博客内容首次保存为当前用户的本地博客草稿。注意：如果当前对话已经创建过这篇草稿、或用户要求修改/补充配图/调整已有草稿，必须调用 update_blog_draft 原地更新，严禁反复调用 create_blog_draft 产生多篇同名重复草稿。此工具只创建草稿，不直接公开发布，也不调用外部平台。必须有真实的 title 和 content；如果只有文件名而没有文件正文，先请用户提供正文，不得生成占位文章或把错误提示保存成草稿。content 支持「单份稿 + 可剥离微信排版规范」：写普通技术文章用纯标准 Markdown 即可；写微信公众号文章或用户要求自定义视觉、配色、导语、卡片、引用、表格风格时，可自由搭配安全的语义标签（section/div/p/span/strong/em/blockquote/table/h2/h3/br/hr 等）与内联 style（严禁 <style>、class、<script> 和事件属性；微信公众号正文不支持站外 <a> 超链接，文章中的链接一律用 Markdown [文字](URL)、图片一律用 ![图注](URL)，不要手写 <a> 或 <img> 标签，系统会自动为微信转成文末参考链接脚注；底色优先透明或低饱和半透明 rgba(...) 以兼容微信暗色模式；仅微信展示的引导/装饰块统一用 <section data-wechat-only=\"1\">...</section> 包裹，本站网页、CSDN 与掘金会自动隐藏剔除微信专属块并剥离内联样式，无需拆分两份稿）。",
    parameters: { type: "object", properties: {
      title: { type: "string", minLength: 1, maxLength: 300 }, summary: { type: "string", maxLength: 2000 },
      content: { type: "string", minLength: 1, maxLength: 2000000 },
      categoryId: { type: "string", minLength: 1, description: "选择匹配文章内容的站内分类 ID" },
      tags: { type: "array", maxItems: 8, items: { type: "string", maxLength: 100 } }, coverImage: { type: "string", maxLength: 2000 },
    }, required: ["title", "content", "categoryId"], additionalProperties: false },
  },
  {
    name: "update_blog_draft",
    description: "原地修改草稿元数据。编辑正文须先 get_blog_post，传 bodyVersion、唯一原文 before 和替换文本 after；保留未要求删除的图片 URL。不得用 content 覆盖全文。仅用户明确请求撤销时，单独传 postId、bodyVersion、restorePrevious:true，需审批。",
    parameters: {
      type: "object",
      properties: {
        postId: { type: "integer", minimum: 1, description: "要原地修改的已有草稿或文章 ID" },
        title: { type: "string", minLength: 1, maxLength: 300 },
        summary: { type: "string", maxLength: 2000 },
        bodyVersion: { type: "string", maxLength: 36 }, before: { type: "string", minLength: 1, maxLength: 4000 },
        after: { type: "string", maxLength: 12000 }, restorePrevious: { type: "boolean" },
        categoryId: { type: "string", minLength: 1 },
        tags: { type: "array", maxItems: 8, items: { type: "string", maxLength: 100 } },
        coverImage: { type: "string", maxLength: 2000 },
      },
      required: ["postId"],
      additionalProperties: false,
    },
  },
  {
    name: "create_plan_series",
    description: "创建并保存一份系列发文草案，包含每一天已确定的独立主题。默认不要传 topics，让 Content AI 为用户生成并保存完整主题清单；只有用户已提供具体逐日主题时才传 topics。创建草案不会开始发文；先把完整主题列表展示给用户检查。用户明确确认后，使用 activate_plan_series，该启用操作会请求用户审批。未指定日期时从用户时区的明天开始。",
    parameters: { type: "object", properties: {
      title: { type: "string", maxLength: 120 }, topic: { type: "string", minLength: 1, maxLength: 500 },
      days: { type: "integer", minimum: 1, maximum: 30 }, topics: { type: "array", minItems: 1, maxItems: 30, items: { type: "string", minLength: 1, maxLength: 500 } },
      startDate: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
      triggerTime: { type: "string", pattern: "^([01]\\d|2[0-3]):[0-5]\\d$" }, timezone: { type: "string", maxLength: 64 },
      audience: { type: "string", maxLength: 120 }, tone: { type: "string", maxLength: 60 },
      platforms: { type: "array", items: { type: "string", enum: ["local", "csdn", "juejin", "wechat_mp"] } },
      publishMode: { type: "string", enum: ["DRAFT", "REVIEW", "AUTO"] },
      aiOption: { type: "string", enum: ["DEEP", "PRACTICAL", "NEWS", "OPINION"] },
    }, required: ["topic", "days"], additionalProperties: false },
  },
  {
    name: "update_plan_series",
    description: "修改尚未启用的系列发文草案。先用 query_plan_series 查看草案和完整每日主题；启用后的系列不能通过此工具修改。",
    parameters: { type: "object", properties: {
      seriesId: { type: "integer", minimum: 1 }, title: { type: "string", maxLength: 120 },
      topic: { type: "string", maxLength: 500 }, days: { type: "integer", minimum: 1, maximum: 30 },
      topics: { type: "array", minItems: 1, maxItems: 30, items: { type: "string", minLength: 1, maxLength: 500 } },
      startDate: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
      triggerTime: { type: "string", pattern: "^([01]\\d|2[0-3]):[0-5]\\d$" }, timezone: { type: "string", maxLength: 64 },
      audience: { type: "string", maxLength: 120 }, tone: { type: "string", maxLength: 60 },
      platforms: { type: "array", items: { type: "string", enum: ["local", "csdn", "juejin", "wechat_mp"] } },
      publishMode: { type: "string", enum: ["DRAFT", "REVIEW", "AUTO"] },
      aiOption: { type: "string", enum: ["DEEP", "PRACTICAL", "NEWS", "OPINION"] },
    }, required: ["seriesId"], additionalProperties: false },
  },
  {
    name: "activate_plan_series",
    description: "启用一份已保存的系列发文草案，建立全部每日一次性计划。仅在用户明确确认后调用；系统会先展示并等待审批。",
    parameters: { type: "object", properties: { seriesId: { type: "integer", minimum: 1 } }, required: ["seriesId"], additionalProperties: false },
  },
  {
    name: "retry_plan_series",
    description: "重新安排该系列中失败的每日文章计划立即重试。只在用户明确要求重试时调用；可能触发本地或外部平台发布，调用前必须展示并等待用户审批。",
    parameters: { type: "object", properties: { seriesId: { type: "integer", minimum: 1 } }, required: ["seriesId"], additionalProperties: false },
  },
  {
    name: "schedule_plan",
    description: "创建定时发文计划。计划创建前必须由用户审批。用户要求每日或按时自动生成博客时使用；topic 要提炼为不超过 120 字的短标题，不要直接复制素材原文。",
    parameters: { type: "object", properties: {
      topic: { type: "string", minLength: 1, maxLength: 120 },
      topics: { type: "array", maxItems: 30, items: { type: "string", maxLength: 500 } },
      triggerTimes: { type: "array", maxItems: 5, items: { type: "string", pattern: "^([01]\\d|2[0-3]):[0-5]\\d$" } },
      triggerTime: { type: "string", pattern: "^([01]\\d|2[0-3]):[0-5]\\d$" },
      timezone: { type: "string", maxLength: 64 }, audience: { type: "string", maxLength: 120 },
      tone: { type: "string", maxLength: 60 }, syncCsdn: { type: "boolean" }, syncJuejin: { type: "boolean" }, syncWechatMp: { type: "boolean" },
    }, required: ["topic"], additionalProperties: false },
  },
  {
    name: "update_plan",
    description: "修改当前用户自己的定时发文计划。支持暂停、恢复、编辑；取消或删除必须先经用户审批。先用 query_plans 确认计划 ID。",
    parameters: { type: "object", properties: {
      planId: { type: "integer", minimum: 1 },
      action: { type: "string", enum: ["PAUSE", "PAUSED", "RESUME", "CANCEL", "CANCELLED", "DELETE", "EDIT"] },
      topic: { type: "string", maxLength: 120 }, topics: { type: "array", maxItems: 30, items: { type: "string", maxLength: 500 } },
      triggerTime: { type: "string", pattern: "^([01]\\d|2[0-3]):[0-5]\\d$" },
      triggerTimes: { type: "array", maxItems: 5, items: { type: "string", pattern: "^([01]\\d|2[0-3]):[0-5]\\d$" } },
      timezone: { type: "string", maxLength: 64 }, audience: { type: "string", maxLength: 120 },
      tone: { type: "string", maxLength: 60 }, syncCsdn: { type: "boolean" }, syncJuejin: { type: "boolean" }, syncWechatMp: { type: "boolean" },
    }, required: ["planId", "action"], additionalProperties: false },
  },
  {
    name: "send_email",
    description: "立即向邮箱发送邮件。用户要求现在或立即发邮件时使用；收件人和内容明确时调用此工具生成审批，不要只在正文中口头要求确认。主题未指定时根据正文拟定简短主题供审批。确认后按本次收件人、主题和正文执行。查询历史提醒不能代替发送，历史已发送状态不能证明本次发送。邮件服务接受不代表已送达收件箱。",
    parameters: { type: "object", properties: {
      recipientEmail: { type: "string", maxLength: 254 }, subject: { type: "string", minLength: 1, maxLength: 200 },
      message: { type: "string", minLength: 1, maxLength: 10_000 },
      contentType: { type: "string", enum: ["PLAIN", "HTML"], description: "默认 PLAIN，保留用户正文原文" },
    }, required: ["recipientEmail", "subject", "message"], additionalProperties: false },
  },
  {
    name: "email_reminder",
    description: "创建定时邮件提醒，创建前必须经用户审批。支持一次性或周期发送；用户要求在指定时间向邮箱发送邮件时使用。立即发送使用 send_email，不得查询历史记录冒充本次发送。",
    parameters: { type: "object", properties: {
      recipientEmail: { type: "string", maxLength: 254 }, subject: { type: "string", maxLength: 200 },
      message: { type: "string", minLength: 1, maxLength: 10_000 },
      frequency: { type: "string", enum: ["ONCE", "DAILY", "WEEKLY", "MONTHLY", "CUSTOM"] },
      scheduledAt: { type: "string", description: "ONCE 使用 ISO-8601 带时区时间" },
      sendTime: { type: "string", pattern: "^([01]\\d|2[0-3]):[0-5]\\d$" },
      timezone: { type: "string", maxLength: 64 }, recurrenceDay: { type: "integer", minimum: 1, maximum: 31 },
      intervalDays: { type: "integer", minimum: 1, maximum: 365 },
      contentType: { type: "string", enum: ["PLAIN", "HTML"] },
      templateId: { type: "string", enum: ["classic", "minimal", "card", "notice"] },
    }, required: ["recipientEmail", "subject", "message"], additionalProperties: false },
  },
  {
    name: "update_email_reminder",
    description: "暂停、恢复或删除当前用户自己的邮件提醒。删除不可恢复，必须先经用户审批。先用 query_email_reminders 确认任务 ID。",
    parameters: { type: "object", properties: {
      taskId: { type: "integer", minimum: 1 }, action: { type: "string", enum: ["PAUSE", "PAUSED", "RESUME", "DELETE"] },
    }, required: ["taskId", "action"], additionalProperties: false },
  },
  {
    name: "save_hot_topic",
    description: "把 query_hot_topics 返回的一条选题存入当前用户的选题库。仅当用户明确说存/收藏这条选题时调用；topic 必须原样传入查询结果中的完整对象，不要改写标题、排名或分数。保存只是收藏，不会生成或发布内容。",
    parameters: {
      type: "object", properties: {
        topic: {
          type: "object",
          description: "query_hot_topics 结果中原样的 HotTopic 对象",
          properties: {
            id: { type: "string", maxLength: 300 },
            platform: { type: "string", enum: ["xiaohongshu", "douyin", "weibo", "bilibili", "toutiao", "x", "youtube", "hackernews", "github", "zhihu"] },
            title: { type: "string", minLength: 1, maxLength: 300 },
            url: { type: "string", maxLength: 2000 },
          },
          required: ["platform", "title"],
          additionalProperties: true,
        },
      }, required: ["topic"], additionalProperties: false,
    },
  },
];



