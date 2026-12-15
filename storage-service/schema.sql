-- 独立存储元数据；仅由显式 init 命令建立。
CREATE TABLE spaces (
 id TEXT PRIMARY KEY, -- 空间永久标识
 name TEXT NOT NULL, -- 显示名称
 region TEXT NOT NULL, -- 区域
 bucket TEXT NOT NULL, -- 不可修改的物理桶
 endpoint TEXT NOT NULL, -- 上传地址
 download_endpoint TEXT NOT NULL, -- 外部下载地址
 credentials TEXT NOT NULL -- AES-GCM 密文
);
CREATE TABLE rules (
 purpose TEXT PRIMARY KEY, -- 业务功能
 space_id TEXT NOT NULL REFERENCES spaces(id), -- 新文件空间
 prefix TEXT NOT NULL, -- 目录模板
 max_bytes INTEGER NOT NULL, -- 最大字节数
 extensions TEXT NOT NULL, -- 扩展名 JSON 白名单
 enabled INTEGER NOT NULL -- 新上传开关
);
CREATE TABLE files (
 id TEXT PRIMARY KEY, -- 永久文件身份
 owner TEXT NOT NULL, -- 所有者
 purpose TEXT NOT NULL, -- 上传功能
 space_id TEXT NOT NULL REFERENCES spaces(id), -- 原空间
 bucket TEXT NOT NULL, -- 原物理桶快照
 object_key TEXT NOT NULL, -- 完整路径快照
 name TEXT NOT NULL, -- 文件名
 content_type TEXT NOT NULL, -- 媒体类型
 size INTEGER NOT NULL, -- 字节数
 sha256 TEXT NOT NULL, -- 内容校验
 status TEXT NOT NULL, -- pending/ready/deleting/deleted
 request_key TEXT NOT NULL UNIQUE, -- 幂等键
 created_at TEXT NOT NULL -- UTC 时间
);
CREATE INDEX files_location ON files(space_id, object_key);
CREATE INDEX files_owner ON files(owner, id);
CREATE TABLE audit (
 id INTEGER PRIMARY KEY AUTOINCREMENT, -- 审计序号
 actor TEXT NOT NULL, -- 操作者
 action TEXT NOT NULL, -- 操作类型
 target TEXT NOT NULL, -- 目标 ID
 created_at TEXT NOT NULL -- UTC 时间
);
