import type { MailSettingsService } from "../services/mail-settings-service.js";
import type { PlatformEnvironment } from "../interfaces/platform-environment.js";
import type { VerificationMailPort } from "../interfaces/verification-mail-port.js";

const CODE_EXPIRE_MINUTES = 5;
const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC','Hiragino Sans GB','Microsoft YaHei',Arial,sans-serif";

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => {
    switch (character) {
      case "&": return "&amp;";
      case "<": return "&lt;";
      case ">": return "&gt;";
      case "\"": return "&quot;";
      case "'": return "&#39;";
      default: return character;
    }
  });
}

const messages = new Map([
  ["login", { title: "登录验证码", action: "登录 Lyraora", page: "登录" }],
  ["reset", { title: "重置密码验证码", action: "重置 Lyraora 账号密码", page: "重置密码" }],
  ["bind", { title: "绑定邮箱验证码", action: "为 Lyraora 账号绑定邮箱", page: "邮箱绑定" }],
  ["task", { title: "任务通知邮箱验证码", action: "设置 Lyraora 任务通知邮箱", page: "任务通知设置" }],
]);

function mailCopy(purpose: string) {
  const { title, action, page } = messages.get(purpose) ??
    { title: "身份验证码", action: "使用 Lyraora", page: "发起本次验证的" };
  return {
    title,
    intro: `您正在${action}，请输入以下验证码完成身份验证。`,
    warning: `请勿将验证码告诉任何人，只在${page}页面输入。`,
  };
}

function buildPlainText(code: string, copy: ReturnType<typeof mailCopy>): string {
  return `Lyraora ${copy.title}\n\n${copy.intro}\n\n${code}\n\n验证码 ${CODE_EXPIRE_MINUTES} 分钟内有效。\n\n安全提醒：${copy.warning}若非本人操作，请忽略本邮件。\n\n本邮件由 Lyraora 自动发送，请勿直接回复。`;
}

function buildHtml(code: string, copy: ReturnType<typeof mailCopy>): string {
  const safeCode = escapeHtml(code);
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light">
  <title>Lyraora ${copy.title}</title>
</head>
<body style="margin:0;padding:0;background:#f5f5f7;color:#1d1d1f;font-family:${FONT};">
  <div style="display:none;max-height:0;overflow:hidden;">您的 Lyraora ${copy.title}是 ${safeCode}，${CODE_EXPIRE_MINUTES} 分钟内有效。</div>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;background:#f5f5f7;">
    <tr><td align="center" style="padding:48px 16px 56px;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:480px;border-collapse:collapse;">
        <tr><td align="center" style="padding:0 0 36px;">
          <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;">
            <tr>
              <td width="40" height="40" valign="middle"><img src="https://www.lyraora.com/logo-512.png?v=lyraora2" width="40" height="40" alt="" style="display:block;border:0;border-radius:10px;"></td>
              <td style="padding-left:12px;font-size:24px;line-height:40px;font-weight:600;letter-spacing:-.5px;color:#1d1d1f;">Lyraora</td>
            </tr>
          </table>
        </td></tr>
        <tr><td style="border-radius:20px;background:#ffffff;padding:44px 40px 40px;">
          <h1 style="margin:0;font-size:22px;line-height:30px;font-weight:600;letter-spacing:-.3px;color:#1d1d1f;text-align:center;">${copy.title}</h1>
          <p style="margin:12px 0 0;font-size:14px;line-height:22px;color:#6e6e73;text-align:center;">${copy.intro}</p>
          <div style="margin:36px 0 0;text-align:center;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:36px;line-height:44px;font-weight:600;letter-spacing:6px;text-indent:6px;color:#1d1d1f;">${safeCode}</div>
          <p style="margin:20px 0 0;font-size:13px;line-height:20px;color:#86868b;text-align:center;">验证码 ${CODE_EXPIRE_MINUTES} 分钟内有效</p>
          <div style="margin:36px 0 0;border-top:1px solid #e8e8ed;padding-top:24px;">
            <p style="margin:0;font-size:12px;line-height:20px;color:#86868b;text-align:center;">${copy.warning}<br>若非本人操作，请忽略本邮件。</p>
          </div>
        </td></tr>
        <tr><td align="center" style="padding:28px 16px 0;font-size:12px;line-height:18px;color:#aeaeb2;">
          本邮件由 Lyraora 自动发送，请勿直接回复。<br>
          <a href="https://www.lyraora.com" style="color:#6e6e73;text-decoration:none;">www.lyraora.com</a>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;
}

export class ResendVerificationMailMapper implements VerificationMailPort {
  constructor(private readonly env: PlatformEnvironment, private readonly journal?: MailSettingsService) {}

  isConfigured(): boolean {
    return Boolean(this.env.RESEND_API_KEY && this.env.MAIL_FROM);
  }

  async send(email: string, code: string, purpose: string): Promise<boolean> {
    if (!this.isConfigured()) return false;
    const copy = mailCopy(purpose);
    const send = () => fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        authorization: `Bearer ${this.env.RESEND_API_KEY}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        from: this.env.MAIL_FROM,
        to: [email],
        subject: `【Lyraora】${copy.title}`,
        text: buildPlainText(code, copy),
        html: buildHtml(code, copy),
      }),
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    });
    if (this.journal) return this.journal.deliver("verification",email, send);
    const response = await send();
    return response.ok;
  }
}
