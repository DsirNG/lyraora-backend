import type {
  PublicQuickLink,
  QuickLinkRecord,
  QuickLinkRepository,
} from "../interfaces/quick-links.js";

const MAX_LINKS = 200;
const MAX_TITLE = 80;
const MAX_DESCRIPTION = 240;
const MAX_CATEGORY = 40;
const MAX_URL = 2048;

interface NormalizedFields {
  title: string;
  url: string;
  description: string;
  category: string;
  iconUrl: string | null;
  sortOrder: number;
  enabled: boolean;
}

export class QuickLinksError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function normalizeUrl(raw: unknown, httpsOnly: boolean): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_URL) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  const allowedProtocols = httpsOnly ? ["https:"] : ["https:", "http:"];
  if (!allowedProtocols.includes(parsed.protocol)) return null;
  if (parsed.username || parsed.password) return null;
  if (!parsed.hostname) return null;
  return parsed.toString();
}

function normalizeFields(payload: Record<string, unknown>, existing?: QuickLinkRecord): NormalizedFields {
  const titleRaw = payload.title !== undefined ? payload.title : existing?.title;
  const title = typeof titleRaw === "string" ? titleRaw.trim() : "";
  if (!title || title.length > MAX_TITLE) {
    throw new QuickLinksError(400, "网站名称不能为空，且长度不能超过 80 个字符");
  }

  const urlRaw = payload.url !== undefined ? payload.url : existing?.url;
  const url = normalizeUrl(urlRaw, false);
  if (!url) {
    throw new QuickLinksError(400, "网站地址必须是有效的 HTTP 或 HTTPS 链接");
  }

  const descriptionRaw =
    payload.description !== undefined ? payload.description : existing?.description ?? "";
  if (typeof descriptionRaw !== "string") {
    throw new QuickLinksError(400, "网站描述格式不正确");
  }
  const description = descriptionRaw.trim();
  if (description.length > MAX_DESCRIPTION) {
    throw new QuickLinksError(400, "网站描述长度不能超过 240 个字符");
  }

  const categoryRaw = payload.category !== undefined ? payload.category : existing?.category ?? "";
  if (typeof categoryRaw !== "string") {
    throw new QuickLinksError(400, "分类名称格式不正确");
  }
  const category = categoryRaw.trim();
  if (category.length > MAX_CATEGORY) {
    throw new QuickLinksError(400, "分类名称长度不能超过 40 个字符");
  }

  let iconUrl: string | null = existing?.iconUrl ?? null;
  if (payload.iconUrl !== undefined) {
    if (payload.iconUrl === null || (typeof payload.iconUrl === "string" && !payload.iconUrl.trim())) {
      iconUrl = null;
    } else {
      const normalizedIcon = normalizeUrl(payload.iconUrl, true);
      if (!normalizedIcon) {
        throw new QuickLinksError(400, "图标地址必须是有效的 HTTPS 链接");
      }
      iconUrl = normalizedIcon;
    }
  }

  let sortOrder = existing?.sortOrder ?? 0;
  if (payload.sortOrder !== undefined) {
    const parsedOrder = Number(payload.sortOrder);
    if (!Number.isInteger(parsedOrder) || parsedOrder < -99999 || parsedOrder > 99999) {
      throw new QuickLinksError(400, "排序值必须是 -99999 到 99999 之间的整数");
    }
    sortOrder = parsedOrder;
  }

  let enabled = existing?.enabled ?? true;
  if (payload.enabled !== undefined) {
    if (typeof payload.enabled !== "boolean") {
      throw new QuickLinksError(400, "启用状态格式不正确");
    }
    enabled = payload.enabled;
  }

  return { title, url, description, category, iconUrl, sortOrder, enabled };
}

function toPublic(record: QuickLinkRecord): PublicQuickLink {
  return {
    id: record.id,
    title: record.title,
    url: record.url,
    description: record.description,
    category: record.category,
    iconUrl: record.iconUrl,
    sortOrder: record.sortOrder,
  };
}

export class QuickLinksService {
  constructor(
    private readonly repository: QuickLinkRepository,
    private readonly now: () => number = () => Date.now(),
  ) {}

  async listPublic(): Promise<{ records: PublicQuickLink[] }> {
    const records = await this.repository.listPublic();
    return { records: records.map(toPublic) };
  }

  async listAll(): Promise<{ records: QuickLinkRecord[] }> {
    const records = await this.repository.listAll();
    return { records };
  }

  async create(payload: Record<string, unknown>, actorId: number): Promise<QuickLinkRecord> {
    if ((await this.repository.count()) >= MAX_LINKS) {
      throw new QuickLinksError(409, "便捷网站数量已达上限（200 条）");
    }
    const fields = normalizeFields(payload);
    if (await this.repository.findByUrl(fields.url)) {
      throw new QuickLinksError(409, "该网站地址已存在，请勿重复添加");
    }
    const timestamp = this.now();
    const record: QuickLinkRecord = {
      id: crypto.randomUUID(),
      ...fields,
      createdBy: actorId,
      updatedBy: actorId,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    try {
      await this.repository.create(record);
    } catch (error) {
      if (String(error).toLowerCase().includes("unique")) {
        throw new QuickLinksError(409, "该网站地址已存在，请勿重复添加");
      }
      throw error;
    }
    return record;
  }

  async update(
    id: string,
    payload: Record<string, unknown>,
    actorId: number,
  ): Promise<QuickLinkRecord> {
    const existing = await this.repository.findById(id);
    if (!existing) {
      throw new QuickLinksError(404, "便捷网站记录不存在");
    }
    const fields = normalizeFields(payload, existing);
    const conflict = await this.repository.findByUrl(fields.url);
    if (conflict && conflict.id !== existing.id) {
      throw new QuickLinksError(409, "该网站地址已存在，请勿重复添加");
    }
    const updated: QuickLinkRecord = {
      ...existing,
      ...fields,
      updatedBy: actorId,
      updatedAt: this.now(),
    };
    let saved: boolean;
    try {
      saved = await this.repository.update(updated);
    } catch (error) {
      if (String(error).toLowerCase().includes("unique")) {
        throw new QuickLinksError(409, "该网站地址已存在，请勿重复添加");
      }
      throw error;
    }
    if (!saved) {
      throw new QuickLinksError(404, "便捷网站记录不存在");
    }
    return updated;
  }

  async remove(id: string): Promise<{ deleted: true; id: string }> {
    const removed = await this.repository.remove(id);
    if (!removed) {
      throw new QuickLinksError(404, "便捷网站记录不存在");
    }
    return { deleted: true, id };
  }
}
