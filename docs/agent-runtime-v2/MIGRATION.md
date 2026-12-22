# 接入与回滚

| 旧入口 | 当前职责 |
| --- | --- |
| 运行服务中的数组拼装 | agent-tool-providers 的 turnDefinitions 与 artifactTools |
| Router 内分类 | agent-tool-catalog 的 Manifest 和兼容分类 |
| 分散的提示词与输入判断 | agent-prompt-composer、agent-context-manager |
| 主循环中调度与进度判断 | agent-batch-scheduler、agent-tool-progress |
| 审批意图分流 | agent-approval-policy 的 approvalRequiredForCall |
| 前端插件选择 | AgentComposer 共用的提及菜单和 runtimeMentions |

部署时先使后端理解新字段，再发布前端。旧前端不传选择字段时继续自动路由。旧技能工具接口不带 view 参数时返回原列表。新旧检查点使用 schema 1，新增 preferred 可缺省。无数据库迁移。

如需回滚，先停止发起新版本特有的工具任务，等待执行队列中的新动作完成并核对未知回执。恢复此前的前端和对应 Worker 发布版本。不要清空历史调用或强制重放写入。生产账号和服务绑定沿用 workers/AGENTS.md 的拓扑。
