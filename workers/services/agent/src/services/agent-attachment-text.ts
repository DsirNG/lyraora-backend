/**
 * Server-side text extraction for uploaded document attachments.
 *
 * Model providers parse `input_file` blocks on their own terms: Word text boxes, multi-column
 * layouts and tables are frequently lost, and Chat Completions has no document block at all.
 * The model then "references" a template it never saw. Extracting the text here makes what the
 * model receives deterministic, provider-independent and auditable.
 */

const MAX_ENTRY_BYTES = 16 * 1024 * 1024;
const MAX_EXTRACTED_CHARS = 200_000;

const PLAIN_TEXT_EXTENSIONS = new Set([
  "txt", "md", "json", "html", "xml", "csv", "tsv", "java", "js", "jsx", "ts", "tsx", "py", "css",
]);
const ZIP_EXTENSIONS = new Set(["docx", "pptx", "xlsx", "odt"]);

export type AttachmentTextFailure = "unsupported_format" | "corrupt_document" | "no_text";

export interface AttachmentTextResult {
  text: string;
  /** Characters produced before any model budget is applied. */
  chars: number;
}

export class AttachmentTextError extends Error {
  constructor(readonly reason: AttachmentTextFailure) {
    super(reason);
    this.name = "AttachmentTextError";
  }
}

export function attachmentExtension(name: string): string {
  const match = /\.([a-z0-9]+)$/i.exec(name.trim());
  return match ? match[1].toLowerCase() : "";
}

/** Whether this worker can turn the attachment into text without the model provider. */
export function canExtractAttachmentText(name: string, contentType: string): boolean {
  if (contentType.toLowerCase().startsWith("image/")) return false;
  const extension = attachmentExtension(name);
  return PLAIN_TEXT_EXTENSIONS.has(extension) || ZIP_EXTENSIONS.has(extension);
}

export async function extractAttachmentText(name: string, contentType: string, bytes: Uint8Array, maxChars = MAX_EXTRACTED_CHARS): Promise<AttachmentTextResult> {
  if (!canExtractAttachmentText(name, contentType)) throw new AttachmentTextError("unsupported_format");
  const extension = attachmentExtension(name);
  let text: string;
  if (PLAIN_TEXT_EXTENSIONS.has(extension)) {
    text = decodePlainText(bytes);
  } else {
    let entries: Map<string, Uint8Array>;
    try {
      entries = await readZipEntries(bytes, (entry) => wantedEntry(extension, entry));
    } catch {
      throw new AttachmentTextError("corrupt_document");
    }
    const xml = (entry: string) => {
      const value = entries.get(entry);
      return value ? new TextDecoder().decode(value) : "";
    };
    if (extension === "docx") text = docxText(entries, xml);
    else if (extension === "pptx") text = pptxText(entries, xml);
    else if (extension === "xlsx") text = xlsxText(entries, xml);
    else text = odtText(xml("content.xml"));
  }
  const normalized = normalizeText(text);
  if (!normalized) throw new AttachmentTextError("no_text");
  const end = /[\uD800-\uDBFF]/.test(normalized.charAt(maxChars - 1)) ? maxChars - 1 : maxChars;
  return { text: normalized.slice(0, end), chars: normalized.length };
}

function wantedEntry(extension: string, entry: string): boolean {
  if (extension === "docx") return /^word\/(document|header\d*|footer\d*)\.xml$/.test(entry);
  if (extension === "pptx") return /^ppt\/slides\/slide\d+\.xml$/.test(entry);
  if (extension === "xlsx") {
    return entry === "xl/workbook.xml" || entry === "xl/_rels/workbook.xml.rels"
      || entry === "xl/sharedStrings.xml" || /^xl\/worksheets\/[^/]+\.xml$/.test(entry);
  }
  return entry === "content.xml";
}

function decodePlainText(bytes: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    // Chinese Windows tools still save GBK text; fall back before replacing bytes.
    try { return new TextDecoder("gb18030", { fatal: true }).decode(bytes); } catch { /* fall through */ }
    return new TextDecoder("utf-8").decode(bytes);
  }
}

