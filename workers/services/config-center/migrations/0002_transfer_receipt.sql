-- 仅记录核验结果，不保存配置值或密钥。
CREATE TABLE control_transfer_receipt (
 id INTEGER PRIMARY KEY CHECK(id=1), -- 最近一次迁移核验
 shared_revision INTEGER NOT NULL, -- 共享配置版本
 gateway_revision INTEGER NOT NULL, -- 网关策略版本
 audit_count INTEGER NOT NULL, -- 已匹配的历史记录数
 verified_at INTEGER NOT NULL -- 回读比对成功的毫秒时间戳
);
