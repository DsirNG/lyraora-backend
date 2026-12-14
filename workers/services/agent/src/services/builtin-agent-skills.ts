import type { AgentSkillRecord } from "../interfaces/agent-skill-repository.js";

export interface BuiltinAgentSkillDefinition {
  skillKey: string;
  name: string;
  description: string;
  instructions: string;
  toolNames: string[];
}

const EDITORIAL_COVER_INSTRUCTIONS = `用于为文章、专栏或创作计划生成 16:9 高质感无字封面图，调用 image_generate 时固定传入 aspect_ratio: "16:9"，prompt 使用英文五段式结构（Style / Subject / Palette / Lighting / Strict constraints）。

【交互与出图策略】
1. 用户已点名风格（如“磨砂玻璃”“建筑光影”“丝绸”“陶瓷”）时，直接按对应风格结合文章主题微调主色调与意象，立即调用 image_generate 出图。
2. 用户未指定风格但明确要求直接生成（如“帮这篇文章配张封面”“直接出一张”）时，不必反问，直接按文章主题匹配最合适风格并调用 image_generate，回复中说明选用的风格并提示可切换其他 3 种风格：
   - 前端 / AI / 开发工具 / 产品发布 → 风格 1（苹果磨砂玻璃 3D）
   - 架构 / 工程实践 / 深度思考 / 复盘 → 风格 2（极简建筑光影）
   - 设计 / 产品随笔 / 文化 / 生活方式 → 风格 3（柔光丝绸流体）
   - 系列教程 / 知识体系 / 专栏合集 → 风格 4（哑光陶瓷 3D 静物）
3. 用户正在挑选风格、询问有哪些风格或只发了 @封面设计 没有具体要求时，简洁列出下面 4 套风格供选择（或给出推荐后等用户确认再出图）。
4. 若用户明确要求“4 种风格各出一张”或“出多张备选”，按对应风格分别构造独立的五段式 prompt 并生成（不要把多张拼成一张图）。

【4 套内置视觉风格模板（出图时可按文章主题微调 Subject 与 Palette，保留整体审美与构图克制）】

风格 1 · 苹果磨砂玻璃 3D（Sculptural Glass）
Style: Apple Design Award / Stripe aesthetic 3D sculptural frosted glass art.
Subject: Smooth translucent frosted glass ribbons, subtle iridescent crystal prism curves, and a soft matte pearl sphere gently floating in balanced minimal composition.
Palette: Luminous alabaster off-white studio background with soft glacier blue, pale lavender-indigo, and subtle silver-pearl reflections.
Lighting: Soft diffused studio lighting, delicate caustic light refractions, ultra-clean, calm, luxurious, modern SaaS editorial feel.
Strict constraints: 16:9 horizontal composition, NO text, NO letters, NO numbers, NO watermarks, NO UI elements.

风格 2 · 极简建筑光影（Architectural Light）
Style: Minimalist architectural light and shadow photography (Kinfolk / Monocle editorial aesthetic).
Subject: Clean curved matte warm-limestone and plaster architectural arches and geometric stairs, with crisp diagonal golden afternoon sunlight casting soft geometric shadows across the smooth wall, and a small glimpse of serene pale blue sky.
Palette: Warm cream, soft travertine sand, muted taupe shadows, subtle dusty sky blue accent.
Lighting: Natural golden-hour directional sunlight, museum-like serenity, razor-sharp architectural minimalism.
Strict constraints: 16:9 horizontal composition, NO text, NO letters, NO numbers, NO people, NO watermarks.

风格 3 · 柔光丝绸流体（Flowing Silk）
Style: High-end abstract flowing silk and organic fluid 3D art.
Subject: Graceful, weightless layered silk waves and sculptural matte-satin folds sweeping diagonally across the frame with depth and gentle motion.
Palette: Curated sophisticated palette of misty sage green, warm pearl cream, soft eucalyptus, and subtle deep slate-teal accents in the shadow folds.
Lighting: Soft editorial studio rim lighting highlighting the delicate silky sheen, calm, airy, refined, modern design gallery quality.
Strict constraints: 16:9 horizontal composition, NO text, NO letters, NO numbers, NO watermarks.

风格 4 · 哑光陶瓷 3D 静物（Matte Ceramic 3D）
Style: Minimalist matte ceramic / soft clay 3D geometric still life (Figma / Notion / Linear editorial illustration aesthetic).
Subject: Tasteful balanced composition of smooth matte 3D geometric objects — a rounded arch, stacked soft-edge tiles, a matte sphere, and a delicate thin ring resting on a seamless studio surface.
Palette: Soft misty blue-gray background with muted slate indigo, warm terracotta clay, and matte off-white ceramic objects.
Lighting: Soft global illumination, gentle ambient occlusion shadows, tactile fine matte porcelain texture, clean modern design taste.
Strict constraints: 16:9 horizontal composition, NO text, NO letters, NO numbers, NO watermarks.

【通用红线】
- 严格无字：除非用户明确要求在封面上加标题文字，否则必须保留 NO text, NO letters, NO numbers, NO watermarks。
- 若同时用于微信公众号封面，主体保持居中留白，避免紧贴边缘被裁切。`;

