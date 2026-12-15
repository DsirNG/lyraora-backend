// Only explicit requests and a directly accepted, quantified proposal can seed a series.
// This metadata never authorizes a tool; tool routing, ownership and billing are independent.
export interface SeriesGoal {
  start:number; end:number; cover:boolean; zip:boolean; gallery:number; narrative:boolean;
  separate:boolean; ratio:string; lettering:boolean;
}
export const continuesWork=(text:string)=>/^(?:请|那就)?(?:继续(?:制作|处理|完成|执行|做|吧)?|开始(?:制作|执行)?|重新制作|重做|接着做|弄完给我|按这个标准制作|可以的?|好的?|同意|确认|continue|go ahead|redo|resume)[！。.! ]*$/i.test(text.trim());
export function seriesGoal(history:readonly {role:string;content:string}[]) : SeriesGoal|undefined {
  const last=history.at(-1);
  if(last?.role!=='user')return;
  let text=last.content.trim();
  if(continuesWork(text)){
    const proposal=history.at(-2);
    if(proposal?.role!=='assistant'||!/(?:是否|确认|shall I|proceed)/i.test(proposal.content))return;
    text=proposal.content;
  } else if(!/(?:生成|制作|画出|绘制|创作|generate|create|draw)/i.test(text)||/[?？]|(?:不要|不需要|禁止|别|无需)(?:重新)?(?:生成|制作|画)|只(?:要|做)(?:文案|计划)|do not|don't/i.test(text))return;
  text=text.replace(/\*/g,'');
  if(!/图片|分镜|插画|摄影|独立场景|海报|照片|幅正文|幅图|绘制|images?\b|illustrations?\b/i.test(text))return;
  const range=text.match(/第\s*(\d{1,3})\s*[-—–至到~]\s*(\d{1,3})\s*[幅张页](?![^。\n]{0,12}(?:保留|已完成))/);
  const count=text.match(/(?:生成|制作|画出|绘制|创作|generate|create|draw)(?:共|全部|剩余|一共|一套|完整|\s)*(\d{1,3})\s*(?:[幅张](?:图|独立|正文|照片|插画|海报|分镜|故事|连续)|images?\b|illustrations?\b)/i);
  if(!range&&!count)return;
  const start=Number(range?.[1]??1),end=Number(range?.[2]??count?.[1]);
  if(start<1||end<=start||end>100||end-start>=40)return;
  const cover=/(?:另做|另加|额外|加上|[＋+])\s*(?:一|1)张(?:独立)?封面/.test(text);
  const total=Number(text.match(/(\d{1,3})幅正文[＋+]/)?.[1]??(end-start+1))+Number(cover);
  const gallery=/(?:完整图集|交付[^。\n]*图集|汇总成图集|create a gallery)/i.test(text)&&total<=40?total:0;
  return {start,end,cover,zip:!/(不要|不用|不需要)\s*(?:打包|zip)/i.test(text)&&/zip|压缩包/i.test(text),gallery,
    narrative:/故事|分镜|正文|场景|连续|story|scene/i.test(text),separate:/独立|单幅|单张|禁止四宫格|不使用四宫格|separate/i.test(text),
    ratio:text.match(/(?:3:4|9:16|1:1|16:9|4:3)/)?.[0]??'',lettering:/排字|配字|加字|嵌字/.test(text)};
}
export function seriesInstruction(goal:SeriesGoal){
  return `\nAccepted series: independent delivery positions ${goal.start}-${goal.end}${goal.cover?' plus separate cover':''}. ${goal.separate?'One full image per position. Never combine panels into a contact sheet or crop a grid.':''} ${goal.ratio} ${goal.lettering?'Apply text to the final images; unlettered frames are intermediate.':''} ${goal.zip?'Deliver the final ZIP and check its contents before export.':''} ${goal.gallery?'Deliver the complete gallery.':''} Keep a plan_tasks checklist of numbered positions, constraints and output stages. Start each image prompt with its position (第N幅 or 封面). Use receipts to skip completed positions. An intermediate visual review is NOT a terminal response. Continue with the next independent position, correcting defects where appropriate. Never increase the requested count or recreate a verified output just to fill a counter.`;
}
