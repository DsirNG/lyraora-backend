# Agent Runtime V2

[架构与执行时序](ARCHITECTURE.md) · [实施清单](TASKS.md) · [验收记录](ACCEPTANCE.md)

本项目以一次用户请求为任务边界。模型请求携带的工具定义可以轮换。已接收的合法工具操作不能因为定义窗口、并发池大小或执行段切换而静默丢失。用户授权、资源所有权、真实额度和执行回执独立于路由。

当前实现位于 `workers/services/agent`。测试采用本地模型流和 D1 测试夹具。没有投递真实邮件、发布文章、请求生产模型或上线。


[目标](GOAL.md) · [设计决策](DECISIONS.md) · [迁移](MIGRATION.md) · [测试计划](TEST-PLAN.md) · [验证记录](PROGRESS.md)
