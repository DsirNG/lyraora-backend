# 独立 OSS 存储服务

这个 Docker 服务拥有存储空间、加密凭据、功能目录规则、文件物理位置和操作审计。
Agent 保留业务权限与附件记录；它的 objectKey 可以为 storage:<owner>:<fileId>，不再把可过期的签名 URL 当作身份。
业务服务保留权限与领域记录；开启存储中心后，OSS 操作由本服务执行。历史对象保留原桶原路径。

## 部署位置与数据路径

代码位于 backend/storage-service，并不是 Cloudflare Worker。部署目标是国内 Docker host，靠近实际 OSS bucket；
实际生产 bucket 区域和宿主机位置仍需运维核实。本仓库没有写入真实生产地址、bucket 或凭据，也未执行部署。

生成文档：Agent → Markdown/格式/所有者 → 存储服务 → 同机离线 converter → 存储服务 → OSS。
返回给 Agent 的只有文件元数据。PDF/DOCX 不再先下载到香港 Worker 再传回 OSS。
converter 无需联网，继续保持原 internal Docker 网络和只读容器；存储服务同时连接内部网络和可出网网络。
普通用户附件目前仍从现有 Agent 上传入口转交存储服务；图片维持 Content 路径。
Word 预览、用户下载或模型读取原文件属于读取路径，仍可能经过 Worker，不能把本改动理解为所有字节都不跨境。

## 初始化与运行

1. 先启动 document-converter；默认使用 dinqor-document_converter 网络。
   如果使用了自定义项目名，通过 DOCUMENT_CONVERTER_NETWORK 环境变量指定实际网络名称。
2. 将 .env.example 复制为忽略的 .env。填写两个不同的至少 32 字符随机令牌，以及与 converter 相同的 DOCUMENT_CONVERTER_TOKEN。
   STORAGE_ENCRYPTION_KEY 为随机 32 字节的 Base64；可用 python -c "import secrets,base64;print(base64.b64encode(secrets.token_bytes(32)).decode())" 本地生成。
   加密主密钥必须备份到秘密管理系统，丢失将无法解密空间凭据。
3. docker compose build
4. docker compose run --rm storage python store.py init
5. docker compose up -d

init 是首次创建 schema 的显式操作，已有数据库重复运行会报错；不要删除卷来处理这个错误。
数据库版本为 3，SQLite 文件在 storage-data 卷；目前只支持单实例写入。版本 1 已部署的数据库，在新镜像中执行 `docker compose run --rm storage python store.py migrate-rule-names` 后再启动服务。备份时暂停容器后备份数据库和加密密钥，分开保管。
后续结构升级必须提供显式迁移，禁止自动重建生产表。

服务只绑定 127.0.0.1:8090。在宿主机配置 HTTPS 反向代理（或已有隧道）供 Agent 访问；
不要公开 8090 裸端口。代理请求体上限须覆盖实际启用的业务大小（默认种子规则最大 100 MiB）、请求超时至少 100 秒，转发 Authorization，不记录请求头或请求体。
容器没有配置 OSS AK，空间凭据由管理员首次配置后 AES-256-GCM 加密落库。

Agent 运行配置新增四个字段：

- STORAGE_SERVICE_URL：存储服务 HTTPS 根地址，不带路径、查询或凭据。
- STORAGE_SERVICE_TOKEN：内部业务令牌，与服务的同名字段一致。
- STORAGE_ADMIN_TOKEN：管理令牌，与服务的同名字段一致；与业务令牌分开。
- STORAGE_SERVICE_ENABLED：默认关闭；设为 true 才将新文档、非图片附件写入独立服务。

先部署服务并配置 Agent URL 和两个令牌，保持 STORAGE_SERVICE_ENABLED=false。
管理端建立空间和两条规则后，再将开关设为 true。启用后未保存规则的新上传明确失败，不会偷偷回退旧桶。
仅 Agent 的附件 ID 支持关闭新写入后保留托管读取；其他模块见下文的切换说明。
不要移除服务地址和密钥，否则已保存的 storage 文件引用无法读取。

## 管理入口

前端 /admin/storage（/workspace/admin/storage 使用现有路由兼容跳转）由 RequireAdmin 保护。
浏览器 → Gateway 管理员鉴权 → Agent 再次鉴权 → 固定白名单的 /v1/admin 接口。
浏览器的 Authorization 和管理员 ID 请求头不会直接透传，Agent 使用独立管理令牌和已验证 ID。

