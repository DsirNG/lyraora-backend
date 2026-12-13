# Agent Prompt Cache：上线验收

## 目标与口径

在相同中转站、模型、协议和工具配置下，并排对比旧布局和新布局。优先测试 50k+ 输入、连续的长会话，各组至少采集 30 个非首请求。目标是：

- 同一执行内工具续调（`continuation` / `reflection`）：输入 Token 加权命中率 ≥ 90%。
- 同一会话后续用户轮（`initial`，排除会话首轮）：≥ 85%。
- 同时报告全量请求的输入量、输出量、账单费用和首字耗时；不能靠删历史、删工具或筛掉未命中的请求达标。

加权命中率 = 组内 `sum(cachedTokens) / sum(inputTokens)`，只用上游有效上报的 `hit` 和 `miss`。另报 `unreported` 和 `invalid` 请求数量、比例。未上报不能视为零，也不能宣称达标。压缩、恢复、切换模型的样本单列，保留在全量成本中。上游账单是费用核对依据，离线前缀测试不是实际命中率。

## 运行与回退

`AGENT_MODEL_CONTEXT` 是现有 JSON 配置。合并到已有模型条目，不要覆盖窗口、输出预算和摘要设置：

- 未设置 `cacheLayout`：历史工具结果移至当前问题前，时钟按执行固定；Chat Completions 分离系统消息，`gpt-6.3-astra` Responses 将主规则放入首条 developer 输入。其他 Responses 保持顶层 instructions。
- `"cacheLayout": false`：关闭分离和工具结果后移，保留单次执行时钟及诊断。`*` 是默认值，模型可覆盖。先为 `*` 设置 false、目标模型设置 true 可做按模型灰度。
- `"cacheLayout": true`：对该模型开启分离，包括其他兼容 Responses 模型。先在测试环境验证。遇到明确角色格式拒绝时，用合并后的原始系统规则重试一次，不取消授权检查。

## 排查

按 `conversationId`、`runVersion` 查看 `agent.model.cache`。主循环在单次执行内比较上次成功请求与本次实际发送的消息；不持久化原文或指纹。`sameItems` 是开头相同的消息项数，并非 token 数。`sameItems == previousItems` 只说明消息按项追加，仍需检查 `toolsChanged`、`instructionsChanged`、`routeChanged`、`omitted` 和上游用量。`comparison: first` 表示当前执行没有比较基线，不代表缓存未命中。跨轮不在内存保存上一轮指纹。

先跑 `pnpm check`，再在授权的测试环境用同一长历史对比：只读搜索 → 读网页 → 汇总；更新工具结果后继续追问；再测试切换工具、附件、审批恢复和触发压缩。日志检查 `agent.model.cache-layout-rejected`，如果反复出现，为该模型关闭分离并核对中转站接口。无须单独的缓存服务或数据库迁移。
