-- 本服务独立持有的管理端运行配置；全部值使用服务专属根密钥加密。
CREATE TABLE admin_runtime_settings (
 id INTEGER PRIMARY KEY CHECK(id=1), -- 单例配置记录
 revision INTEGER NOT NULL CHECK(revision>0), -- 乐观锁版本号
 encrypted_values TEXT NOT NULL, -- AES-GCM 加密的配置值；不含根密钥
 updated_at TEXT NOT NULL, -- UTC 修改时间
 updated_by INTEGER NOT NULL, -- 管理员账号标识，跨服务不设外键
 changed_keys TEXT NOT NULL -- 本次修改的配置字段名，不记录字段值
);
-- 只保留操作元数据，禁止将凭据写入审计。
CREATE TABLE admin_runtime_settings_audit (
 revision INTEGER PRIMARY KEY, -- 对应成功保存的配置版本
 updated_at TEXT NOT NULL, -- UTC 修改时间
 updated_by INTEGER NOT NULL, -- 操作管理员账号标识
 changed_keys TEXT NOT NULL -- 修改的配置字段名 JSON
);
CREATE TRIGGER admin_runtime_settings_insert_audit AFTER INSERT ON admin_runtime_settings BEGIN
 INSERT INTO admin_runtime_settings_audit VALUES(NEW.revision, NEW.updated_at, NEW.updated_by, NEW.changed_keys);
END;
CREATE TRIGGER admin_runtime_settings_update_audit AFTER UPDATE ON admin_runtime_settings BEGIN
 INSERT INTO admin_runtime_settings_audit VALUES(NEW.revision, NEW.updated_at, NEW.updated_by, NEW.changed_keys);
END;
