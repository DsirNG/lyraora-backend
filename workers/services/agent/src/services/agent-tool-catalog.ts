import type { AgentToolDefinition } from "./agent-tool-registry.js";

export const SPREADSHEET_FORMAT_PATTERN =
  /工作簿|数据表|电子表格|\b(?:xlsx?|xls|excel|csv|tsv|spreadsheets?|workbooks?)\b/i;

/** Detects multi-line Markdown pipe tables, Excel TSV pastes, or uniform CSV records without matching prose paragraphs. */
export function hasPastedTableData(text: string): boolean {
  if (!text || text.length < 36) return false;
  let pipeLines = 0;
  let tabLines = 0;
  const commaBuckets = new Map<number, number>();
  const lines = text.split(/\r?\n/, 120);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if ((line.match(/\|/g)?.length ?? 0) >= 2) pipeLines++;
    if ((line.match(/\t/g)?.length ?? 0) >= 2) tabLines++;
    if (pipeLines >= 3 || tabLines >= 3) return true;
    if (line.length <= 240 && !/[。！？]/.test(line)) {
      const commas = line.match(/,/g)?.length ?? 0;
      if (commas >= 3) {
        const count = (commaBuckets.get(commas) ?? 0) + 1;
        if (count >= 4) return true;
        commaBuckets.set(commas, count);
      }
    }
  }
  return false;
}

export const routes = {
  article: /博客|文章|草稿|正文|整理笔记|发文|配图|封面|公众号|掘金|csdn|\b(?:blogs?|posts?|articles?|drafts?)\b/i,
  publish: /贴图|小绿书|草稿箱|发布|同步|推送|投递|发到|公众号|掘金|csdn|\b(?:publish|sync|crosspost)\b/i,
  schedule: /计划|定时|系列|每天|每日|每周|自动发|\b(?:schedule|plans?|series|daily)\b/i,
  email: /邮件|邮箱|提醒|发信|\b(?:e?mail|remind\w*)\b/i,
  image:
    /贴图|小绿书|叠放|叠加卡片|叠图|图库|图集|画廊|轮播|相册|宫格|gallery|carousel|配图|封面|图片|图文|画一|出图|图像|照片|素材|形象照|原图|海报|插画|生成一个(?=\s*(?:并且保存|头像|角色|卡通|人物|图标|logo))|\b(?:images?|photos?|pictures?|draw|cover|poster)\b/i,
  presentation: /pptx?|powerpoint|演示文稿|幻灯片|presentation|汇报材料|课件|教学幻灯|\b(?:courseware|lesson slides?|lecture slides?|teaching slides?)\b/i,
  storybook: /绘本|纸剧场|故事书|story[ -]?books?\b|picture[ -]?books?\b/i,
  modeling: /3d|三维|建模|lyraform|sculta|stl|glb/i,
  document: /3d|三维|建模|lyraform|sculta|stl|glb|python|代码沙箱|文件|文档|下载|导出|报价单|对账单|工资表|收支表|预算表|自动计?算|折线图|柱状图|饼图|网页|网站|表格|工作簿|数据表|电子表格|附件|\b(?:docx?|word|pdf|xlsx?|xls|excel|csv|tsv|spreadsheets?|workbooks?|html|site|files?|documents?)\b/i,
  audio: /音频|语音|乐谱|录音|歌曲|audio|transcri|music/i,
  research:
    /搜索|查询|最新|检索|查找|核实|核对|调研|研究|热点|热搜|爆款|选题|蹭热点|天气|联网|来源|https?:|search|latest|research|weather|verify/i,
  project: /项目|知识库|分集|伏笔|续作|继续|接着|设定|原稿|第.{1,5}集|project|workspace|resume|continue/i,
  knowledge: /知识|测验|测试题|答题|考我|我答|做题|我保存的|submit_quiz|quiz|knowledge|questions/i,
  memory: /记住|偏好|记忆|忘掉|忘记|以后|remember|memor(y|ies)|prefer|forget/i,
  workflow: /任务|计划|步骤|分工|并行|调研|研究|流程|子智能体|子任务|多智能体|喊.*(?:智能体|agent)|派.*(?:智能体|agent)|\b(?:steps?|tasks?|multistep|research|delegate|migration|sub-?agents?)\b/i,
  integrations: /插件|日历|日程|仓库|mcp|notion|github|gmail|calendar|search/i,
};
export type Group = keyof typeof routes;
export const groups = Object.keys(routes) as Group[];
export const base = new Set(["recall_history", "recall_memory", "read_skill"]);

