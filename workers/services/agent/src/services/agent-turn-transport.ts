import { asksForWork, hasPastedTableData, routes } from "./agent-tool-catalog.js";

// Decide before the atomic turn claim. Only background turns may create an outbox entry.
export function needsBackgroundTurn(turn: {
  content: string; attachments: unknown[]; requestedTools?: string[]; requestedCapabilities?: string[];
}): boolean {
  if (turn.attachments.length || turn.requestedTools?.length || turn.requestedCapabilities?.length) return true;
  const text = turn.content.normalize("NFKC").trim();
  if (text.length > 4000) return true;
  // Include terse follow-ups that can resume a previous artifact without naming it again.
  if (/继续|接着|重做|重试|再来|再做|再画|换一|上一张|第.{1,5}页|按.{0,8}(?:做|执行)|^(?:好[的啊]?|可以|确认|开始|执行|行|ok|yes|go ahead|do it)[.!。！\s]*$|\b(?:continue|resume|retry|redo|regenerate|another one)\b/i.test(text)) return true;
  if (/生图|制图|画|绘制|修图|抠图|张图|做图|改图|头像|壁纸|漫画|设计图|视频|动画|报告|长文|爬取|\b(?:slides?|decks?|illustrat\w*|paint\w*|render|logo|gif|video|animation|report)\b/i.test(text)) return true;
  if (hasPastedTableData(text) || asksForWork(text)) return true;
  return [routes.presentation, routes.image, routes.storybook, routes.modeling, routes.document,
    routes.audio, routes.article, routes.publish, routes.schedule, routes.email, routes.research,
    routes.integrations, routes.workflow].some(pattern => pattern.test(text));
}
