import type { AgentAttachmentStorage } from "../interfaces/agent-attachment.js";
import { AgentAttachmentError } from "../services/agent-attachment-service.js";

interface ManagedFile { sha256?:string; purpose?:string; id: string; owner: string; name: string; content_type: string; size: number; status: string; url?: string }
export interface StorageServiceEnvironment { STORAGE_SERVICE_URL?: string; STORAGE_SERVICE_TOKEN?: string; STORAGE_ADMIN_TOKEN?: string; STORAGE_SERVICE_ENABLED?: string }

/** New writes use the domestic service; legacy object keys retain their original mapper. */
export class HttpManagedStorageMapper implements AgentAttachmentStorage {
  readonly generateDocument?: NonNullable<AgentAttachmentStorage["generateDocument"]>;
  constructor(private readonly env: StorageServiceEnvironment, private readonly legacy: AgentAttachmentStorage,
    private readonly transport: typeof fetch = fetch.bind(globalThis),
    private readonly purpose: "agent.attachment" | "agent.presentation" = "agent.attachment") {
    if (env.STORAGE_SERVICE_ENABLED === "true") this.generateDocument = this.generate.bind(this);
  }

  get usesConfiguredFileRules(): boolean {
    return this.env.STORAGE_SERVICE_ENABLED === "true";
  }

  private identity(key: string) {
    const match = /^storage:([1-9][0-9]*):([a-f0-9-]{36})$/.exec(key);
    if (!match) throw new AgentAttachmentError("存储文件标识无效", 400);
    return { owner: match[1], id: match[2] };
  }

  private async request(path: string, owner: string, init: RequestInit = {}, signal?: AbortSignal): Promise<ManagedFile> {
    const response = await storageRequest(this.env, path, { ...init, headers: { ...init.headers, "x-owner": owner } }, false, this.transport, signal);
    const body = await readStorageJson(response) as { data?: ManagedFile };
    const file = body.data;
    if (!file || !/^[a-f0-9-]{36}$/.test(file.id) || file.owner !== owner || file.status !== "ready"
      || !Number.isSafeInteger(file.size) || file.size < 1 || file.size > 20 * 1024 * 1024) {
      throw new AgentAttachmentError("存储服务返回无效结果", 502);
    }
    return file;
  }

  async stageInput(scope:import('../interfaces/agent-code-sandbox.js').TransferScope, source:{fileId:string}|{mediaKey:string}, signal?:AbortSignal) {
    const response = await storageRequest(this.env,"/v1/files/sandbox-transfer",{method:"POST",headers:{"content-type":"application/json"},
      body:JSON.stringify({...scope,...source,operation:"stage"})},false,this.transport,signal).catch(error=>{
        if (error instanceof AgentAttachmentError && error.status===404) return null;
        throw error;
      });
    if (!response) return null;
    const {data} = await readStorageJson(response) as {data:{transfer:import('../interfaces/agent-code-sandbox.js').TransferReceipt;contentType:string}};
    const r = data?.transfer;
    if (!r || typeof r.id!=="string" || typeof r.sha256!=="string" || !/^[a-f0-9]{64}$/.test(r.id) || !/^[a-f0-9]{64}$/.test(r.sha256)
      || !Number.isSafeInteger(r.size) || r.size<1 || r.size>20*1024*1024 || typeof data.contentType!=="string") throw new AgentAttachmentError("附件内容不完整",502);
    return {transfer:{id:r.id,sha256:r.sha256,size:r.size},contentType:data.contentType};
  }

  async importZip(scope:import('../interfaces/agent-code-sandbox.js').TransferScope, name:string, transfer:import('../interfaces/agent-code-sandbox.js').TransferReceipt, signal?:AbortSignal) {
    // The storage service derives one immutable request key from owner, invocation and output index.
    // A lost response can be reconciled with the identical manifest; pending writes return 409.
    const manifest = JSON.stringify({...scope,operation:"import",name,transfer});
    const commit = () => this.request("/v1/files/sandbox-transfer",String(scope.owner),{
      method:"POST",headers:{"content-type":"application/json"},body:manifest},signal);
    const file = await commit().catch(error => {
      signal?.throwIfAborted();
      if (!(error instanceof AgentAttachmentError) || error.status !== 503) throw error;
      return commit();
    });
    if (file.name!==name || file.content_type!=="application/zip" || file.size!==transfer.size || file.sha256!==transfer.sha256 || file.purpose!=="agent.attachment")
      throw new AgentAttachmentError("存储服务返回无效结果",502);
    return {objectKey:`storage:${scope.owner}:${file.id}`,name,contentType:file.content_type,size:file.size};
  }

  async write(key: string, bytes: Uint8Array, contentType: string, signal?: AbortSignal, name?: string): Promise<void | string> {
    if (this.env.STORAGE_SERVICE_ENABLED !== "true") return this.legacy.write(key, bytes, contentType, signal, name);
    const owner = key.split("/")[0];
    const buffer = new ArrayBuffer(bytes.byteLength); new Uint8Array(buffer).set(bytes);
    const file = await this.request("/v1/files", owner, { method: "POST", body: buffer,
      headers: { "content-type": contentType, "x-file-name": encodeURIComponent(name ?? key.split("/").at(-1)!), "idempotency-key": (this.purpose === "agent.attachment" ? "attachment" : this.purpose) + "/" + key, "x-storage-purpose": this.purpose } }, signal);
    return "storage:" + owner + ":" + file.id;
  }

