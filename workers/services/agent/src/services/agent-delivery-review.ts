import {seriesInstruction,type SeriesGoal} from "./agent-series-goal.js";
import {meetsChecks, safeGoal, type FileGoal, type FileChecks} from "./agent-file-goal.js";
import type { SandboxExecutionOutcome } from "./agent-code-sandbox-service.js";

/** The manifest counts downloadable outer files, not pages or archive members. */
export function verifyPythonDelivery(args: Record<string, unknown>, outcome: SandboxExecutionOutcome) {
  const count = args.expectedOutputCount;
  const expected = Math.max(outcome.interruptedUpload?.expected ?? 0, typeof count === "number" && Number.isInteger(count) && count >= 1 && count <= 8 ? count : 0);
  const required = expected > 0 || Boolean(typeof args.artifactTitle === "string" && args.artifactTitle.trim());
  const ids = new Set<number>();
  for (const file of outcome.deliveredFiles) {
    if (Number.isSafeInteger(file.attachmentId) && file.attachmentId > 0 && file.size > 0 && file.url &&
        outcome.artifact?.files.some(entry => entry.attachmentId === file.attachmentId && entry.size === file.size)) ids.add(file.attachmentId);
  }
  const missing = Math.max(0, (expected || Number(required)) - ids.size);
  const incomplete = missing > 0 || ids.size !== outcome.deliveredFiles.length;
  return { deliveryRequired:required, expectedCount:expected || undefined, resolvedCount:ids.size,
    missingCount:missing, partial:incomplete, verification:incomplete ? "incomplete" : ids.size ? "receipts_confirmed" : "analysis_only",
    visualEvidence:outcome.inspectAttachments.length ? "preview_available" : "not_verified" };
}

/** Bound multimodal context to one owner-checked pair; never treat generated URLs as user input. */
export async function ownedComparison(
  sourceId: number, outputId: number,
  resolve: (id: number) => Promise<{ assetId: number; url:string; contentType:string }>,
) {
  if (![sourceId, outputId].every(id => Number.isSafeInteger(id) && id > 0) || sourceId === outputId) return [];
  const pair = await Promise.all([sourceId,outputId].map(id => Promise.resolve().then(() => resolve(id)).catch(() => null)));
  const items = pair.flatMap((asset,index) => asset && asset.assetId === [sourceId,outputId][index]
    && /^https:\/\//i.test(asset.url) && /^image\/(png|jpeg|webp)$/i.test(asset.contentType)
    ? [{ id:0, name:index ? "edited" : "original", url:asset.url, contentType:asset.contentType, size:0 }] : []);
  return items.length === 2 ? items : [];
}

interface TurnTargets {
  sandboxFiles: number;
  savedImages: number;
  galleryPages: number;
}

export interface DeliverySnapshot {
  fileGoal?: FileGoal;
  confirmedFormats?: string[];
  series?: SeriesGoal;
  positions?: Record<string,number>;
  zipId?: number;
  goals?: TurnTargets;
  savedAssets?: number[];
  completeGalleryPages?: number;
  target: number;
  attachments: number[];
  imageGaps?: { expected:number; missing:number[] }[];
  galleries: { id: string; expected: number; resolved: number; missing: number[] }[];
}
function object(value: unknown): value is Record<string,unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function count(value: unknown, max=160) {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= max ? value : 0;
}
/** Records the outer-file goal separately from user images, archive members and gallery pages.
 * A later inspection or an unrelated successful tool must not close an outstanding delivery. */
export class DeliveryLedger {
  private fileGoal?: FileGoal;
  private readonly formats = new Set<string>();

