import {requestedDocumentFormats} from "./agent-tool-router.js";
import {readZipEntries} from "./agent-attachment-text.js";

export interface FileGoal {
  formats: string[];
  formulas?: boolean;
  editableTable?: boolean;
}

const supported = new Set(["xlsx","csv","tsv","docx","pdf","html"]);
export function safeGoal(raw?:FileGoal):FileGoal|undefined {
  const formats = Array.isArray(raw?.formats) ? [...new Set(raw.formats.filter(f=>supported.has(f)))] : [];
  if (!formats.length) return;
  return {formats, ...(raw?.formulas && formats.includes("xlsx") ? {formulas:true} : {}),
    ...(raw?.editableTable && formats.includes("docx") ? {editableTable:true} : {})};
}

/** Enforce explicit outputs only. An input type, an explanation or a choice is not an order. */
export function requestedFiles(input:string, previousFormat?:string):FileGoal|undefined {
  const text = input.normalize("NFKC").trim();
  if (/直接(?:回复|回答)|只(?:需|要)?(?:文字|文本)|只在聊天|(?:不要|不用|无需|不需要|禁止|别|暂不)\s*(?:文件|下载|excel|xlsx?|word|docx?|pdf|csv|tsv|html?)\s*[。！!]*$/i.test(text)
      && !/转(?:换)?(?:成|为)|导出|另存为/i.test(text)) return;
  if (!text || /(?:怎么|如何|解释|教程|为什么|可不可以|能不能|是否可以|只(?:想|要)?(?:了解|看|给建议)|(?:不要|不用|无需|不需要|禁止|先别|别再|暂不)\s*(?:再|帮我)?(?:生成|做|制作|输出|交付|创建|导出|提供|给|文件|下载|转)|\b(?:explain|how (?:to|do|can)|can you explain|do not|don't|no files?|text only|instead of)\b)/i.test(text)) return;
  const table = /(?:表格|单元格).{0,24}(?:可编辑|可以编辑|能编辑|能修改)|(?:可编辑|可以编辑|能编辑).{0,12}(?:表格|单元格)|editable (?:word )?tables?/i.test(text);
  const action = /生成|制作|做(?:成|一|个|份|张|下)|创建|导出|交付|输出|下载|另存|保存为|转(?:换)?(?:成|为)|帮我(?:改|整理)|给我一|自动计算|(?:[a-z]+|表格)\s*转\s*(?=[a-z])|\b(?:generate|make|create|build|produce|convert|export|download|deliver|save as)\b/i;
  const reviseWorkbook = previousFormat === "xlsx" && /(?:改成|换成|用|加上|加入|增加|添加|带上).{0,6}公式|自动计?算|add formulas?/i.test(text);
  if (!action.test(text) && !(table && previousFormat==="docx") && !reviseWorkbook) return;
  if (/^(?:请)?(?:帮我)?整理|(?:根据|基于|读取|分析|总结|提取|参考|使用|上传的|这份|附件中|从|对这).{0,18}(?:excel|xlsx?|word|docx?|pdf|csv|tsv|html?)|\b(?:based on|from|using|read|analyze|summari[sz]e)\s+(?:the |an? )?(?:attached )?(?:excel|xlsx?|word|docx?|pdf|csv|tsv|html?)\b/i.test(text)
      && !/整理成|转(?:换)?(?:成|为)|导出|另存为|保存为|修改|帮我改|生成|制作|做(?:成|一)|创建|输出|交付|\b(?:convert|export|generate|create|make|build)\b/i.test(text)) return;
  // An explicit conversion target supersedes source formats on the left.
  const target = text.split(/转(?:换)?(?:成|为|到)|另存为|保存为|导出(?:成|为)?|(?<=[a-z])\s*转\s*(?=[a-z])|\b(?:into|to|as)\s+(?=(?:an?\s+)?(?:excel|xlsx|csv|pdf|docx?|word)\b)/i).at(-1)!
    .replace(/(?:根据|基于|读取|分析|总结|提取|参考|使用|上传的|从|对这|based on|from|using|read|analyze|summari[sz]e)\s*(?:这份|这张|附件中的?|the |an? )?\s*(?:excel|xlsx?|word|docx?|pdf|csv|tsv|html?)/gi,"");
  const formats = requestedDocumentFormats(target.replace(/(?:不要|不用|而非|无需|不需要|不含|不要再)\s*(?:给我)?\s*(?:excel|xlsx?|word|docx?|pdf|csv|tsv|html?)/gi,""))
    .filter(f=>f!=="html" || /\bhtml?\b/i.test(target));
  if (formats.length>1 && /或者|或|任选|\bor\b/i.test(target)) return;
  if (!formats.length && table && previousFormat==="docx") formats.push("docx");
  if (!formats.length && reviseWorkbook) formats.push("xlsx");
  if (!formats.length && /报价单|对账单|预算表|工资表|费用表|收支表/.test(text) && /自动(?:计?算|汇总)|公式/.test(text)) formats.push("xlsx");
  if (!formats.length) return;
  return safeGoal({formats,formulas: (reviseWorkbook || /自动(?:计?算|汇总|求和)|用公式|含公式|带公式|公式计算|计算公式|\bformulas?\b/i.test(text))
    && !/不用公式|不要公式|无需公式|without formulas?/i.test(text), editableTable:table});
}

export interface FileChecks { formulas?: number; editableTables?: number }
export function meetsChecks(format:string, checks:FileChecks|undefined, goal:FileGoal) {
  return !(format==="xlsx" && goal.formulas && !(Number(checks?.formulas)>0))
    && !(format==="docx" && goal.editableTable && !(Number(checks?.editableTables)>0));
}

/** Inspect the actual package before publication. Never accept a model's stdout as structural proof. */
export async function inspectOffice(name:string, bytes:Uint8Array, goal:FileGoal):Promise<FileChecks|undefined> {
  const excel = /\.xlsx$/i.test(name) && goal.formulas;
  const word = /\.docx$/i.test(name) && goal.editableTable;
  if (!excel && !word) return;
  try {
    const entries = await readZipEntries(bytes, path => excel ? /^xl\/worksheets\/sheet\d+\.xml$/.test(path) : path==="word/document.xml", 16*1024*1024);
    let count = 0;
    for (const data of entries.values()) {
      const xml = new TextDecoder().decode(data).replace(/<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>/g,"");
      if (excel) {
        // Read formula cells only. Inline strings containing "=..." and cached values are not formulas.
        for (const match of xml.matchAll(/<(?:\w+:)?c\b[^>]*>\s*<(?:\w+:)?f(?:\s[^>]*)?>([^<]+)<\/(?:\w+:)?f>/g)) {
          if (match[1].trim() && !/#REF!|#DIV\/0!/.test(match[1])) count++;
        }
      } else {
        let depth = 0;
        for (const match of xml.matchAll(/<(\/?)w:(tbl|tc)\b[^>]*>/g)) {
          if (match[2] === "tbl") depth = Math.max(0,depth+(match[1] ? -1 : 1));
          else if (depth && !match[1]) count++;
        }
      }
    }
    return excel ? {formulas:count} : {editableTables:count};
  } catch {
    return excel ? {formulas:0} : {editableTables:0};
  }
}
