-- 每轮对话只允许一个执行者。队列是「至少投递一次」，消费者先用这一列原子抢占，
-- 抢不到的直接丢弃，避免同一轮被跑两遍。抢占不做超时回收：执行者真的死了，
-- 由「3 分钟无心跳」的回收器兜底，把这一轮标记为中断。
ALTER TABLE agent_conversation ADD COLUMN run_lease_at TEXT;