  requireFiles(goal?:FileGoal) {
    this.fileGoal ??= safeGoal(goal);
  }
  get requiredFiles() { return this.fileGoal; }
  get missingFormats() { return this.fileGoal?.formats.filter(format => !this.formats.has(format)) ?? []; }
  private acceptFile(file:Record<string,unknown>, inline=false) {
    if (!this.fileGoal) return false;
    const ext = String(file.path || file.name || "").match(/\.([a-z0-9]+)$/i)?.[1].toLowerCase();
    if (!ext || !this.fileGoal.formats.includes(ext)) return false;
    const mime = String(file.contentType || "").split(";")[0].toLowerCase();
    if ((mime==="text/csv" && ext!=="csv") || (mime==="application/pdf" && ext!=="pdf")
        || (mime.endsWith(".spreadsheetml.sheet") && ext!=="xlsx")
        || (mime.endsWith(".wordprocessingml.document") && ext!=="docx")) return false;
    if (inline && !["html","csv","tsv"].includes(ext)) return false;
    if (!meetsChecks(ext, file.checks as FileChecks|undefined, this.fileGoal)) return false;
    this.formats.add(ext);
    return true;
  }
  private readonly ids = new Set<number>();
  // A plan may have requested one generic download on a presentation-only
  // runtime. Accept only the renderer's current, owned PPTX, never its previews.
  confirmNativePresentation(id: string, version: number, file: unknown) {
    if (this.series || this.target !== 1 || this.goals.sandboxFiles !== 1 || this.ids.size ||
        !object(file) || file.name !== `presentation-${id}-v${version}.pptx` ||
        file.contentType !== "application/vnd.openxmlformats-officedocument.presentationml.presentation" ||
        !count(file.id,Number.MAX_SAFE_INTEGER) || !count(file.size,Number.MAX_SAFE_INTEGER) ||
        typeof file.url !== "string" || !file.url) return;
    this.ids.add(Number(file.id));
  }
  private target = 0;
  series?:SeriesGoal;
  private positions:Record<string,number>={};
  private zipId=0;
  setSeries(goal:SeriesGoal){
    this.series=goal;
    this.require({savedImages:goal.end-goal.start+1+Number(goal.cover),galleryPages:goal.gallery,sandboxFiles:Number(goal.zip)});
  }
  private get missingPositions(){
    const g=this.series;
    if(!g)return [];
    const slots=Array.from({length:g.end-g.start+1},(_,i)=>String(g.start+i));
    if(g.cover)slots.unshift('cover');
    return slots.filter(k=>!this.positions[k]);
  }
  private get missingZip(){return !!this.series?.zip&&!this.zipId;}
  restoreVerifiedImage(id:number,prompt:string){
    if(count(id,Number.MAX_SAFE_INTEGER))this.rememberImage(id,prompt);
  }
  private rememberImage(id:number,prompt:unknown){
    if(this.savedAssets.has(id))return;
    this.savedAssets.add(id);
    if(!this.series)return;
    const text=typeof prompt==='string'?prompt.trim():'';
    const numbered=text.match(/^第[一二三四五六七八九十0-9]+集\s*(\d{1,3})[，,：: ]/) ?? text.match(/(?:第\s*|^(?:page|frame|image)\s*)(\d{1,3})(?:\s*[幅张页]|\b)/i);
    const key=numbered?String(Number(numbered[1])):this.series.cover&&/封面|^cover/i.test(text)?'cover':undefined;
    if(key && (key==='cover'||(+key>=this.series.start&&+key<=this.series.end))){
      this.positions[key]=id;
    }
  }
  private readonly goals: TurnTargets = {sandboxFiles:0, savedImages:0, galleryPages:0};
  private readonly savedAssets = new Set<number>();
  private completeGalleryPages = 0;

