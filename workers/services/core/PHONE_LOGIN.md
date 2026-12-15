# 手机号短信登录

适用于当前 Web 平台。借鉴 AURAL 的 PNVS 发送和认证流程，独立适配 Workers/D1；不依赖 AURAL 服务器、账号或原生 SDK。

## 配置

后台「平台集成配置」选择 Core 服务，或通过 Core 的受保护接口
`/api/admin/settings/core/platform` 编辑以下配置。AccessKey 在现有配置存储中加密，普通查询只返回掩码。

| 字段 | 用途 |
| --- | --- |
| ALIYUN_PNVS_ENABLED | 完成其他配置后设为 true；默认关闭 |
| ALIYUN_PNVS_ACCESS_KEY_ID / ALIYUN_PNVS_ACCESS_KEY_SECRET | 独立 RAM 凭证，仅授予 dypns:SendSmsVerifyCode 和 dypns:CheckSmsVerifyCode |
| ALIYUN_PNVS_SIGN_NAME | 已通过的短信签名 |
| ALIYUN_PNVS_TEMPLATE_CODE | 登录模板编号；模板参数为 code、min |
| ALIYUN_PNVS_SCHEME_NAME | 号码认证方案名称，默认 DinQorAI |
| ALIYUN_PNVS_DAILY_LIMIT | 每日全站发送预算，默认 100，允许 1–10000 |
| ALIYUN_PNVS_PRIVACY_URL / ALIYUN_PNVS_TERMS_URL | 平台自己的 HTTPS 隐私政策和用户协议地址，需披露手机号认证和阿里云处理 |

先应用 `0020_phone_login.sql`。沿用已有 JWT_SECRET 和 AUTH_PASSWORD_PEPPER；不要为了接入手机号而更换这些信任根。发送真实短信会消耗供应商套餐或余额，自动测试全部使用模拟供应商。

## 行为

- `GET /api/auth/sms/config`：仅公开 enabled 和配置完成后的协议链接，不返回凭证。
- `POST /api/auth/sms/send`：传 phone、consent:true；返回 challenge、retryAfter:60、expiresIn:300。
- `POST /api/auth/sms/login`：传 phone、code、challenge、consent:true；返回平台现有 accessToken、refreshToken、userInfo。
- `POST /api/auth/phone/bind`：传 pendingBindToken、phone、code、challenge、consent:true；用于新邮箱、新微信及存量未绑号账号强制绑定手机号。手机号已归属未占槽位的主账号时返回短期一次性 `confirmLinkToken` 提示确认合并。
- `POST /api/auth/phone/confirm-link`：传 confirmLinkToken；用户确认后将待关联邮箱或微信绑定至该手机号主账号并签发正式登录凭证。
- 仅支持中国大陆 11 位手机号。短信由 PNVS 生成和验证，平台不接收供应商返回的明文验证码。
- 用户必须主动勾选协议。首次验证创建 USER 账号，再次验证进入同一账号；禁用账号无法登录或被关联。
- 非手机号登录入口（邮箱、微信）在未绑定已验证手机号前只签发短期绑定凭证，不签发正式业务访问令牌。
- 数据库只保存带 AUTH_PASSWORD_PEPPER 的 HMAC 手机身份摘要与脱敏掩码（`138****1234`），不保存完整手机号。未经迁移更换 pepper 会改变手机身份摘要。
- 每号 60 秒一次、每小时 5 次、每天 10 次；每来源每小时 30 次；全站每天默认 100 次。失败发送仍消耗预算，禁止自动重试。
- 验证码五分钟失效，最多校验五次，通过条件更新确保一次性消费。所有认证响应 no-store，验证码错误使用 400，限流 429，服务未配置或供应商异常 503。

本机号码一键登录依赖 Android/iOS 原生 SDK、应用签名和运营商授权，不包含在 Web 短信登录中。
