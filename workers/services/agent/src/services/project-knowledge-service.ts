import type { AgentImageMediaPort } from "../interfaces/agent-image-media-port.js";
import type {
  ProjectDocumentMutationOutcome,
  ProjectDocumentState,
  ProjectKnowledgeDocDetail,
  ProjectKnowledgeDocSummary,
  ProjectKnowledgeDocVersion,
  ProjectKnowledgeFile,
  ProjectKnowledgeGallery,
  ProjectKnowledgeRepository,
  ProjectKnowledgeSummary,
} from "../interfaces/project-knowledge-repository.js";

export interface ProjectReferencedAsset {
  assetId: number;
  label: string;
  title: string;
  url: string;
  contentType: string;
  width: number | null;
  height: number | null;
}

const MAX_REFERENCED_ASSETS = 24;
const MAX_RANGE_SPAN = 8;

export function normalizeProjectDocumentPath(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().replace(/\\/g, "/");
  if (!trimmed || trimmed.length > 160 || /[\x00-\x1f]/.test(trimmed)) return null;
  const segments = trimmed.split("/").map((segment) => segment.trim());
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) return null;
  const normalized = segments.join("/");
  return normalized.length <= 160 ? normalized : null;
}

function splitMarkdownTableRow(line: string): string[] | null {
  const trimmed = line.trim();
  if (!trimmed.includes("|")) return null;
  const stripped = trimmed.replace(/^\|/, "").replace(/\|$/, "");
  const cells = stripped.split("|").map((cell) => cell.trim());
  return cells.length >= 2 ? cells : null;
}

function isTableSeparatorRow(cells: string[]): boolean {
  return cells.every((cell) => /^:?-{2,}:?$/.test(cell));
}

function parseAssetNumbersFromCell(cell: string): number[] {
  const ids: number[] = [];
  const rangeRegex = /\b(\d{1,9})\s*[—–~-]\s*(\d{1,9})\b/g;
  let match: RegExpExecArray | null;
  const consumedRanges: Array<[number, number]> = [];
  while ((match = rangeRegex.exec(cell)) !== null) {
    const start = Number(match[1]);
    const end = Number(match[2]);
    consumedRanges.push([match.index, match.index + match[0].length]);
    if (Number.isSafeInteger(start) && Number.isSafeInteger(end) && start > 0 && end >= start && end - start <= MAX_RANGE_SPAN) {
      for (let id = start; id <= end; id++) ids.push(id);
    }
  }
  const singleRegex = /\b(\d{1,9})\b/g;
  while ((match = singleRegex.exec(cell)) !== null) {
    const idx = match.index;
    if (consumedRanges.some(([from, to]) => idx >= from && idx < to)) continue;
    const value = Number(match[1]);
    if (Number.isSafeInteger(value) && value > 0) ids.push(value);
  }
  return ids;
}

/**
 * Extracts referenced media asset IDs (never attachment IDs) from project Markdown tables and prose.
 */