/** A scheduling hint only. The model chooses how to solve a task. */
export function asksForWork(text: string) {
  return /给我做|生成|制作|创建|做(?:成|一|个|份|张|下)|改(?:成|一|下)|整理|统计|测算|算出|分析|校验|排查|处理|修复|解决|优化|实现|检查|对比|\b(?:make|generate|create|build|prepare|calculate|analy[sz]e|compare|process|fix|implement|check)\b/i.test(text);
}

export function groupOf(name: string): Group {
  if (name.startsWith("mcp__")) return "integrations";
  if (name === "list_projects" || name === "open_project" || name === "search_project_history" || name === "search_project_media" || name === "search_project_files" || name === "read_project_file" || name === "read_project_image" || name.includes("_project_document")) return "project";
  if (name === "plan_tasks" || name === "delegate_subtask") return "workflow";
  if (name.includes("presentation")) return "presentation";
  if (name === "preview_wechat_pictures" || name.endsWith("_gallery") || name === "list_conversation_media" || name.startsWith("image_") || name === "query_media_assets") return "image";
  if (name.includes("email")) return "email";
  if (name === "sync_wechat_pictures" || name === "publish_post" || name === "query_platform_connections" || name === "query_unsynced_posts")
    return "publish";
  if (name.includes("plan")) return "schedule";
  if (name === "query_posts" || name.includes("blog_")) return "article";
  if (name === "read_audio" || name === "transcribe_music") return "audio";
  if (name === "search_web" || name === "read_webpage" || name === "query_hot_topics" || name === "save_hot_topic") return "research";
  if (name === "remember" || base.has(name)) return "memory";
  if (name.includes("knowledge") || name === "emit_quiz") return "knowledge";
  if (name === "create_storybook" || name === "edit_storybook") return "storybook";
  if (name === "generate_3d_model") return "modeling";
  if (name === "run_python" || name.includes("document") || name === "emit_artifact") return "document";
  return "integrations";
}


export interface ToolManifest {
  name: string;
  category: Group;
  source: "native" | "mcp" | "plugin";
  brief: string;
  aliases?: readonly string[];
  traceAsTool?: boolean;
  produces?: readonly string[];
  accepts?: readonly string[];
  risk?: {readOnly:boolean; billable:boolean | "unknown"; effect:"none"|"workspace"|"external"|"unknown"};
}

export function manifestOf(tool: AgentToolDefinition): ToolManifest {
  const { name } = tool;
  const source = name.startsWith("mcp__") ? "mcp" : name.startsWith("plugin__") ? "plugin" : "native";
  return {name,category:groupOf(name),source,brief:(tool.description ?? "").split(/[。\n]/,1)[0].slice(0,48),...tool.manifest};
}

export class AgentToolCatalog {
  readonly entries: ToolManifest[];
  private readonly categories: Map<string, Group>;
  private readonly byName: Map<string, ToolManifest>;
  category(name:string) { return this.categories.get(name) ?? groupOf(name); }
  produces(name: string): readonly string[] | undefined { return this.byName.get(name)?.produces; }
  constructor(definitions: readonly AgentToolDefinition[]) {
    this.entries = definitions.map(manifestOf).sort((a,b) => a.name.localeCompare(b.name));
    this.categories = new Map(this.entries.map(t=>[t.name,t.category]));
    this.byName = new Map(this.entries.map(t=>[t.name,t]));
  }

  search(query: string) {
    const q = query.toLowerCase().trim();
    if (!q) return [];
    const words = q.split(/[\s_-]+/).filter(Boolean);
    return this.entries.map(entry => {
      const text = [entry.name,entry.category,entry.brief,...(entry.aliases ?? [])].join(" ").toLowerCase();
      const score = entry.name.toLowerCase() === q ? 10000 : (text.includes(q) ? 100 : 0)
        + words.filter(word => text.includes(word)).length;
      return {entry,score};
    }).filter(item => item.score > 0).sort((a,b) => b.score-a.score).slice(0,8).map(item=>item.entry);
  }

  directory() {
    const categories = [...new Set(this.entries.map(t => t.category))];
    const names = this.entries.length > 50 ? "" : this.entries.filter(t=>t.source==="native")
      .map(t=>t.name+" "+t.brief.slice(0,16)).join("\n").slice(0,1500);
    return "\nAvailable capabilities: "+categories.join(", ")+"\n"+names+"\n";
  }
}
