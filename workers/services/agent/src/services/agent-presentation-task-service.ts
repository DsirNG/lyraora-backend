import type {
  PresentationAssetPort, PresentationAttachmentPort, PresentationDeck, PresentationJob, PresentationRenderer, PresentationStorage, PresentationVersion, PresentationView,
} from "../interfaces/agent-presentation.js";
import { parsePresentationDeck, PresentationError } from "./agent-presentation-validation.js";
import { presentationCollisions } from "./agent-presentation-design.js";
import { directPresentation } from "./agent-presentation-director.js";

type Exclusive = <T>(callback: () => Promise<T>) => Promise<T>;
const ACTIVE = new Set(["queued", "rendering", "uploading"]);
const MIME = "application/vnd.openxmlformats-officedocument.presentationml.presentation";
const MAX_TEXT_FIT_REPAIRS = 3;
const TEXT_FIT_ERROR_PATTERN = /^PPT_TEXT_FIT:\s*page\s+(\d+)\s+element\s+(\d+)\s+needs\s+(\d+(?:\.\d+)?)px\s+height,\s*has\s+(\d+(?:\.\d+)?)px/i;

function repairSmallTextFit(deck: PresentationDeck, message: string, repaired: Set<string>): PresentationDeck | null {
  if (repaired.size >= MAX_TEXT_FIT_REPAIRS) return null;
  const match = TEXT_FIT_ERROR_PATTERN.exec(message);
  if (!match) return null;
  const pageIndex = Number(match[1]) - 1;
  const elementIndex = Number(match[2]) - 1;
  const needed = Number(match[3]);
  const reportedHeight = Number(match[4]);
  const key = `${pageIndex}:${elementIndex}`;
  if (repaired.has(key) || !Number.isFinite(needed) || needed <= reportedHeight) return null;
  const slide = deck.slides[pageIndex];
  const element = slide?.layout === "canvas" ? slide.elements?.[elementIndex] : undefined;
  if (!slide || !element || element.type !== "text") return null;
  // Add 1px past the rounded integer reported by the renderer without exceeding the 720px canvas.
  const targetHeight = Math.min(720 - element.y, Math.ceil(needed) + 1);
  const delta = targetHeight - element.height;
  const maxDelta = Math.max(12, Math.min(24, (element.fontSize ?? 28) * 0.8));
  if (delta <= 0 || delta > maxDelta || targetHeight < needed || element.y + targetHeight > 720.01) return null;
  // Only grow into free space. An existing background must still contain the
  // entire expanded label. Never cross a neighbouring box or a divider.
  const blocked = slide.elements!.some((other,index) => {
    if (index === elementIndex || other.x >= element.x + element.width || other.x + other.width <= element.x
        || other.y >= element.y + targetHeight || other.y + other.height <= element.y + element.height) return false;
    return !(index < elementIndex && (other.type === "shape" || other.type === "image")
      && other.x <= element.x && other.x + other.width >= element.x + element.width
      && other.y <= element.y && other.y + other.height >= element.y + targetHeight);
  });
  if (blocked) return null;
  repaired.add(key);
  const elements = slide.elements!.map((item, index) => index === elementIndex ? { ...item, height: targetHeight } : item);
  const slides = deck.slides.map((item, index) => index === pageIndex ? { ...item, elements } : item);
  return { ...deck, slides };
}

// Two different headings occupying the same slot can be stacked on an empty
// background. Leave artwork, intentional overlays and crowded grids to the reviewer.
function separateHeadings(deck: PresentationDeck, conflict: ReturnType<typeof presentationCollisions>[number]) {
  const slide = deck.slides[conflict.page - 1];
  const elements = slide.elements;
  if (!elements || slide.chart || conflict.kind !== "overlap") return false;
  const first = elements[conflict.element - 1], next = elements[conflict.other - 1];
  if (first.x !== next.x || first.y !== next.y || first.width !== next.width || first.text === next.text
      || Math.min(first.fontSize ?? 28, next.fontSize ?? 28) < 32
      || (first.opacity ?? 1) !== 1 || (next.opacity ?? 1) !== 1) return false;
  // The renderer top-aligns at 1.35em. Reclaim spare frame height only for
  // short single lines with generous width, then re-measure the candidate.
  const height = (e: typeof first) => e.text && !/[\r\n\t]/.test(e.text) && e.text.length * (e.fontSize ?? 28) * 1.15 <= e.width
    ? Math.min(e.height, Math.ceil((e.fontSize ?? 28) * 1.45)) : e.height;
  const firstHeight = height(first), nextHeight = height(next);
  const y = first.y + firstHeight + 12;
  if (y + nextHeight > 680 || elements.some(e => e !== first && e !== next
      && e.x < next.x + next.width && e.x + e.width > next.x
      && e.y < y + nextHeight + 8 && e.y + e.height > next.y)) return false;
  first.height = firstHeight;
  next.height = nextHeight;
  next.y = y;
  return true;
}