export function extractReferencedAssetMentions(markdown: string): Array<{ assetId: number; label: string }> {
  if (!markdown) return [];
  const mentions = new Map<number, string>();
  const lines = markdown.split(/\r?\n/);

  for (let i = 0; i < lines.length - 1 && mentions.size < MAX_REFERENCED_ASSETS; i++) {
    const headers = splitMarkdownTableRow(lines[i]);
    const sep = splitMarkdownTableRow(lines[i + 1]);
    if (!headers || !sep || headers.length !== sep.length || !isTableSeparatorRow(sep)) continue;

    const assetCols: number[] = [];
    headers.forEach((header, colIdx) => {
      const cleanHeader = header.replace(/[*_`~]/g, "").trim();
      if (/附件|attachment/i.test(cleanHeader)) return;
      if (/(?:素材\s*(?:id|编号|号)?|asset[_\s-]*id)/i.test(cleanHeader)) {
        assetCols.push(colIdx);
      }
    });

    if (assetCols.length > 0) {
      let rowIdx = i + 2;
      while (rowIdx < lines.length && mentions.size < MAX_REFERENCED_ASSETS) {
        const row = splitMarkdownTableRow(lines[rowIdx]);
        if (!row) break;
        const labelParts = row
          .filter((cell, colIdx) => {
            if (assetCols.includes(colIdx)) return false;
            const cleanCell = cell.replace(/[*_`~]/g, "").trim();
            if (!cleanCell || cleanCell === "—" || cleanCell === "-" || /^[✅❌🟡🟢🔴🔒]+$/.test(cleanCell)) return false;
            return true;
          })
          .slice(0, 2)
          .map((cell) => cell.replace(/[*_`~]/g, "").trim());
        const rowLabel = labelParts.join(" · ");

        for (const colIdx of assetCols) {
          if (colIdx >= row.length) continue;
          for (const id of parseAssetNumbersFromCell(row[colIdx])) {
            if (mentions.size >= MAX_REFERENCED_ASSETS) break;
            if (!mentions.has(id)) mentions.set(id, rowLabel);
          }
        }
        rowIdx++;
      }
      i = rowIdx - 1;
    }
  }

  const inlineRegex = /(?<!附件)(?:asset[_\s-]*id\s*[=:：#]?\s*|素材\s*(?:ID|编号|号)\s*[=:：#]?\s*|素材\s*[#]?\s*)(\d{1,9})\b/gi;
  let match: RegExpExecArray | null;
  while ((match = inlineRegex.exec(markdown)) !== null && mentions.size < MAX_REFERENCED_ASSETS) {
    const id = Number(match[1]);
    if (Number.isSafeInteger(id) && id > 0 && !mentions.has(id)) {
      mentions.set(id, "");
    }
  }

  return Array.from(mentions.entries()).map(([assetId, label]) => ({ assetId, label }));
}

export class ProjectKnowledgeService {
  constructor(
    private readonly repository: ProjectKnowledgeRepository,
    private readonly media?: Pick<AgentImageMediaPort, "findOwned">,
  ) {}

  async overview(userId: number, projectId: number): Promise<{
    project: ProjectKnowledgeSummary;
    documents: ProjectKnowledgeDocSummary[];
    files: ProjectKnowledgeFile[];
    galleries: ProjectKnowledgeGallery[];
  } | null> {
    const project = await this.repository.findOwnedProject(userId, projectId);
    if (!project) return null;
    const [documents, files, galleries] = await Promise.all([
      this.repository.listLatestDocuments(projectId),
      this.repository.listProjectFiles(userId, projectId),
      this.repository.listProjectGalleries(userId, projectId),
    ]);
    return { project, documents, files, galleries };
  }

  async readDocument(
    userId: number,
    projectId: number,
    path: string,
    version?: number,
  ): Promise<{
    project: ProjectKnowledgeSummary;
    document: ProjectKnowledgeDocDetail;
    versions: ProjectKnowledgeDocVersion[];
    referencedAssets: ProjectReferencedAsset[];
  } | null | "project_not_found"> {
    const project = await this.repository.findOwnedProject(userId, projectId);
    if (!project) return "project_not_found";
    const [document, versions] = await Promise.all([
      this.repository.readDocument(projectId, path, version),
      this.repository.listDocumentVersions(projectId, path),
    ]);
    if (!document) return null;
    const referencedAssets = await this.resolveReferencedAssets(userId, document.content);
    return { project, document, versions, referencedAssets };
  }

  async saveDocument(input: {
    userId: number;
    projectId: number;
    path: string;
    expectedVersion: number;
    content: string;
    state?: ProjectDocumentState;
    conversationId?: number;
    requestId: string;
  }): Promise<ProjectDocumentMutationOutcome> {
    return this.repository.saveDocumentRevision({
      userId: input.userId,
      projectId: input.projectId,
      path: input.path,
      expectedVersion: input.expectedVersion,
      content: input.content,
      state: input.state === "confirmed" ? "confirmed" : "proposal",
      conversationId: input.conversationId ?? 0,
      requestId: input.requestId,
    });
  }

  async reviewDocument(input: {
    userId: number;
    projectId: number;
    path: string;
    expectedVersion: number;
    state: ProjectDocumentState;
    conversationId?: number;
    requestId: string;
  }): Promise<ProjectDocumentMutationOutcome> {
    return this.repository.reviewDocumentRevision({
      userId: input.userId,
      projectId: input.projectId,
      path: input.path,
      expectedVersion: input.expectedVersion,
      state: input.state,
      conversationId: input.conversationId ?? 0,
      requestId: input.requestId,
    });
  }

  private async resolveReferencedAssets(userId: number, content: string): Promise<ProjectReferencedAsset[]> {
    if (!this.media) return [];
    const mentions = extractReferencedAssetMentions(content);
    if (mentions.length === 0) return [];

    const resolved: ProjectReferencedAsset[] = [];
    const batchSize = 6;
    for (let i = 0; i < mentions.length; i += batchSize) {
      const chunk = mentions.slice(i, i + batchSize);
      const chunkResults = await Promise.all(
        chunk.map(async (mention) => {
          try {
            const asset = await this.media!.findOwned(userId, mention.assetId);
            if (!asset) return null;
            return {
              assetId: asset.id,
              label: mention.label,
              title: asset.originalName || `#${asset.id}`,
              url: asset.publicUrl || asset.url,
              contentType: asset.contentType,
              width: asset.width,
              height: asset.height,
            };
          } catch {
            return null;
          }
        }),
      );
      for (const item of chunkResults) {
        if (item) resolved.push(item);
      }
    }
    return resolved;
  }
}
