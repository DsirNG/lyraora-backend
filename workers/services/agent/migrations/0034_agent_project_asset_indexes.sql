-- 仅索引交付产物与携带附件的用户消息，避免检索项目文件或画廊时全量扫描普通对话正文；普通纯文本消息不增加索引写入。
CREATE INDEX idx_agent_message_artifacts
  ON agent_message(conversation_id, id DESC)
  WHERE kind = 'artifact';

CREATE INDEX idx_agent_message_user_attachments
  ON agent_message(conversation_id, id DESC)
  WHERE role = 'user' AND attachments_json IS NOT NULL AND attachments_json <> '[]';