/** One durable object owns a presentation's versions, cancellation fence and watchdog. */
export class AgentPresentationTaskService {
  constructor(private readonly storage: PresentationStorage, private readonly renderer: PresentationRenderer,
    private readonly attachments: PresentationAttachmentPort, private readonly exclusive: Exclusive = callback => callback(),
    private readonly assets?: PresentationAssetPort) {}

  async start(input: { id: string; userId: number; conversationId: number; deck: unknown }): Promise<void> {
    await this.atomic(async task => {
      const existing = await task.storage.get<PresentationJob>("job");
      if (existing) {
        if (existing.userId !== input.userId || existing.conversationId !== input.conversationId) throw new PresentationError(404, "PPT 不存在");
        const version = await task.version(existing.version);
        if (version.status === "queued") await task.storage.setAlarm(Date.now() + 1);
        return;
      }
      const deck = parsePresentationDeck(input.deck);
      // Persist the alarm first: an interrupted initial write can safely be retried.
      await task.storage.setAlarm(Date.now() + 100);
      await task.storage.put("version:1", { version: 1, attempt: 1, status: "queued", deck, createdAt: new Date().toISOString() } satisfies PresentationVersion);
      await task.storage.put("job", { id: input.id, userId: input.userId, conversationId: input.conversationId, version: 1 } satisfies PresentationJob);
    });
  }

  async view(userId: number, selected?: number): Promise<PresentationView> {
    const job = await this.owned(userId);
    const row = await this.version(selected ?? job.version);
    const history = await Promise.all(Array.from({ length: job.version }, async (_, index) => {
      const row = await this.version(index + 1);
      return { version: row.version, status: row.status };
    }));
    const { files: ids, attempt: _attempt, ...data } = row;
    let files: PresentationView["files"];
    if (ids) {
      const all = [ids.pptx, ids.source, ...ids.previews];
      const refs = [];
      for (let start = 0; start < all.length; start += 5) refs.push(...await this.attachments.resolveOwned(userId, all.slice(start, start + 5)));
      files = { pptx: refs[0]!, source: refs[1]!, previews: refs.slice(2) };
    }
    let assets: PresentationView["assets"];
    try { assets = await this.assets?.references?.(userId, row.deck); }
    catch (error) {
      // A missing source must not hide the durable failure or prevent replacement in the editor.
      if (!(error instanceof PresentationError) || ![400, 404].includes(error.status)) throw error;
      assets = [];
    }
    return { ...data, assets, id: job.id, conversationId: job.conversationId, currentVersion: job.version, history, files };
  }

  /** The reviewer may inspect only the current completed version in its originating conversation. */
  async reviewPages(userId: number, conversationId: number, version: number): Promise<string[]> {
    const job = await this.owned(userId);
    if (job.conversationId !== conversationId) throw new PresentationError(404, "PPT 不存在");
    if (version !== job.version) throw new PresentationError(409, "PPT 版本已更新");
    const row = await this.version(version);
    if (row.status !== "completed") throw new PresentationError(409, "PPT 版本未完成");
    if (!this.renderer.reviewPages) throw new PresentationError(503, "PPT 审稿暂不可用");
    const pages = await this.renderer.reviewPages(row.deck, await this.assets?.load(userId, row.deck) ?? []);
    if (pages.length !== row.deck.slides.length || (await this.owned(userId)).version !== version)
      throw new PresentationError(409, "PPT 版本已更新或审稿图不完整");
    return pages;
  }