  // Plans may be replaced or marked DONE. That cannot revoke earlier delivery requirements.
  // Only bounded numbers are projected into model instructions; titles and notes remain data.
  require(value:unknown) {
    if (!object(value)) return;
    // A plan can describe an output the router missed. It cannot replace a user-derived requirement.
    if (Array.isArray(value.formats)) this.requireFiles({formats:value.formats,
      formulas:value.formulas===true, editableTable:value.editableTable===true});
    this.goals.sandboxFiles = Math.max(this.goals.sandboxFiles, count(value.sandboxFiles));
    if(!this.series || !this.goals.savedImages)this.goals.savedImages = Math.max(this.goals.savedImages, count(value.savedImages,200));
    this.goals.galleryPages = Math.max(this.goals.galleryPages, count(value.galleryPages,40));
    this.target = Math.max(this.target, this.goals.sandboxFiles);
  }
  private get confirmedCount(){
    // Revisions of a numbered page replace that page, never fill another slot.
    return this.series ? Object.keys(this.positions).length : this.savedAssets.size;
  }
  private get imageShortfall(){ return this.goals.savedImages > this.confirmedCount; }
  private get galleryShortfall(){ return this.goals.galleryPages > this.completeGalleryPages; }
  // Monotone, goal-capped units. Replacing the same page, changing a plan or
  // producing extra files for an already satisfied goal cannot renew a run.
  get verifiedUnits() {
    const images = this.series ? Object.keys(this.positions).length : this.savedAssets.size;
    return this.formats.size + Math.min(images, this.goals.savedImages)
      + Math.min(this.ids.size, this.goals.sandboxFiles || (this.fileGoal ? 0 : Math.min(this.target,160)))
      + Math.min(this.completeGalleryPages, this.goals.galleryPages)
      + Number(Boolean(this.zipId));
  }
  get declared(){ return !!this.fileGoal || Object.values(this.goals).some(n=>n>0); }
  progress(english:boolean) {
    const parts:string[]=[];
    if (this.fileGoal) parts.push((english ? "Verified formats " : "格式核验 ") + this.formats.size + "/" + this.fileGoal.formats.length);
    if (this.goals.sandboxFiles) parts.push(`${english ? "Files" : "文件"} ${this.ids.size}/${this.target}`);
    if (this.goals.savedImages) parts.push(`${english ? "Saved images" : "已保存图片"} ${this.confirmedCount}/${this.goals.savedImages}`);
    if (this.goals.galleryPages) parts.push(`${english ? "Pages in a complete gallery" : "完整图集页数"} ${this.completeGalleryPages}/${this.goals.galleryPages}`);
    if(this.series && this.imageShortfall && Object.keys(this.positions).length)parts.push((english?'Unconfirmed: ':'待核对：')+this.missingPositions.map(k=>k==='cover'&&!english?'封面':k).join(', '));
    if(this.series && this.missingZip)parts.push(english?'ZIP pending':'ZIP 待交付');
    return parts.join(" · ");
  }
  private readonly imageGaps: NonNullable<DeliverySnapshot["imageGaps"]> = [];
  private readonly galleries = new Map<string,DeliverySnapshot["galleries"][number]>();
  constructor(saved?: DeliverySnapshot) {
    if (!saved) return;
    this.requireFiles(saved.fileGoal);
    for (const f of this.fileGoal?.formats ?? []) if (saved.confirmedFormats?.includes(f)) this.formats.add(f);
    if(saved.series)this.setSeries(saved.series);
    this.positions={...saved.positions};
    this.zipId=count(saved.zipId,Number.MAX_SAFE_INTEGER);
    this.target = count(saved.target);
    this.require(saved.goals);
    this.completeGalleryPages = count(saved.completeGalleryPages,40);
    for (const id of saved.savedAssets ?? []) if (count(id, Number.MAX_SAFE_INTEGER)) this.savedAssets.add(id);
    this.imageGaps.push(...(saved.imageGaps ?? []));
    for (const id of saved.attachments) if (count(id, Number.MAX_SAFE_INTEGER)) this.ids.add(id);
    for (const item of saved.galleries) this.galleries.set(item.id,item);
  }
  observe(call:{name:string;arguments:string},output:unknown) {
    const result = object(output) && object(output.result) ? output.result : output;
    if (!object(result) || result.outcomeUnknown || result.cancelled || result.denied) return;
    let args:unknown;
    try { args=JSON.parse(call.arguments); } catch { return; }
    if (!object(args)) return;
    if (call.name === "run_python") {
      const expected = Math.max(count(args.expectedOutputCount,8), count(result.expectedCount,8), Number(result.deliveryRequired === true || result.errorCode === "OUTPUT_UPLOAD_FAILED" || result.errorCode === "OUTPUT_FORMAT_REJECTED"));
      if (expected || count(args.turnOutputCount)) {
        this.target=Math.max(this.target, count(args.turnOutputCount), this.ids.size + expected);
      }
      if (result.timedOut || (typeof result.exitCode === "number" && result.exitCode !== 0)) return;
      const artifact=object(result.artifact) ? result.artifact : undefined;
      const files=Array.isArray(artifact?.files) ? artifact.files : [];
      if (Array.isArray(result.deliveredFiles)) for (const file of result.deliveredFiles) {
        if (object(file) && count(file.attachmentId, Number.MAX_SAFE_INTEGER) && count(file.size, Number.MAX_SAFE_INTEGER)
            && typeof file.url === "string" && file.url && files.some(f=>object(f) && f.attachmentId===file.attachmentId && f.size===file.size)) {
          this.ids.add(Number(file.attachmentId));
          this.acceptFile(file);
          if(this.series?.zip && !this.imageShortfall && /\.zip$/i.test(String(file.name)))this.zipId=Number(file.attachmentId);
        }
      }
    } else if (["generate_document","convert_document","emit_artifact"].includes(call.name)
        && result.ok !== false && object(result.artifact) && Array.isArray(result.artifact.files)) {
      for (const file of result.artifact.files) {
        if (!object(file)) continue;
        if (count(file.attachmentId,Number.MAX_SAFE_INTEGER) && count(file.size,Number.MAX_SAFE_INTEGER)
            && typeof file.url === "string" && file.url) {
          if (this.acceptFile(file) && !this.series) this.ids.add(Number(file.attachmentId));
        } else if (typeof file.content === "string" && file.content.trim()) this.acceptFile(file,true);
      }
    } else if ((call.name === "image_generate" || call.name === "image_edit") && !Array.isArray(result.images)) {
      const asset = count(result.assetId,Number.MAX_SAFE_INTEGER);
      if (asset && result.ok === true && typeof result.url === "string" && result.url) this.rememberImage(asset,args.prompt);
    } else if (call.name === "image_generate" && Array.isArray(result.images)) {
      // The image service returns zero-based indices. Only unique saved assets satisfy slots.
      const expected = count(result.requestedCount);
      if (!expected) return;
      const assets = new Set<number>();
      const missing = new Set(Array.from({length:expected}, (_,i) => i+1));
      for (const image of result.images) {
        if (!object(image) || image.status !== "completed" || typeof image.index !== "number") continue;
        const asset = count(image.assetId, Number.MAX_SAFE_INTEGER);
        if (asset && !assets.has(asset) && missing.delete(image.index+1)) assets.add(asset);
      }
      for (const id of assets) this.rememberImage(id,assets.size===1?args.prompt:undefined);
      if (missing.size) this.imageGaps.push({expected, missing:[...missing]});
    } else if (call.name === "create_gallery" || call.name === "update_gallery") {
      const expected=count(result.expectedCount,1000);
      if (!expected) return;
      // A completely unavailable gallery has no saved ID. Only an equivalent retry
      // (same title and page count) may supersede this provisional goal.
      const title = typeof result.title === "string" ? result.title.trim().slice(0,160) : "";
      const provisional = `unsaved:${expected}:${title}`;
      const id = typeof result.galleryId === "string" && result.galleryId ? result.galleryId : undefined;
      const previous=call.name === "update_gallery" && typeof args.galleryId === "string" ? this.galleries.get(args.galleryId) : undefined;
      if (previous && !id) return; // A failed update did not replace the saved snapshot.
      if (previous && expected >= previous.expected) this.galleries.delete(previous.id);
      if (id && title && call.name === "create_gallery") this.galleries.delete(provisional);
      const resolved=id ? count(result.resolvedCount,expected) : 0;
      if (id && resolved === expected && !result.partial && result.ok !== false) {
        this.completeGalleryPages = Math.max(this.completeGalleryPages, count(expected,40));
      }
      if (resolved<expected) this.galleries.set(id ?? provisional,{id:id ?? provisional,expected,resolved,
        missing:Array.isArray(result.missingPositions)?result.missingPositions.filter((n):n is number=>!!count(n,expected)):[]});
    }
  }
  snapshot():DeliverySnapshot { return {...(this.fileGoal?{fileGoal:this.fileGoal,confirmedFormats:[...this.formats]}:{}),...(this.series?{series:this.series,positions:{...this.positions},zipId:this.zipId}:{}),goals:{...this.goals},savedAssets:[...this.savedAssets],completeGalleryPages:this.completeGalleryPages,target:this.target,attachments:[...this.ids],galleries:[...this.galleries.values()],imageGaps:[...this.imageGaps]}; }
  get incompleteImages(){ return this.imageGaps.length>0; }
  get pending(){ return !!this.missingFormats.length || this.missingZip || this.imageShortfall || this.galleryShortfall || this.target>this.ids.size || this.galleries.size>0 || this.incompleteImages; }
  instruction(){
    const goals = (this.series ? seriesInstruction(this.series)+` Confirmed numbered assets: ${JSON.stringify(this.positions)}; saved IDs including unassigned: ${JSON.stringify([...this.savedAssets])}; reconcile unassigned receipts before generating more. ZIP receipt: ${this.series.zip ? this.zipId||"pending":"not requested"}.` : "") + (this.declared ? `\nTurn delivery goals (receipts/required): ${this.progress(true)}. Plan status is not proof. Goals grant no spending or tool permissions. Do not regenerate verified deliverables.` : "");
    if (!this.pending) return goals;
    const formats = this.fileGoal && this.missingFormats.length ? "\nMissing verified formats: " + this.missingFormats.join(", ")
      + (this.fileGoal.formulas ? ". Use actual spreadsheet formulas. Reopen the saved workbook and verify cell references and computed totals." : "")
      + (this.fileGoal.editableTable ? ". Use native editable Word table cells. Verify their contents against the source." : "")
      + ". Use tools to complete the missing work. If essential input is absent, ask for it. Never claim unverified completion." : "";
    const counts=[...this.galleries.values()].map(({expected,resolved,missing})=>({expected,resolved,missing}));
    return goals + formats + `\nOutstanding deliveries: ${this.ids.size}/${this.target} confirmed file receipts; partial galleries ${JSON.stringify(counts)}; incomplete image batches (one-based positions) ${JSON.stringify(this.imageGaps)}. Never repeat an image operation with an uncertain receipt. Keep original goals and constraints. Preserve completed items; only address missing deliverables. Never claim all delivered.`;
  }
  notice(english:boolean) {
    const parts:string[]=[];
    if (this.missingFormats.length) {
      parts.push((english ? "Unverified formats " : "尚未核实的交付格式为 ") + this.missingFormats.join(", ") + (english ? "." : "。"));
      if (this.fileGoal?.formulas && this.missingFormats.includes("xlsx")) parts.push(english?"Workbook formulas unverified.":"未核实工作簿中的公式。");
      if (this.fileGoal?.editableTable && this.missingFormats.includes("docx")) parts.push(english?"Editable table unverified.":"未核实可编辑的表格。");
    }
    if (this.missingZip || this.imageShortfall || this.galleryShortfall) parts.push(this.progress(english));
    if (this.target>this.ids.size && !(this.goals.sandboxFiles && (this.imageShortfall || this.galleryShortfall))) parts.push(english?`Confirmed file receipts: ${this.ids.size}/${this.target}.`:`已核对文件回执 ${this.ids.size}/${this.target}。`);
    for (const {expected,missing} of this.imageGaps) {
      const progress = `${expected-missing.length}/${expected}`;
      parts.push(english ? `Saved images: ${progress}. Unconfirmed positions: ${missing.join(", ")}.` : `已保存图片 ${progress} 张，未确认第 ${missing.join("、")} 张。`);
    }
    for (const item of this.galleries.values()) {
      parts.push(english?`Gallery: ${item.resolved}/${item.expected} pages available.`:`图集已就绪 ${item.resolved}/${item.expected} 页。`);
      if (item.missing.length) parts.push(english?`Missing pages: ${item.missing.join(", ")}.`:`缺少第 ${item.missing.join("、")} 页。`);
    }
    return parts.length ? (english?"Delivery is incomplete. ":"交付尚未完成。") + parts.join(english?" ":"") : "";
  }
}
