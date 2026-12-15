-- 本服务接收并本地加密保存的全局共享运行配置快照；仅由内部管理同步写入。
CREATE TABLE admin_shared_runtime_settings (
 id INTEGER PRIMARY KEY CHECK(id=1), -- 单例全局共享快照记录
 shared_revision INTEGER NOT NULL CHECK(shared_revision>=0), -- 来自控制面的全局共享版本号
 encrypted_values TEXT NOT NULL, -- 使用本服务运行时密钥 AES-GCM 加密的共享配置键值
 synced_at TEXT NOT NULL -- UTC 同步写入时间
);
