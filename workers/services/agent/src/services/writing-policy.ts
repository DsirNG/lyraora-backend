/** Ordinary prose stays in chat; durable blog/file work requires a user request or confirmation. */
export const WRITING_POLICY = "普通写作请求默认直接在对话中给出完整正文，并通过流式输出展示；正文末尾可按需简短提示下一步能力，例如生成文件、发布到当前博客或同步到第三方平台；提示只是引导，不代表已经执行。只有用户明确说要生成文件、发布博客、同步平台、添加配图，或明确确认紧接着的对应提示，才调用对应工具。普通写作、润色、总结和只要求 Markdown 排版都不创建博客任务、不生成文件、不配图、不发布、不同步。任何具有外部副作用的操作都必须等待用户在对话中明确表达意图。";

const FOLLOW_UP_CONTINUE = /^(?:继续|执行下一步|下一步|进度|咋样了|怎么样了|continue|next step)[？?！!。\s]*$/i;

const EXPLICIT_BLOG_REFUSAL = /(?:(?:不要|不用|不需要|先别|别|暂不|暂时不|先不|莫|切勿).{0,12}(?:发布?|生成|创建|保存|同步|写)?.*?(?:博客|文章|草稿|文件|插图|配图)|直接.{0,8}(?:给|输出|发)?.*?(?:内容|正文|文字)|(?:don'?t|do\s+not|not\s+yet|no\s+need\s+to|please\s+don'?t|never).{0,24}(?:publish|post|create|generate|save|write).{0,24}(?:blog|post|draft|file|illustration)|(?:no|without)\s+(?:blog|files?|illustrations?))/i;

const EXPLICIT_BLOG_ACTION = /(?:(?:发布|发到|发表|发一篇|保存为?|存为|存成|创建|新建|生成|提交|同步).{0,16}(?:博客|草稿)|(?:发布|发到|发表).{0,12}文章|(?:写|撰写|做).{0,20}博客|(?:把|将).{0,16}(?:发|发布|保存|提交|同步|做成).{0,10}(?:博客|草稿)|(?:write|publish|post|save|create|submit|sync)\b.{0,24}\b(?:a\s+)?(?:blog|draft|blog\s+post)\b)/i;

const SHORT_CONFIRMATION = /^(?:好[的啊]?|可以[的啊]?|行|需要|要|开始[吧]?|就这样|yes|ok|sure|go ahead)[，,。.!！\s]*$/i;

export function allowsBlogTask(history: { role: string; content: string }[]): boolean {
  const userIndex = history.map((item) => item.role).lastIndexOf("user");
  const text = history[userIndex]?.content ?? "";
  if (FOLLOW_UP_CONTINUE.test(text.trim())) {
    return allowsBlogTask(history.slice(0, userIndex));
  }
  if (EXPLICIT_BLOG_REFUSAL.test(text)) return false;
  if (EXPLICIT_BLOG_ACTION.test(text)) return true;
  if (!SHORT_CONFIRMATION.test(text.trim())) return false;
  const previous = [...history.slice(0, userIndex)].reverse().find((item) => item.role === "assistant")?.content ?? "";
  return /(?:可以|需要|要不要|是否|can|would you like).{0,100}(?:博客|文件|插图|配图|blog|file|illustration)/i.test(previous.slice(-350));
}
