-- 审批通过后的执行也可能被浏览器断线连累：它原本挂在 waitUntil 上，响应一结束就只剩
-- 30 秒。改成队列执行后，队列的「至少投递一次」会让同一次审批可能被执行两遍（发布、
-- MCP 调用都不能重复），所以先用这一列原子抢占。抢占不做超时回收：真死了由
-- 3 分钟无心跳的回收器兜底，把这一轮标记为中断。
ALTER TABLE agent_tool_invocation ADD COLUMN execution_lease_at TEXT;