- RAM 凭据：可保存多组并设置一个全局默认。密钥只写不读，编辑时全部留空表示保留。
- 空间：新增、编辑、选择指定凭据或跟随默认，以及只读连接测试。已有空间内的凭据持续有效，直到管理员明确改用凭据库。
  bucket/region 不可修改；换桶请新增空间，避免历史引用被重解释。仅允许同区域官方 OSS Endpoint。
  上传可选择公网或 internal，下载必须公网；internal 仅在真实网络符合阿里云条件时才能使用。
- 规则：功能 → 空间 → 前缀模板/扩展名白名单/最大字节数/启停。
  模板仅支持 {owner}、{yyyy}、{mm}，UTC 日期，完整 key 在上传时固定保存。
  使用 seed-rules 建立已接入功能的规则；已有规则不会被覆盖。
- 目录：按真实 OSS prefix/delimiter 浏览含历史对象的目录，支持分页、创建占位目录、删除空目录。
  非空目录永远不递归删除；不提供“改名即移动所有文件”的危险操作。
- 文件：按空间和路径前缀分页查询本服务登记的文件，短期签名下载、确认物理删除、核对上传中断记录。
  旧系统的对象可在目录中浏览，尚未登记到本服务的文件不能通过文件表进行删除。
- 审计：最近 100 次配置和生命周期操作，不含密钥、文件内容或签名 URL。

建议 RAM 凭据限制到指定 bucket 和业务 prefixes，按所需配置 PutObject/GetObject/DeleteObject/ListObjects；
ListObjects 的 prefix 条件需允许管理界面实际浏览的范围。连接测试只验证列表权限，不保证上传或删除权限。
不得使用主账号 AK。当前支持 RAM 子账号密钥；未实现 STS 自动续期。
后台删除会使业务引用不可用，因此必须显式确认。下载统一 attachment，HTML/SVG 等主动内容不在管理域内执行。

## 可靠性边界

上传先登记 pending，再请求 OSS，HEAD 校验大小及 SHA-256 元数据后变为 ready。
幂等键有唯一约束，相同内容重试已完成上传返回原 ID；并发或未完成上传返回 409，管理员可核对恢复。
物理删除状态持久化为 deleting，失败可重试；不清除审计和元数据。
pending 超过 5 分钟的残留对象可通过私有删除接口清理；UI 优先提供核对，不自动删除。
暂不提供自动保留期清理、批量历史迁移和目录改名。这些操作应另建持久任务，按复制→校验→切换引用→延迟清理执行。
切勿通过编辑规则伪装成历史迁移。

## 验证

python -m pip install -r requirements.txt
python -m unittest -v test_storage

自动测试使用假 OSS 和本地 HTTP transport，不连接生产 bucket。

## 已有系统切换到存储中心

1. 备份 SQLite 和加密主密钥，构建镜像后执行 `docker compose run --rm storage python store.py migrate-rule-names`。
2. 在管理端登记所有现用桶与历史桶，凭据须有实际前缀的读权限，需要历史删除时也须有删除权限。然后运行
   `docker compose run --rm storage python store.py seed-rules SPACE_ID` 建立十条缺省规则。已有规则（包括禁用状态）保留。
   平台文件的 `*` 沿用原业务接受任意扩展名的行为；收紧规则时用明确的扩展名列表。
3. 配置 `STORAGE_LEGACY_LOCATIONS` 为单行 JSON。每个标识的数组按原服务的桶查找顺序填写，至少一个绑定；`space` 是存储中心 ID，`bucket` 是物理桶名，`prefix` 是真实原前缀。配置不是从新上传规则推断的。
   例如 `{"blog.article":[{"space":"primary","bucket":"primary-bucket","prefix":"article-content"},{"space":"archive","bucket":"archive-bucket","prefix":"article-content"}]}`。
   默认旧前缀：`agent.attachment` → `agent-attachments`；`blog.media` → `photos/blog`（含历史 Agent 图片）；`blog.article` → `article-content`；
   `preview.html` → `blog-html-preview`；`recitation.audio` → `recitations`；`platform.file` → `platform-files`。
   如旧环境覆盖过前缀或服务间使用不同桶，以实际配置为准。
4. 部署存储服务与 Agent、Core、Content、Platform、Preview 的兼容代码；各服务设置 `STORAGE_SERVICE_URL` 和 `STORAGE_SERVICE_TOKEN`。
   管理令牌仅配置于 Agent。Content 的 `CONTENT_MEDIA_PUBLIC_BASE_URL` 必须指向既有 `/api/public/blog/media` HTTPS 入口，以便旧、新图片 URL 保持可访问。
