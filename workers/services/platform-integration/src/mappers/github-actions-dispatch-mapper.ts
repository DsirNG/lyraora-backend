import type {
  GitHubWorkflowDispatcher,
  GitHubWorkflowDispatchRequest,
} from "../interfaces/miniprogram-release-repository.js";

export class GitHubDispatchError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export class HttpGitHubWorkflowDispatcher implements GitHubWorkflowDispatcher {
  async dispatch(request: GitHubWorkflowDispatchRequest): Promise<void> {
    const url = `https://api.github.com/repos/${request.repo}/actions/workflows/${encodeURIComponent(request.workflow)}/dispatches`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    let response: Response;
    try {
      response = await fetch(url, {
        method: "POST",
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${request.token}`,
          "User-Agent": "DinQorAI-Miniprogram-Release",
          "X-GitHub-Api-Version": "2022-11-28",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          ref: request.ref,
          inputs: request.inputs,
        }),
        // Cloudflare Workers fetch supports "follow" or "manual" only ("error" throws TypeError).
        redirect: "manual",
        signal: controller.signal,
      });
    } catch {
      throw new GitHubDispatchError(502, "无法连接 GitHub Actions，请稍后重试");
    } finally {
      clearTimeout(timer);
    }
    await response.body?.cancel();
    if (response.status >= 300 && response.status < 400) {
      throw new GitHubDispatchError(502, "GitHub Actions 触发地址发生重定向，已拒绝转发凭据");
    }
    if (response.status === 204 || response.ok) return;
    if (response.status === 401 || response.status === 403) {
      throw new GitHubDispatchError(400, "GitHub Token 无效或缺少 Actions 触发权限");
    }
    if (response.status === 404 || response.status === 422) {
      throw new GitHubDispatchError(400, "GitHub 仓库、工作流文件或分支不存在");
    }
    throw new GitHubDispatchError(502, "触发 GitHub Actions 失败，请稍后重试");
  }
}