  private async generate(userId: number, name: string, format: "docx" | "pdf", content: string, signal?: AbortSignal) {
    const owner = String(userId);
    const file = await this.request("/v1/documents", owner, { method: "POST", headers: {
      "content-type": "application/json", "idempotency-key": "document/" + crypto.randomUUID(),
    }, body: JSON.stringify({ owner, name, format, content, title: name.replace(/\.[^.]+$/, "") }) }, signal);
    return { objectKey: "storage:" + owner + ":" + file.id, name: file.name, contentType: file.content_type, size: file.size };
  }

  async signedReadUrl(key: string, options?: { currentBucketOnly?: boolean }) {
    if (!key.startsWith("storage:")) return this.legacy.signedReadUrl(key, options);
    const { owner, id } = this.identity(key);
    const file = await this.request("/v1/files/" + id, owner);
    if (!file.url || !/^https:\/\//.test(file.url)) throw new AgentAttachmentError("下载地址无效", 502);
    return file.url;
  }

  async delete(key: string) {
    if (!key.startsWith("storage:")) return this.legacy.delete(key);
    const { owner, id } = this.identity(key);
    const response = await storageRequest(this.env, "/v1/files/" + id,
      { method: "DELETE", headers: { "x-owner": owner } }, false, this.transport);
    await response.body?.cancel();
  }

  async openReadStream(key: string, maxBytes: number, signal?: AbortSignal): Promise<ReadableStream<Uint8Array>> {
    if (!key.startsWith("storage:")) {
      if (typeof this.legacy.openReadStream === "function") return this.legacy.openReadStream(key, maxBytes, signal);
      const bytes = await this.legacy.read(key, maxBytes);
      return new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes);
          controller.close();
        },
      });
    }
    const { owner, id } = this.identity(key);
    const response = await storageRequest(this.env, "/v1/files/" + id + "/content?maxBytes=" + maxBytes,
      { method: "GET", headers: { "x-owner": owner } }, false, this.transport, signal);
    if (!response.ok || !response.body) throw new AgentAttachmentError("附件读取失败", 502);
    let size = 0;
    const limiter = new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        size += chunk.byteLength;
        if (size > maxBytes) {
          controller.error(new AgentAttachmentError("附件大小超限", 413));
          return;
        }
        controller.enqueue(chunk);
      },
    });
    return response.body.pipeThrough(limiter);
  }

  async read(key: string, maxBytes: number) {
    if (!key.startsWith("storage:")) return this.legacy.read(key, maxBytes);
    const { owner, id } = this.identity(key);
    const response = await storageRequest(this.env, "/v1/files/" + id + "/content?maxBytes=" + maxBytes,
      { method: "GET", headers: { "x-owner": owner } }, false, this.transport);
    if (!response.ok || !response.body) throw new AgentAttachmentError("附件读取失败", 502);
    const reader = response.body.getReader(); const chunks: Uint8Array[] = []; let size = 0;
    try {
      for (;;) { const part = await reader.read(); if (part.done) break; size += part.value.byteLength;
        if (size > maxBytes) throw new AgentAttachmentError("附件大小超限", 413); chunks.push(part.value); }
    } finally { await reader.cancel().catch(() => {}); }
    const output = new Uint8Array(size); let offset = 0;
    for (const chunk of chunks) { output.set(chunk, offset); offset += chunk.byteLength; }
    return output;
  }
}

export async function storageRequest(env: StorageServiceEnvironment, path: string, init: RequestInit, admin = false,
  transport: typeof fetch = fetch.bind(globalThis), signal?: AbortSignal) {
  const token = admin ? env.STORAGE_ADMIN_TOKEN : env.STORAGE_SERVICE_TOKEN;
  let url: URL;
  try { url = new URL(env.STORAGE_SERVICE_URL ?? "");
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || url.pathname !== "/" || !token) throw Error();
    url.pathname = path.split("?")[0];
    url.search = path.includes("?") ? path.slice(path.indexOf("?")) : "";
  } catch { throw new AgentAttachmentError("存储服务尚未配置", 503); }
  const importing = path === "/v1/files/sandbox-transfer" && typeof init.body === "string" && JSON.parse(init.body).operation === "import";
  const readingContent = /^\/v1\/files\/[a-f0-9-]{36}\/content(?:\?|$)/.test(path);
  const timeout = AbortSignal.timeout(importing || readingContent ? 90_000 : path === "/v1/documents" ? 78_000 : 30_000);
  let response: Response;
  try { response = await transport(url, { ...init, redirect: "manual", signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    headers: { ...init.headers, authorization: "Bearer " + token } });
  } catch { signal?.throwIfAborted(); throw new AgentAttachmentError("存储服务暂不可用", 503); }
  if (!response.ok) { await response.body?.cancel();
    throw new AgentAttachmentError("存储操作失败，请检查配置和文件规则", [400, 404, 409, 413, 415, 429].includes(response.status) ? response.status : 503); }
  return response;
}

export async function readStorageJson(response: Response): Promise<unknown> {
  if (!response.body) throw new AgentAttachmentError("存储响应为空", 502);
  const reader = response.body.getReader(); let text = ""; let size = 0; const decoder = new TextDecoder();
  try { for (;;) { const part = await reader.read(); if (part.done) break;
    size += part.value.byteLength; if (size > 256 * 1024) throw new AgentAttachmentError("存储响应过大", 502);
    text += decoder.decode(part.value, { stream: true }); } text += decoder.decode();
    return JSON.parse(text);
  } finally { await reader.cancel().catch(() => {}); }
}
