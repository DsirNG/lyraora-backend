import type { AgentEnvironment } from "../interfaces/agent-environment.js";
import { AgentContentToolsError } from "../services/agent-content-tools-service.js";

export class WechatPictureMapper {
  constructor(private env: AgentEnvironment) {}
  private async call(action: "target" | "managed", body: Record<string, unknown>) {
    const { PLATFORM_INTEGRATION_SERVICE_URL: origin, PLATFORM_INTEGRATION_SERVICE_TOKEN: token } = this.env;
    if (!origin || !token) throw new AgentContentToolsError(409, "微信贴图服务未配置");
    const url = new URL(`/internal/platform-integration/v1/wechat-pictures/${action}`, origin);
    if (url.protocol !== "https:" && !["localhost","127.0.0.1"].includes(url.hostname)) throw new Error("Invalid platform origin");
    const response = await fetch(url, { method: "POST", redirect: "manual", signal: AbortSignal.timeout(action === "target" ? 10000 : 180000),
      headers: { "content-type": "application/json", "x-dinqor-service-token": token }, body: JSON.stringify(body) });
    const result = await response.json() as Record<string, unknown>;
    if (!response.ok) {
      const unknown = (result.data as {outcomeUnknown?: boolean} | null)?.outcomeUnknown;
      throw new AgentContentToolsError(unknown ? 503 : response.status,
        typeof result.message === "string" ? result.message : "微信贴图请求失败");
    }
    return result;
  }
  async target(userId: number) {
    const {appId, nickname} = await this.call("target", {userId});
    if (typeof appId !== "string" || !appId || typeof nickname !== "string") throw new Error("Invalid WeChat target");
    return {appId, nickname};
  }
  async draft(input: {userId:number; appId:string; previewId:string; categoryId:string; tags?:string[]; title:string; caption:string; assetIds:number[]}) {
    const result = await this.call("managed", input);
    if (!Number.isSafeInteger(result.localPostId) || (result.delivery !== "draft" && result.delivery !== "published") || result.articleType !== "newspic" || typeof result.externalId !== "string" || !result.externalId.trim())
      throw new Error("Invalid WeChat draft receipt");
    return { externalId: result.externalId, localPostId: result.localPostId as number, delivery: result.delivery };
  }
}