  /** Transient on-demand PNG previews for server-side PDF export; never persisted to attachment storage. */
  async renderPreviews(userId: number, selected?: number): Promise<string[]> {
    const job = await this.owned(userId);
    const row = await this.version(selected ?? job.version);
    if (row.status !== "completed") throw new PresentationError(409, "PPT 版本未完成或预览不完整");
    const assets = await this.assets?.load(job.userId, row.deck) ?? [];
    const output = await this.renderer.render(row.deck, assets, { includePreviews: true });
    if (output.previews.length !== row.deck.slides.length) throw new PresentationError(409, "PPT 版本未完成或预览不完整");
    return output.previews.map(png => {
      let binary = "";
      for (let offset = 0; offset < png.length; offset += 8192) {
        binary += String.fromCharCode(...png.subarray(offset, offset + 8192));
      }
      return btoa(binary);
    });
  }

  async mutate(userId: number, action: string, input: Record<string, unknown>): Promise<void> {
    await this.atomic(async task => {
      const job = await task.owned(userId);
      const row = await task.version(job.version);
      const key = typeof input.requestId === "string" && /^[a-zA-Z0-9_-]{8,100}$/.test(input.requestId) ? input.requestId : null;
      if (!key) throw new PresentationError(400, "PPT 操作缺少请求标识");
      const receiptKey = `request:${key}`;
      const fingerprint = JSON.stringify({ action, input });
      const prior = await task.storage.get<string>(receiptKey);
      if (prior) {
        if (prior !== fingerprint) throw new PresentationError(409, "请求标识已被其他操作使用");
        return;
      }
      if (input.expectedVersion !== job.version) throw new PresentationError(409, "PPT 版本已更新，请刷新后操作");
      if (action === "cancel") {
        if (ACTIVE.has(row.status)) {
          await task.storage.put(`version:${row.version}`, { ...row, status: "cancelled" });
          await task.storage.deleteAlarm();
        }
      } else if (action === "retry") {
        if (!["failed", "cancelled"].includes(row.status)) throw new PresentationError(409, "只有失败或取消的 PPT 可以重试");
        if (row.attempt >= 5) throw new PresentationError(429, "此版本重试次数已达上限，请修改页面后生成新版本");
        await task.storage.setAlarm(Date.now() + 100);
        await task.storage.put(`version:${row.version}`, { ...row, attempt: row.attempt + 1, status: "queued", error: undefined });
      } else if (action === "revise") {
        if (ACTIVE.has(row.status)) throw new PresentationError(409, "请等待当前 PPT 完成或取消后修改");
        if (job.version >= 20) throw new PresentationError(400, "此 PPT 已达到 20 个版本，请新建演示文稿");
        const page = input.slideIndex;
        if (typeof page !== "number" || !Number.isInteger(page) || page < 0 || page >= row.deck.slides.length) throw new PresentationError(400, "PPT 页码无效");
        const slides = row.deck.slides.map((slide, index) => index === page ? input.slide : slide);
        const deck = directPresentation({ ...row.deck, slides });
        const version = job.version + 1;
        await task.storage.setAlarm(Date.now() + 100);
        await task.storage.put(`version:${version}`, { version, attempt: 1, status: "queued", deck, createdAt: new Date().toISOString() } satisfies PresentationVersion);
        await task.storage.put("job", { ...job, version });
      } else throw new PresentationError(404, "PPT 操作不存在");
      await task.storage.put(receiptKey, fingerprint);
    });
  }

