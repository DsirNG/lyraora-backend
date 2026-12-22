# 验收与复现

在 `workers/services/agent/tests` 中，`runtime-v2.test.mjs` 测试协议、窗口、授权范围和 PDF，`business-evals.test.ts` 使用真实迁移与本地 D1 测试夹具。网络和模型使用测试替身。下表区分了组件测试与跨层验证。

| 编号 | 验收点 | 本地证据与边界 |
| --- | --- | --- |
| A01 | 100 个工具 | 模拟目录中精确搜索末项，加载两项 |
| A02 | 500 个工具 | 模拟目录单领域最多展示 16 项，快照恢复后被撤权项消失 |
| A03 | 新工具 | 自定义 manifest 分类、别名和注册冲突测试，PDF 通过产物 Provider 注册 |
| A04 | 动态 MCP | 两用户目录测试，远端工具仅向连接拥有者返回，省略参数定义 |
| A05 | 30 次 | 两种协议保留调用 ID，项目查询落库 30 条成功记录 |
| A06 | 100 次 | 单任务 30+30+30+10，回放队列领取和释放流程，核对 D1 成功记录 |
| A07 | 300 次 | 同一次模拟模型响应提交 300 次不同查询，检查点跨段恢复。两种协议另测乱序解析 |
| A08 | Worker 交接 | business-evals 和 turn-recovery 的租约重领、未启动后缀恢复 |
| A09 | 重复消息 | agent-run-queue、turn-recovery、approval-continuation 的重复投递与回执隔离 |
| A10 | 取消 | runs、image-task 的终态保护，禁止旧任务继续写入 |
| A11 | 付费超时 | billing、image-task 和回执未知恢复场景，未发生真实扣费 |
| A12 | 多轮建模 | sculta-turn 按用户读取、版本保留、参考图与方案确认 |
| A13 | 图片、PPT、PDF | presentation-assets 测试图片归属，presentation 测试渲染，新增导出测试用两张 PNG 创建 PDF 并重新读取页数。分组件验证，未连接真实渲染服务 |
| A14 | 撤权 | 还原路由快照后移除工具，拒绝再次加载。执行中的远端撤销由对应服务处理 |
| A15 | 上下文压缩 | compaction、context-engine 和业务上下文预算回归 |
| A16 | 无进展 | 30 次空页、重叠页、有效分页对照，另测 800 条证据滚动窗口 |
| A17 | 显式选择 | 前端菜单、请求序列化、批量去重、邮箱边界以及后端可用工具交集 |
| A18 | 普通闲聊 | 两种协议、五种上下文窗口冷启动仅展示基础工具 |
| A19 | 旧会话 | 旧版检查点字段可选，原有历史、恢复和旧作品用例保留 |
| A20 | 全量门禁 | Workers 运行 pnpm check，前端执行构建、国际化、改动文件 lint 和针对性测试 |

## 复现

```powershell
Set-Location D:/blog/xander-lab-backend/workers
pnpm --filter @dinqor/agent-worker test
pnpm check

Set-Location D:/blog/xander-lab-frontend
node --check src/locales/zh.js
node --check src/locales/en.js
node scripts/verify-i18n-key-parity.mjs
node scripts/find-missing-i18n-keys.mjs
node --test src/features/agent/utils/runtimeMentions.test.js
npx vitest run src/features/agent/components/AgentComposer.test.jsx src/features/agent/services/agentConversationService.test.jsx
npx eslint src/features/agent/components/AgentComposer*.jsx src/features/agent/services/agentConversationService*.js* src/features/agent/services/agentPluginService.js src/features/agent/utils/runtimeMentions*.js src/locales/zh.js src/locales/en.js
npm run build
```

## 未覆盖范围

没有使用生产凭据、生产队列、真实付费模型、第三方 MCP、真实邮件或站外发布。目录命中测试使用可预测的模拟输入，不能推导线上模型的选型准确率。PDF 是按预览图生成的图片型文件，文字不可选取。