5. 启用前执行 `docker compose run --rm storage python store.py verify-cutover`，检查规则、空间、历史桶对应关系和 OSS 列表权限。
   再用已知的旧对象核对读、签名、旧 URL 和存储中心健康。逐服务启用 `STORAGE_SERVICE_ENABLED=true`，验证新上传落到目标规则配置的空间和目录。
   停用遗留 Worker 的直接 OSS 诊断开关，以管理端空间的连接测试替代。验收后移除旧 Worker 的 RAM 密钥；Agent 更新旧直链仍需保留旧桶名和地址作为识别元数据。
6. 已用托管逻辑键写入的业务对象依赖存储服务映射；不要简单关闭已切换服务的开关或回滚到旧代码。
   先停止该功能的新写入，保持托管读取，再处理回退。Agent 的 `storage:` 附件引用始终需要存储服务地址和令牌。

## 云凭证中心（schema v4）

`/admin/cloud-credentials` 统一管理阿里云 RAM AccessKey；存储空间只选择凭证，号码认证通过固定用途绑定引用同一凭证。列表只返回名称、提供商、引用和修订号，AccessKey 仅写入并按原 AES-GCM 格式加密。存储默认凭证和被空间或号码认证引用的凭证禁止删除；更换号码凭证后才能删除旧凭证。此处管理现有 RAM 密钥，不创建云端 RAM 用户或修改其权限。

升级顺序：

1. 备份 SQLite 数据库和加密主密钥；使用新镜像执行 `docker compose run --rm storage python store.py migrate-cloud-credentials`，将 v2/v3 顺序升级至 v4。新库仍执行 `init`。迁移只补修订号和用途绑定表，不改写原密文，也不自动导入或绑定业务密钥。
2. 先发布存储服务并确认 `/health` 正常，再发布 Core、Agent、Gateway，最后发布前端。Core 配置 `STORAGE_SERVICE_URL`（HTTPS 根地址）、`STORAGE_SERVICE_TOKEN`；导入旧号码认证凭证还需要在 Core 配置 `STORAGE_ADMIN_TOKEN`，与存储服务管理员令牌一致。Agent 继续保留原管理员令牌。
3. 在云凭证中心检查已有存储凭证；可显式导入空间内嵌凭证，导入保留有效密钥并切换为引用，重复操作不重复创建。号码认证可导入旧配置并绑定，或直接选择已有凭证；导入不会覆盖已有绑定。
4. 验证空间连接、文件读写和号码认证后，再清理旧业务 AccessKey 配置。签名、模板、限额等参数仍归业务设置管理；旧 OSS 直连兼容参数保持原作用，不参与本次自动迁移。

Core 未设置存储服务地址时继续使用旧号码认证配置；设置地址后，每次短信请求读取固定用途绑定，无绑定时沿用旧配置。存储服务故障或契约无效会返回 503，不静默切换密钥，因此必须先升级存储服务。回滚前先解除对新代码的依赖并保留原数据库备份；不要把 v4 数据库直接交给旧服务。

`GET /v1/service-credentials/phone-login` 仅允许服务令牌，返回固定用途密钥；POST 仅允许管理员令牌和可信管理员身份，用于 Core 服务端迁移。Agent 浏览器代理不开放此路径，也不存在任意 ID 的解密接口。所有响应均禁止缓存；审计仅记录动作和 ID。

### 沙箱直传构建与验收

默认 `standalone` 构建不依赖相邻仓库目录，保持直传关闭。启用前，在 `storage-service/` 中使用指定的 BuildKit 上下文构建独立候选镜像：

```sh
docker build --build-context sandbox_source=../code-sandbox --target transfer -t dinqor-storage:transfer-candidate .
```

只从该上下文复制 `sandbox_transfer.py`；不要把仓库根目录、生产数据卷或 `.env` 作为构建输入。构建时导入 `sandbox_exchange`，缺少模块会使构建失败。Linux 源码测试可执行 `python -m unittest test_sandbox_exchange test_sandbox_zip`，使用临时数据库和模拟 OSS。

存储服务和沙箱的 `SANDBOX_TRANSFER_ENABLED=1`、Agent 的 `SANDBOX_TRANSFER_ENABLED=true` 是独立开关。只有两个服务都通过双向隔离检查后才能启用 Agent。交换目录 `/exchange/in` 仅存储服务可写，`/exchange/out` 仅沙箱主管进程可写，另一端均只读；专用共享组，目录模式 `2750`、文件 `0640`，执行用户不得保留补充组。双方不能共享存储数据库、凭据或沙箱私有成品缓存。先确认已有 `agent.attachment` 规则允许 ZIP，不要用初始化默认规则覆盖线上配置。

回退时先关 Agent 直传，让在途任务完成，确认没有待恢复的交付，再切换后端。上传状态不明确时只核对原回执，不重新执行脚本或重新提交上传。隔离测试不等同于生产 OSS 写入及附件下载验收。