  async alarm(): Promise<void> {
    const claim = await this.atomic(async task => {
      const job = await task.storage.get<PresentationJob>("job");
      if (!job) return null;
      const row = await task.version(job.version);
      if (!ACTIVE.has(row.status)) { await task.storage.deleteAlarm(); return null; }
      if (row.status !== "queued") {
        await task.storage.put(`version:${row.version}`, { ...row, status: "failed", error: "PPT 任务执行中断，请手动重试" });
        await task.storage.deleteAlarm();
        return null;
      }
      await task.storage.setAlarm(Date.now() + 6 * 60_000);
      await task.storage.put(`version:${row.version}`, { ...row, status: "rendering" });
      return { job, row };
    });
    if (!claim) return;
    const { job, row } = claim;
    const update = (changes: Partial<PresentationVersion>) => this.atomic(async task => {
      const latest = await task.version(row.version);
      if (latest.attempt !== row.attempt || !ACTIVE.has(latest.status)) return false;
      await task.storage.put(`version:${row.version}`, { ...latest, ...changes });
      if (changes.status && !ACTIVE.has(changes.status)) await task.storage.deleteAlarm();
      return true;
    });
    let phase = "assets";
    try {
      let deck = row.deck;
      const assets = await this.assets?.load(job.userId, deck) ?? [];
      phase = "render";
      const repaired = new Set<string>();
      let output;
      while (true) {
        try {
          output = await this.renderer.render(deck, assets);
          break;
        } catch (error) {
          const nextDeck = error instanceof PresentationError && error.status === 422
            ? repairSmallTextFit(deck, error.message, repaired)
            : null;
          if (!nextDeck || !await update({})) throw error;
          deck = nextDeck;
        }
      }
      // A single speculative pass on initial drafts. Revisions retain explicit user edits.
      const changed = new Set<number>();
      const issues = output.visualIssues ?? [];
      let conflicts = presentationCollisions(deck);
      if (row.version === 1 && (conflicts.length || issues.some(issue => issue.color || issue.fontSize)) && await update({})) {
        const candidate = structuredClone(deck);
        for (const conflict of conflicts) {
          if (separateHeadings(candidate, conflict)) changed.add(conflict.page);
        }
        for (const issue of issues) {
          const slide = candidate.slides[issue.page];
          const text = slide?.elements?.[issue.element];
          if (slide?.layout !== "canvas" || slide.chart || text?.type !== "text" || (!issue.color && !issue.fontSize)) continue;
          if (issue.color) text.color = issue.color;
          if (issue.fontSize && (text.fontSize ?? 28) < issue.fontSize) text.fontSize = issue.fontSize;
          changed.add(issue.page + 1);
        }
        if (changed.size) {
          const retry = await this.renderer.render(candidate, assets).catch(error => {
            if (!(error instanceof PresentationError) || ![422,502].includes(error.status)) throw error;
            console.warn("presentation_visual_retry_failed", {status:error.status});
            return null;
          });
          const remaining = retry?.visualIssues;
          const after = presentationCollisions(candidate);
          const noNewConflicts = after.every(c => conflicts.some(old => old.page === c.page
            && old.element === c.element && old.other === c.other && old.kind === c.kind));
          if (retry && remaining && noNewConflicts && remaining.length + after.length < issues.length + conflicts.length && remaining.every(r =>
            issues.some(old => old.page === r.page && old.element === r.element && old.contrast <= r.contrast))) {
            output = retry;
            deck = candidate;
            conflicts = after;
          } else changed.clear();
        }
      }
      const visualReview = output.visualIssues || conflicts.length ? {
        changed: [...changed], remaining: [...new Set((output.visualIssues ?? []).map(item => item.page + 1))],
        ...(conflicts.length ? { collisions: conflicts.map(c => c.page) } : {}),
      } : undefined;
      if (!await update({ status: "uploading" })) return;
      phase = "saving";
      const upload = async (name: string, type: string, bytes: Uint8Array) => {
        const result = await this.attachments.upload(job.userId, { name, type, bytes, size: bytes.length });
        return result.id;
      };
      const prefix = `presentation-${job.id}-v${row.version}`;
      const pptx = await upload(`${prefix}.pptx`, MIME, output.pptx);
      if (!await update({})) return;
      const source = await upload(`${prefix}.json`, "application/json", output.source);
      await update({ status: "completed", ...(visualReview ? { visualReview } : {}), ...(deck !== row.deck ? { deck } : {}), files: { pptx, source, previews: [] }, error: undefined });
    } catch (error) {
      const message = error instanceof PresentationError
        ? error.message
        : phase === "assets" ? "PPT_ASSET_LOAD_FAILED: 图片读取失败，请重试或替换图片"
          : phase === "render" ? "PPT_RENDER_FAILED: 页面渲染失败，请重试"
          : "PPT_SAVE_FAILED: 文件保存失败，请重试";
      await update({ status: "failed", error: message });
    }
  }

  private async owned(userId: number): Promise<PresentationJob> {
    const job = await this.storage.get<PresentationJob>("job");
    if (!job || job.userId !== userId) throw new PresentationError(404, "PPT 不存在");
    return job;
  }
  private atomic<T>(callback: (task: AgentPresentationTaskService) => Promise<T>): Promise<T> {
    return this.exclusive(() => this.storage.transaction
      ? this.storage.transaction(storage => callback(new AgentPresentationTaskService(storage, this.renderer, this.attachments)))
      : callback(this));
  }
  private async version(version: number): Promise<PresentationVersion> {
    if (!Number.isInteger(version) || version < 1) throw new PresentationError(400, "PPT 版本无效");
    const row = await this.storage.get<PresentationVersion>(`version:${version}`);
    if (!row) throw new PresentationError(404, "PPT 版本不存在");
    return row;
  }
}