function normalizeText(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t\u00a0]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// ---------------------------------------------------------------------------
// Office Open XML / ODF

/**
 * Word body text including text boxes (`w:txbxContent`), tables, headers and footers.
 *
 * Text boxes are wrapped in `[文本框]` markers: resume and report templates put whole sidebars
 * (contact info, self-evaluation, skills) in floating boxes, and the model needs to see that
 * structure to follow the template. VML fallbacks duplicate every DrawingML box, so they are removed.
 */
function docxText(entries: Map<string, Uint8Array>, xml: (entry: string) => string): string {
  const parts: string[] = [];
  const sections = (pattern: RegExp) => [...entries.keys()].filter((entry) => pattern.test(entry)).sort(naturalOrder);
  for (const header of sections(/^word\/header\d*\.xml$/)) {
    const text = wordXmlText(xml(header)).trim();
    if (text) parts.push(`[页眉]\n${text}`);
  }
  parts.push(wordXmlText(xml("word/document.xml")));
  for (const footer of sections(/^word\/footer\d*\.xml$/)) {
    const text = wordXmlText(xml(footer)).trim();
    if (text) parts.push(`[页脚]\n${text}`);
  }
  return parts.join("\n\n");
}

function wordXmlText(source: string): string {
  const xml = removeElements(source, "mc:Fallback");
  const out: string[] = [];
  let cellDepth = 0;
  const token = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:tab\/>|<w:br\b[^>]*\/>|<w:cr\/>|<\/w:p>|<w:tc(?:\s[^>]*)?>|<\/w:tc>|<\/w:tr>|<w:txbxContent\b[^>]*>|<\/w:txbxContent>/g;
  let size = 0;
  for (const match of xml.matchAll(token)) {
    const value = match[0];
    let piece: string;
    if (match[1] !== undefined) piece = decodeXml(match[1]);
    else if (value === "<w:tab/>") piece = "\t";
    else if (value.startsWith("<w:br") || value === "<w:cr/>") piece = "\n";
    else if (value === "</w:p>") piece = cellDepth > 0 ? " " : "\n";
    else if (value.startsWith("<w:tc")) { cellDepth++; piece = ""; }
    else if (value === "</w:tc>") { cellDepth = Math.max(0, cellDepth - 1); piece = " | "; }
    else if (value === "</w:tr>") piece = "\n";
    else if (value.startsWith("<w:txbxContent")) piece = "\n[文本框]\n";
    else piece = "\n[/文本框]\n";
    out.push(piece);
    size += piece.length;
    if (size > MAX_EXTRACTED_CHARS) break;
  }
  return out.join("")
    .replace(/ +\| \n/g, "\n")
    .replace(/ +\| /g, " | ")
    .replace(/\[文本框\]\s*\[\/文本框\]/g, "")
    .replace(/\n+\[\/文本框\]/g, "\n[/文本框]");
}

function pptxText(entries: Map<string, Uint8Array>, xml: (entry: string) => string): string {
  const slides = [...entries.keys()].filter((entry) => /^ppt\/slides\/slide\d+\.xml$/.test(entry)).sort(naturalOrder);
  return slides.map((slide, index) => {
    const body = xml(slide).replace(/<a:br\b[^>]*\/>/g, "\n").replace(/<\/a:p>/g, "\n");
    const text = [...body.matchAll(/<a:t(?:\s[^>]*)?>([\s\S]*?)<\/a:t>|\n/g)]
      .map((match) => match[1] === undefined ? "\n" : decodeXml(match[1])).join("");
    return `[第${index + 1}页]\n${text.trim()}`;
  }).join("\n\n");
}