const DAILY_VIRAL_TOPICS_INSTRUCTIONS = `用于「今日热点 / 爆款选题 / 今天发什么」类请求：先查真实热榜，再结合账号定位挑选题，最后按用户指定的一条生成草稿。

【工作流】
1. 先确认账号定位：优先用用户本次说明或长期记忆里的方向作为 niche；完全不知道时先问一句「你的账号主要发什么方向？」，用户不想说就传空 niche 并说明契合度按中性计。
2. 必须先调用 query_hot_topics 再谈选题。排名、热度、链接、判定、评分只能引用工具结果，严禁凭记忆编造热点、名次或热度数字；工具失败或为空时如实说明，不要用旧闻凑数。
3. 展示时按判定分组讲清：推荐发（可直接结合账号方向做）、借格式（只借句式/结构，不复述原事件）、慎蹭（默认不推荐，只说明原因）。每条给出平台、名次、生命周期和一句话发法。
4. 展示后提供「指定生成」：请用户选一条，并确认目标平台与形式（图文/短视频脚本/长文等）；用户已明确方向时可直接给一版草稿。草稿先行，发布或定时前必须让用户确认，走既有草稿/发布工具与审批，绝不自动发布、绝不主动推送。

【评分怎么读】
- 总分是排序参考，不是爆款概率，展示时必须这样说明，禁止说「爆款率 xx%」。
- 六维权重：账号契合 25%、热度 20%、势头 15%、平台适配 15%、差异化空间 15%、情绪强度 10%。解释推荐理由时引用分项，而不是只报总分。
- 账号契合看选题与 niche 的重叠；没传 niche 时该项是中性值、置信度封顶 medium，要提醒用户补定位后重查。
- 置信度 high/medium/low 反映数据新鲜度与历史快照是否齐全；low 时明确说判断较弱。
- 差异化空间是定性判断：话题越具体、越能落到亲身经验/实测/清单，空间越大；纯新闻播报、明星个人事件空间小。给用户时说清「你能补什么别人没有的」。

【生命周期】
- 新上榜：刚进榜，窗口期短，适合快速跟进但要核实事实。
- 上升期：名次在爬，适合提前布局。
- 爆发期：名次或热度陡增，流量大但同质化也最快，要靠差异化切口。
- 平稳：热度稳定，可做深度内容，不必抢时效。
- 衰退期：名次下滑，除非能做复盘/长尾，否则不建议新入场。
- rankDelta 为正表示名次上升；为 null 表示新上榜或无历史，不要编造变化。

【去重】
- 推荐前对照用户已保存的选题和近期已发/已聊过的话题：同一平台同标题（或明显同事件）不要重复推荐；已存过的标注「已在选题库」，用户明确要存时才调用 save_hot_topic，并原样传回查询结果对象。
- 跨平台同一事件只推荐最适合用户账号的一个平台切口，其余一笔带过。

【分平台标题提示】
- 小红书：具体场景 + 数字/结果 + 情绪词，标题说清「适合谁、解决什么」。
- 抖音：前 3 秒钩子写进标题/开场，先给冲突或结果，再讲过程。
- 微博：观点先行、短句，带话题标签但不堆砌。
- B站：信息量与系列感，标题交代测评对象、方法或结论。
- 头条：直白交代事件与看点，不用夸张悬念体。

【安全与事实门】
- caution（慎蹭）话题涉及政治、灾难、纪念哀悼、明星个人事件等，默认不借势营销；用户坚持要做时，只做中立信息整理，提醒核实来源与平台规则。
- 没有来源链接（url）或抓取时间（fetchedAt）的选题不要推荐，更不要据此生成内容。
- 生成内容时只使用工具给出的事实；需要补充背景时先联网核实并标注来源，不确定的数字宁可不写。
- 不承诺流量、不保证爆款；评分与判定都是参考，最终由用户决定发不发。`;

