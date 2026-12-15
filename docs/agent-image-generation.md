# 对话生图与 GIF 动画

## 配置与调度

Core 的 `feature_model_config` 按能力保存主备槽位，无需改表：

| 能力 | featureKey | 接口风格 |
| --- | --- | --- |
| 普通生图 | `blog_agent_image` | 保持现有三种图片接口 |
| GIF 动画 | `blog_agent_gif` | `IMAGES_GENERATIONS` |

管理台「功能模型配置」分别配置供应商、模型 ID 和备用模型。GIF 可选择供应商实际支持的 `gpt-image-2.6-flare` / `gpt-image-2.6-sunburst`；模型名称本身不能保证供应商或账号拥有 GIF 预览权限。保存配置不产生生成费用，使用测试对话验证真实输出。管理台模型路由总开关 `ADMIN_MODEL_GATEWAY_ENABLED=true` 必须开启。

Agent 使用同一个 `image_generate` 工具，根据完整对话设置 `output_format=png|gif`，普通生图默认 `png`。后端根据输出能力选择该能力的主模型，失败后只尝试同能力的备用模型。GIF 未配置时明确失败，不使用普通生图配置或环境变量降级。

用户明确指定模型时，工具传 `model`，只匹配当前能力已配置的模型 ID，或版本简写（例如 `2.6` 匹配 `gpt-image-2.6-*`）。指定精确模型后不会切换到其他型号。供应商密钥只通过受服务令牌保护的 Core 内部接口读取，Agent 工具参数不能指定密钥或供应商地址。

## 原生 GIF 协议

`POST /images/generations` 使用：

```json
{
  "model": "gpt-image-2.6-flare",
  "prompt": "一只猫挥手，动作连贯，首尾自然衔接的循环动画",
  "output_format": "gif",
  "size": "auto",
  "n": 1,
  "frame_count": 9,
  "frame_duration_ms": 200
}
```

帧数范围 2–16；帧间隔范围 20–2000 毫秒，供应商以 10 毫秒精度编码。默认动画约 1.8 秒。只在 GIF 请求发送动画参数；不发送流式、部分图片、自定义压缩或旧版 `response_format`。GPT Image 静态生图也不发送旧版 `response_format`；其他旧接口保留兼容行为。

供应商调用限时 180 秒，响应 JSON 最大 30MB，解码后的图片最大 20MB。沿用 Durable Object 执行、8 分钟 watchdog、取消检查、原会话结果事件与恢复机制。管理台测试等待上限 190 秒。

响应的 `data[0].b64_json` 解码后，根据 GIF 文件签名识别 MIME；检查 GIF 块边界、尺寸、结束标记、真实图像帧数和帧延迟。静态 GIF、普通图片、截断内容或仅有 GIF URL 的响应不能作为成功动画。此检查验证容器结构，不承担完整 LZW 像素解码或视觉质量评估。

原始 GIF 字节直接保存到 Content/OSS，不转 PNG、不抽首帧。生成元数据和工具结果记录模型、实际帧数、帧尺寸和时长；扣费沿用现有图片账本，使用实际调用模型与供应商 usage。配置错误、无动画响应或保存失败不产生成功扣费记录。

## 批量静态图片与画幅

`image_generate` accepts `count` from 1 to 10 (default 1) and an optional `aspect_ratio`. `AGENT_IMAGE_BATCH_MAX_COUNT` can lower the per-batch cap to 1–10; an invalid or absent value uses 10. Each requested image is a separate provider call, media asset, and idempotently billed item; one failed item does not discard successful items. The durable image task advances one item per alarm and stores completed item metadata before scheduling the next item. A single image retains the 8-minute watchdog; a batch uses a 35-minute overall deadline. The batch ends with a result containing `requestedCount`, `completedCount`, `failedCount`, and indexed `images`; a single-image result keeps the legacy shape.

Image ratios map to dimensions: `1:1` → `1024x1024`, `9:16` → `864x1536`, `16:9` → `1536x864`, `4:5` → `1024x1280`, `3:4` → `768x1024`, `3:2` → `1536x1024`, and `2:3` → `1024x1536`. These sizes satisfy GPT Image custom-resolution constraints. The configured provider must accept the requested size. Unsupported dimensions fail through the normal provider fallback chain rather than silently returning a square image.

## 验证

- Agent：`tests/agent-gif.test.mjs`、`tests/agent-image.test.mjs`、`tests/image-task.test.mjs`。
- Core：`tests/admin-routes.test.mjs`、`tests/model-probe.test.mjs`。
- 前端：`FeatureConfigModal.test.jsx`、`AdminModelPlaygroundPage.test.jsx`。
- GIF fixture 包含真实的两个不同像素帧；自动化测试不调用付费供应商。

官方协议参考：`https://developers.openai.com/api/docs/guides/image-generation`、`https://developers.openai.com/api/reference/resources/images/methods/generate`。
