import { hasPastedTableData, routes } from "./agent-tool-catalog.js";
import type { AgentInputMessage } from "./agent-context-engine.js";
import type { GalleryStore } from "./agent-gallery.js";
import { isAudioAttachment } from "./agent-attachment-service.js";
import { excludesImageSpend } from "./agent-tool-router.js";
import type { AgentToolDefinition } from "./agent-tool-registry.js";
import { modelDefinition } from "./sculta.js";
import { DETAIL_TOOL } from "./detailed-model.js";

type History = readonly {role:string;content:string}[];

export function confirmModelProposal(enabled:boolean, latestUserText:string, target:number,
    effectiveHistory:History, messages:AgentInputMessage[]) {
  const acceptsProposal = (text: string) => /^(?:我?接受|确认|同意|可以|好的?|开始吧|按这个方案做|yes|accept|go ahead)[。！!.]*$/i.test(text.trim());
  let proposalIndex = target - 1;
  while (proposalIndex > 0 && effectiveHistory[proposalIndex]?.role === "user"
    && acceptsProposal(effectiveHistory[proposalIndex]!.content) && !messages[proposalIndex + 1]?.attachments?.length) proposalIndex--;
  const proposal = effectiveHistory[proposalIndex];
  const request = effectiveHistory[proposalIndex - 1];
  const confirmedModel = enabled && acceptsProposal(latestUserText) && proposal?.role === "assistant"
    && request?.role === "user" && /3d|三维|建模|模型|雕塑|lyraform|sculta|glb|stl/i.test(request.content)
    && /3d|三维|建模|lyraform/i.test(proposal.content)
    && /是否接受|请确认|是否同意|是否继续|可以吗|do you accept|please confirm/i.test(proposal.content.slice(-400))
    && /生成|制作|建模|generate|create/i.test(proposal.content.slice(-400))
    && !messages.some(m => !m.historical && m.attachments?.length);
  if (confirmedModel) {
    messages[proposalIndex + 1]!.pinned = true;
    for (const message of messages) {
      if (message.historical && message.attachments) {
        message.attachments = message.attachments.filter(file => !/^image\//i.test(file.contentType));
      }
    }
  }
  return confirmedModel;
}

export async function pictureContext(galleryStore:GalleryStore|undefined, latestUserText:string,
    userId:number, conversationId:number, runVersion:number) {
  const pictureRequest = /(?:微信|公众号).*贴图|贴图.*(?:微信|公众号)|小绿书/.test(latestUserText);
  const draftRequest = /同步|存到|保存到|存入|存草稿|sync|save to draft/i.test(latestUserText)
    && !/别同步|不要同步|先不|暂不|只看|看看效果|预览/.test(latestUserText);
  const picturePreview = draftRequest && galleryStore && !/博客|文章|掘金|csdn|小红书|抖音|知乎|微博|头条|哔哩哔哩/i.test(latestUserText)
    ? await galleryStore.latestPicture(userId, conversationId) : undefined;
  const pictureSync = !!picturePreview && picturePreview.turn < runVersion
    && (pictureRequest || picturePreview.turn === runVersion - 1 || /贴图|这一集|这集/.test(latestUserText));
  return {pictureRequest,pictureSync};
}

export async function routingContext(options: {
  latestUserText:string; history: History; messages:AgentInputMessage[];
  artifact?: import("../interfaces/agent-run-repository.js").ArtifactReference;
  modeling:boolean; detailed:boolean; confirmedModel:boolean; pictureSync:boolean;
  series:boolean; followUp:boolean; portraitRequest:boolean; hasUploadedImage:boolean;
  blogAuthorized:boolean; permitted:AgentToolDefinition[];
  loadModel:()=>Promise<string|undefined>|undefined;
}) {
  const {latestUserText,history,messages,modeling,detailed,confirmedModel,pictureSync,series,
    followUp,portraitRequest,hasUploadedImage,blogAuthorized,permitted,loadModel} = options;
  const previousModel = modeling && !confirmedModel && !detailed && options.artifact?.kind === "model_3d"
    ? await loadModel() : undefined;
  const modelIntent = detailed || modeling && (confirmedModel || !!previousModel);
  const routingText = [latestUserText, modelIntent ? "3D建模" : "", pictureSync ? "微信贴图同步" : "", series ? "图片 图集 Python 文件" : "",
    followUp ? history.slice(-5,-1).filter(m => m.role === "user").map(m => m.content).join(" ") : "",
    portraitRequest || hasUploadedImage ? "图片" : "", blogAuthorized ? "博客" : "",
    messages.some(m => m.attachments?.length) ? "附件" : "",
    messages.some(m => m.role === "user" && hasPastedTableData(m.content)) ? "表格" : "",
    messages.some(m => m.attachments?.some(a => isAudioAttachment(a.name, a.contentType))) ? "音频" : "",
  ].join(" ");
  const imageExcluded = excludesImageSpend(followUp ? routingText : latestUserText);
  const authorizedTools = detailed ? permitted
    .filter(tool => ![modelDefinition.name, "image_edit", "image_generate", "prepare_presentation_image"].includes(tool.name))
    .map(tool => tool.name === "run_python" ? {...tool, description: DETAIL_TOOL + " · " + tool.description} : tool)
    : imageExcluded ? permitted.filter(tool=> !["image_edit","image_generate","prepare_presentation_image"].includes(tool.name)) : permitted;
  return {previousModel,modelIntent,routingText,imageExcluded,authorizedTools};
}

/** Generic editing signals apply to the current object, regardless of its producing tool. */
export function referencesWork(text:string) {
  if (/可编辑|可以编辑|能编辑|公式|editable tables?|formulas?/i.test(text)) return true;
  return /(?:上一版|刚才|之前的|这个|那张|第.{1,4}[页张]|改|换|调整|修改|加厚|再.{1,8}点|一点|配色|尺寸|底座|孔位|\d+\s*mm|\b(?:edit|change|update|resize|previous|again|instead|thicker|shorter|taller|revise|replace)\b)/i.test(text);
}

export function isSavedPortraitRequest(history: { role: string; content: string }[]): boolean {
  const latest = [...history].reverse().find(item => item.role === "user")?.content ?? "";
  if (!/不要|别|不需要|do not|don.t/i.test(latest) && /(?:生成|重画|画一|画张|制作|create|generate|draw)/i.test(latest)) return false;
  if (!/发|看|展示|照片|自拍|send|show|photo|selfie/i.test(latest)) return false;
  if (/(?:你的|你自己|自身).{0,12}(?:形象|照片|自拍|头像)|(?:your|your own)\s+(?:portrait|photo|selfie|picture)/i.test(latest)) return true;
  return /给我看看|让我看看|发来看看|show me/i.test(latest)
    && history.slice(-5, -1).some(item => /我的形象|我的外貌|你的形象|你的外貌|my appearance|my portrait/i.test(item.content));
}

export function isAssistantPortraitSaveRequest(history: { role: string; content: string }[]): boolean {
  const recent = history.slice(-8).map(item => item.content).join("\n");
  const explicitSave = /(?:保存|记住|存一下|留着|保留)/i.test(recent);
  const portraitContext = /(?:你的|你自己|自身|助手|双双).{0,16}(?:形象|照片|头像|自拍)|(?:形象|照片|头像|自拍).{0,16}(?:你|助手|双双)/i.test(recent);
  return (explicitSave && portraitContext) || /这个就是你|这张就是你|this is you/i.test(recent);
}

export function isPresentationRequest(history: { role: string; content: string }[]): boolean {
  const latest = [...history].reverse().find(item => item.role === "user")?.content ?? "";
  return routes.presentation.test(latest);
}

export function isQuestionOnlyWithoutPublishIntent(rawText: string): boolean {
  const text = rawText.trim();
  if (!text) return false;
  const hasExplicitPublishAction = /(?:帮我|请|现在|直接|立刻|重新|再次|继续|确认)?(?:发布|同步|推送|投递|重发|重推|更新|替换|覆盖|发到|发文|发公众号|发掘金|发\s*csdn|发知乎|发小红书|发抖音|保存(?:并|再)?(?:发布|同步)|publish|sync|push|update|re-?sync)/i.test(text);
  if (hasExplicitPublishAction) return false;
  const hasQuestionOrCheckSignal = /[?？]|是不是|有没有|没弄|没上|没生效|没显示|怎么回事|为什么|为何|查一下|看看|检查|核实|确认一下|对不对|成功了吗|好了吗|did\s+you|is\s+it|why\s+did|check\s+if/i.test(text);
  return hasQuestionOrCheckSignal;
}