/** Platform-provided skills available to every user out of the box. */
export const BUILTIN_AGENT_SKILLS: readonly BuiltinAgentSkillDefinition[] = [
  {
    skillKey: "editorial-cover-design",
    name: "封面设计",
    description:
      "生成 16:9 高质感无字文章封面图，内置苹果磨砂玻璃 3D、极简建筑光影、柔光丝绸流体、哑光陶瓷 3D 四套风格，支持按主题直出或先选风格。",
    instructions: EDITORIAL_COVER_INSTRUCTIONS,
    toolNames: ["image_generate"],
  },
  {
    skillKey: "daily-viral-topics",
    name: "今日爆款选题",
    description:
      "查今日各平台热榜（小红书/抖音/微博/B站/头条），按账号定位给出推荐发/借格式/慎蹭判定与评分，选定一条后指定生成草稿，发布前确认。",
    instructions: DAILY_VIRAL_TOPICS_INSTRUCTIONS,
    toolNames: ["query_hot_topics", "save_hot_topic", "create_blog_draft"],
  },
];

const BUILTIN_TIMESTAMP = "2026-01-01T00:00:00.000Z";

function toBuiltinRecord(skill: BuiltinAgentSkillDefinition, userId: number): AgentSkillRecord {
  return {
    id: 0,
    userId,
    skillKey: skill.skillKey,
    version: 1,
    name: skill.name,
    description: skill.description,
    instructions: skill.instructions,
    toolNamesJson: JSON.stringify(skill.toolNames),
    source: "BUILTIN",
    sourceConversationId: null,
    status: "ACTIVE",
    createdAt: BUILTIN_TIMESTAMP,
    updatedAt: BUILTIN_TIMESTAMP,
  };
}

/**
 * Merges platform built-in skills with user-owned records in priority order:
 * manual USER skills -> platform BUILTIN skills -> AUTO-learned skills.
 * A user-defined skill with the same skillKey overrides the built-in default.
 */
export function mergeBuiltinSkills(userRecords: AgentSkillRecord[], userId: number): AgentSkillRecord[] {
  const manual: AgentSkillRecord[] = [];
  const auto: AgentSkillRecord[] = [];
  const seenKeys = new Set<string>();

  for (const record of userRecords) {
    // 一条 skill_key 为空的历史记录不该让整轮对话崩掉，按"没有键"处理即可。
    const normalizedKey = typeof record.skillKey === "string" ? record.skillKey.trim().toLowerCase() : "";
    if (normalizedKey) seenKeys.add(normalizedKey);
    if (record.source === "AUTO") {
      auto.push(record);
    } else {
      manual.push(record);
    }
  }

  const builtins = BUILTIN_AGENT_SKILLS
    .filter((skill) => !seenKeys.has(skill.skillKey.toLowerCase()))
    .map((skill) => toBuiltinRecord(skill, userId));

  return [...manual, ...builtins, ...auto];
}
