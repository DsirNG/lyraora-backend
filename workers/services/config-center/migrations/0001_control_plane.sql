-- 管理配置中心独立的版本化配置与审计记录。
CREATE TABLE admin_cluster_settings (
 scope TEXT PRIMARY KEY CHECK(scope IN ('shared','gateway')), -- 控制面配置域标识
 revision INTEGER NOT NULL CHECK(revision>0), -- 乐观锁版本号
 encrypted_values TEXT NOT NULL, -- AES-GCM 加密的配置键值，不含根密钥
 updated_at TEXT NOT NULL, -- UTC 修改时间
 updated_by INTEGER NOT NULL, -- 管理员账号标识
 changed_keys TEXT NOT NULL -- 本次变更的字段名列表 JSON，不含字段值
);

-- 集群控制面配置变更审计，仅存操作元数据与字段名。
CREATE TABLE admin_cluster_settings_audit (
 id INTEGER PRIMARY KEY AUTOINCREMENT, -- 审计流水自增主键
 scope TEXT NOT NULL, -- 控制面配置域标识（shared 或 gateway）
 revision INTEGER NOT NULL, -- 对应成功保存的版本号
 updated_at TEXT NOT NULL, -- UTC 修改时间
 updated_by INTEGER NOT NULL, -- 操作管理员账号标识
 changed_keys TEXT NOT NULL -- 修改的配置字段名列表 JSON
);

CREATE TRIGGER admin_cluster_settings_insert_audit AFTER INSERT ON admin_cluster_settings BEGIN
 INSERT INTO admin_cluster_settings_audit(scope, revision, updated_at, updated_by, changed_keys)
 VALUES(NEW.scope, NEW.revision, NEW.updated_at, NEW.updated_by, NEW.changed_keys);
END;

CREATE TRIGGER admin_cluster_settings_update_audit AFTER UPDATE ON admin_cluster_settings BEGIN
 INSERT INTO admin_cluster_settings_audit(scope, revision, updated_at, updated_by, changed_keys)
 VALUES(NEW.scope, NEW.revision, NEW.updated_at, NEW.updated_by, NEW.changed_keys);
END;
