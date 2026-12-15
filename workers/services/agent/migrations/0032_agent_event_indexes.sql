-- 只索引报表和工作区读取的事件，避免为每条流式输出增加索引写入。
-- 工具名和时间窗口共同定位历史调用；不把事件正文写入索引。
CREATE INDEX idx_event_report_starts
  ON agent_event(json_extract(data_content,'$.tool'), created_at, conversation_id, run_version)
  WHERE event_type='tool_start' AND json_valid(data_content);

-- 与工作区和模型上下文的固定事件集合保持一致，按最新事件直接截取。
CREATE INDEX idx_event_workspace_results
  ON agent_event(conversation_id, id DESC)
  WHERE event_type IN ('tool_result','tool_end','tool_error','tool_unknown');

-- 只为 Python 轨迹建立调用级查找，不索引大段代码或工具输出。
CREATE INDEX idx_event_stage_lookup
  ON agent_event(conversation_id, run_version, json_extract(data_content,'$.invocationId'))
  WHERE event_type IN ('tool_start','tool_stage') AND json_valid(data_content)
    AND json_extract(data_content,'$.tool')='run_python';

-- 两类报表按轮次回查结果和失败记录，不能为每次调用重扫同轮流式输出。
CREATE INDEX idx_event_report_outcomes
  ON agent_event(conversation_id, run_version, id DESC)
  WHERE event_type IN ('tool_result','tool_error','error');