function xlsxText(entries: Map<string, Uint8Array>, xml: (entry: string) => string): string {
  const shared = [...xml("xl/sharedStrings.xml").matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)]
    .map((match) => [...match[1].matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map((t) => decodeXml(t[1])).join(""));
  const targets = new Map<string, string>();
  for (const match of xml("xl/_rels/workbook.xml.rels").matchAll(/<Relationship\b([^>]*)\/?>/g)) {
    const attributes = xmlAttributes(match[1]);
    if (attributes.Id && attributes.Target) {
      const target = attributes.Target.replace(/^\/?xl\//, "").replace(/^\//, "");
      targets.set(attributes.Id, `xl/${target}`);
    }
  }
  const sheets = [...xml("xl/workbook.xml").matchAll(/<sheet\b([^>]*)\/?>/g)].map((match) => {
    const attributes = xmlAttributes(match[1]);
    return { name: attributes.name ?? "Sheet", path: targets.get(attributes["r:id"] ?? "") ?? "" };
  }).filter((sheet) => entries.has(sheet.path));
  if (sheets.length === 0) {
    for (const path of [...entries.keys()].filter((entry) => entry.startsWith("xl/worksheets/")).sort(naturalOrder)) {
      sheets.push({ name: path.split("/").at(-1)!.replace(/\.xml$/, ""), path });
    }
  }
  const out: string[] = [];
  let size = 0;
  for (const sheet of sheets) {
    const rows: string[] = [];
    for (const row of xml(sheet.path).matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
      const cells: string[] = [];
      for (const cell of row[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const attributes = xmlAttributes(cell[1]);
        const body = cell[2] ?? "";
        const column = columnIndex(attributes.r);
        let value = "";
        if (attributes.t === "s") value = shared[Number(/<v>([\s\S]*?)<\/v>/.exec(body)?.[1])] ?? "";
        else if (attributes.t === "inlineStr") value = [...body.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map((t) => decodeXml(t[1])).join("");
        else value = decodeXml(/<v>([\s\S]*?)<\/v>/.exec(body)?.[1] ?? "");
        while (column !== null && cells.length < column && column - cells.length < 64) cells.push("");
        cells.push(value.replace(/\s+/g, " ").trim());
      }
      const line = cells.join("\t").replace(/\t+$/, "");
      if (line.trim()) rows.push(line);
      size += line.length;
      if (size > MAX_EXTRACTED_CHARS) break;
    }
    out.push(`[工作表：${sheet.name}]\n${rows.join("\n")}`);
    if (size > MAX_EXTRACTED_CHARS) break;
  }
  return out.join("\n\n");
}

function odtText(xml: string): string {
  const body = xml
    .replace(/<text:tab\/>/g, "\t")
    .replace(/<text:line-break\/>/g, "\n")
    .replace(/<text:s(?:\s+text:c="(\d+)")?\/>/g, (_match, count) => " ".repeat(Math.min(Number(count ?? 1), 32)))
    .replace(/<\/text:(?:p|h)>/g, "\n")
    .replace(/<[^>]+>/g, "");
  return decodeXml(body);
}

function columnIndex(reference: string | undefined): number | null {
  const letters = /^([A-Z]+)\d+$/i.exec(reference ?? "")?.[1]?.toUpperCase();
  if (!letters) return null;
  let index = 0;
  for (const letter of letters) index = index * 26 + (letter.charCodeAt(0) - 64);
  return index - 1;
}

function xmlAttributes(source: string): Record<string, string> {
  const attributes: Record<string, string> = {};
  for (const match of source.matchAll(/([\w:.-]+)\s*=\s*("([^"]*)"|'([^']*)')/g)) {
    attributes[match[1]] = decodeXml(match[3] ?? match[4] ?? "");
  }
  return attributes;
}

/** Removes every `<tag>…</tag>` subtree, honouring nesting of the same tag. */
function removeElements(xml: string, tag: string): string {
  const pattern = new RegExp(`<${tag}\\b[^>]*?(/?)>|</${tag}>`, "g");
  let depth = 0;
  let start = 0;
  let cursor = 0;
  const out: string[] = [];
  for (const match of xml.matchAll(pattern)) {
    const index = match.index!;
    if (match[0].startsWith("</")) {
      if (depth === 0) continue;
      depth--;
      if (depth === 0) cursor = index + match[0].length;
    } else if (match[1] === "/") {
      if (depth === 0) { out.push(xml.slice(cursor, index)); cursor = index + match[0].length; }
    } else {
      if (depth === 0) { start = index; out.push(xml.slice(cursor, start)); }
      depth++;
    }
  }
  if (depth === 0) out.push(xml.slice(cursor));
  return out.join("");
}

function decodeXml(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#\d+|lt|gt|amp|quot|apos);/gi, (entity, body: string) => {
    const lower = body.toLowerCase();
    if (lower === "lt") return "<";
    if (lower === "gt") return ">";
    if (lower === "amp") return "&";
    if (lower === "quot") return "\"";
    if (lower === "apos") return "'";
    const code = lower.startsWith("#x") ? parseInt(lower.slice(2), 16) : parseInt(lower.slice(1), 10);
    return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity;
  });
}

function naturalOrder(left: string, right: string): number {
  const number = (value: string) => Number(/(\d+)\.xml$/.exec(value)?.[1] ?? 0);
  return number(left) - number(right) || left.localeCompare(right);
}

// ---------------------------------------------------------------------------
// Minimal bounded ZIP reader (stored + deflate). Workers have no filesystem or zlib binding,
// but they do implement DecompressionStream("deflate-raw").

export async function readZipEntries(bytes: Uint8Array, wanted: (name: string) => boolean, remaining = Number.POSITIVE_INFINITY): Promise<Map<string, Uint8Array>> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  for (let offset = bytes.byteLength - 22; offset >= Math.max(0, bytes.byteLength - 65_557); offset--) {
    if (view.getUint32(offset, true) === 0x06054b50) { eocd = offset; break; }
  }
  if (eocd < 0) throw new Error("zip: missing end of central directory");
  const count = view.getUint16(eocd + 10, true);
  let pointer = view.getUint32(eocd + 16, true);
  if (pointer === 0xffffffff || pointer >= bytes.byteLength) throw new Error("zip: unsupported central directory");
  const decoder = new TextDecoder();
  const entries = new Map<string, Uint8Array>();
  for (let index = 0; index < count; index++) {
    if (pointer + 46 > bytes.byteLength || view.getUint32(pointer, true) !== 0x02014b50) throw new Error("zip: bad central header");
    const flags = view.getUint16(pointer + 8, true);
    const method = view.getUint16(pointer + 10, true);
    const compressedSize = view.getUint32(pointer + 20, true);
    const size = view.getUint32(pointer + 24, true);
    const nameLength = view.getUint16(pointer + 28, true);
    const extraLength = view.getUint16(pointer + 30, true);
    const commentLength = view.getUint16(pointer + 32, true);
    const localOffset = view.getUint32(pointer + 42, true);
    const name = decoder.decode(bytes.subarray(pointer + 46, pointer + 46 + nameLength));
    pointer += 46 + nameLength + extraLength + commentLength;
    if (!wanted(name) || (flags & 1) === 1) continue;
    if (size > MAX_ENTRY_BYTES || localOffset + 30 > bytes.byteLength
      || view.getUint32(localOffset, true) !== 0x04034b50) throw new Error("zip: bad local header");
    const dataStart = localOffset + 30 + view.getUint16(localOffset + 26, true) + view.getUint16(localOffset + 28, true);
    const data = bytes.subarray(dataStart, dataStart + compressedSize);
    if (data.byteLength !== compressedSize) throw new Error("zip: truncated entry");
    if (size > remaining) throw new Error("zip: content budget exceeded");
    if (method === 0) entries.set(name, data);
    else if (method === 8) entries.set(name, await inflateRaw(data, Math.min(remaining, MAX_ENTRY_BYTES)));
    else throw new Error("zip: unsupported compression");
    remaining -= entries.get(name)!.byteLength;
    if (remaining < 0) throw new Error("zip: content budget exceeded");
  }
  return entries;
}

async function inflateRaw(data: Uint8Array, limit: number): Promise<Uint8Array> {
  const stream = new DecompressionStream("deflate-raw");
  const writer = stream.writable.getWriter();
  const input = new Uint8Array(data.byteLength);
  input.set(data);
  const writing = writer.write(input).then(() => writer.close()).catch(() => {});
  const reader = stream.readable.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > limit) {
        await reader.cancel().catch(() => {});
        throw new Error("zip: entry too large");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  await writing;
  const output = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) { output.set(chunk, offset); offset += chunk.byteLength; }
  return output;
}
