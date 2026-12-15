# 今日爆款与管理面分离：发布与回滚

这是迁移说明，不是生产已切换的记录。配置中心与管理网关均独立发布，不由原有 `deploy:all` 自动创建或切流。操作前确认 Wrangler 当前账号和目标项目，禁止复用业务库，禁止在仓库记录线上 ID、密钥或配置明文。

## 先单独上线今日爆款

1. 使用 dinqor-web 账号检查 Content Automation D1 的迁移列表、备份及待执行项，确认只应用预期的 `0024_hot_topics.sql`。不要以迁移总数替代文件名检查。
2. 在原账号依次发布 Content Automation、Agent、Gateway。保留历史会话容错补丁及已有服务绑定。确认 `/api/hot-topics/boards` 和 `/api/hot-topics/saved` 匿名访问为 401，登录后可查看、收藏、删除，Agent 的 `query_hot_topics`、`save_hot_topic` 可用。先用原兼容版前端验证 `/app?view=hot-topics`。
3. 功能开关默认关闭。数据来源授权核实后在 Content 的运行配置中设置 `HOT_TOPICS_ENABLED`，按需指定 `HOT_TOPICS_AGGREGATOR_URL`。每分钟调度中按 10 分钟刷新周期判断。关闭时保留表与用户收藏，接口返回未启用状态。

## 账号与网络

| 位置 | 组件 | 入口 |
|---|---|---|
| A / dinqor | C 端 Gateway、Core、Agent、Payment、独立 admin-gateway、网关本地 D1 | 现有 API；管理 API 可先用独立 Worker 默认域名 |
| B / dinqor-web | 原 Pages、Content、Integration、Preview | 不迁移现有域名 |
| C / 管理账号 | 独立 Pages、config-center、dinqor-admin D1 | Pages 与 Worker 默认域名可先联调 |

admin-gateway 留在 A 是为了复用同账号绑定及原有鉴权体系，不将 JWT 签名密钥复制到 C。它有独立部署、限流和管理站点来源，仅开放 `/api/admin/`、`/api/auth/`、健康检查。C 的配置中心只接受 Core 的专用服务凭据。后台仍需要 Core 管理员会话及各业务服务在线；并非跨云灾备。C 端仍需自身的 D1、Core 身份服务及相关业务依赖。

## 分阶段切换（不要反序）

1. 在 A 创建独立 `dinqor-gateway-config` D1 并应用 `services/gateway/migrations/0001_gateway_policy.sql`。在所有网关发布环境持久配置 `GATEWAY_CONFIG_MODE=mirror`，通过 `deploy:all --only gateway --skip-bootstrap` 发布，保持原 Core 读取。此模式每 5 分钟同步一次。只核对 `SELECT revision,verified_at FROM gateway_policy`，检查新鲜度、版本与 Core 一致；未初始化或 CORS 为空不能切换。
2. 切换 `GATEWAY_CONFIG_MODE=local` 再发布业务 Gateway，始终保留该模式配置与绑定。冷启动只读自己的 D1，正常请求不再同步获取 Core 策略；缓存 15 秒，后台每 5 分钟核对一次，旧版本与同版不同内容被拒绝。监控同步失败并提前报警。超过 24 小时未校验、库不可用且缓存失效或策略损坏会返回 503，不绕过安全策略。回滚设 `legacy`，保留 D1；不可直接删变量或撤掉绑定。独立管理网关的来源与限流不依赖此快照。
3. C 新建管理 Pages 项目，先确定 HTTPS Origin。A 在业务 Gateway 部署环境设置 `ADMIN_SITE_ORIGIN` 为管理站点精确 Origin（不带结尾斜线），先发布带有 `AdminIngress` 私有入口和独立限流绑定的 Gateway，再单独发布 `services/admin-gateway/wrangler.jsonc`。管理边缘只绑定该入口，不配置 JWT 或集群令牌；管理请求仍依赖 Gateway 与 Core，反向没有依赖。回滚到不包含命名入口的旧 Gateway 之前先撤回管理边缘绑定。C 构建 `npm run build:admin` 前显式设置 `VITE_API_BASE_URL` 为管理网关 Origin，`VITE_WORKSPACE_ORIGIN` 为用户站点 Origin；只上传 `dist-admin` 静态产物，不带原项目 functions。验证登录、非管理员拦截、退出、配置读取与刷新。B 后续以 `VITE_ADMIN_ORIGIN` 指向管理站，`npm run build:client` 上传 `dist-client`，在此之前保持 `npm run build` 兼容入口。回滚为原合并构建。旧网关管理路径暂保留，前端拆分不等于关闭旧 API。
4. C 创建 `dinqor-admin`，应用 `services/config-center/migrations/` 下的 0001 与 0002。使用独立 `RUNTIME_SETTINGS_ENCRYPTION_KEY` 和 `INTERNAL_SERVICE_TOKEN`，发布时为 `CONFIG_SEED_UNTIL` 指定不超过一小时的将来 UTC 毫秒时间戳。只有导入窗口接受 `/internal/v1/seed`，且必须有专用服务认证。只迁移 shared/gateway 两域，不复制 Core 业务数据。记录 Core 的当前版本和 D1 恢复点。
5. A 依次发布 Core（`node scripts/deploy-all.mjs --only core --skip-bootstrap --skip-secrets --skip-migrations`），仅首次导入通过 `CORE_TRANSFER_SECRETS_FILE` 注入仅含 `CONFIG_CENTER_TOKEN` 的临时 JSON，文件用后删除。`CONFIG_CENTER_URL` 始终为 C 的精确 HTTPS Origin。模式顺序如下：
   - `CONFIG_CENTER_MODE=seed` 同步指定 `CONFIG_SEED_UNTIL`，冻结两域写入，继续读原库。每分钟由 Core 直接传输。目标仅向空库执行事务插入，以新密钥重新加密；非空库仅验证。两域必须非空、审计 ID 连续，最多 90 条。窗口到期后不再发送；写锁不会自动解除。失败需明确回滚，不能清空生产表重试。
   - 比对新库 `control_transfer_receipt` 的 `shared_revision,gateway_revision,audit_count,verified_at` 与原库；仅成功回读解密和逐值比较才写回执。确认第二次核验未新增审计行。`readonly` 模式将读请求切到 C，继续禁止写入。验证 Gateway 的 `verified_at` 再次推进。此时如出现故障，尚无新写入，可回滚至已记录的原 Core 版本。
   - 重新发布 C，去掉 `CONFIG_SEED_UNTIL`，保留密钥与 D1。发布 Core 为 `remote` 并持久化该模式与 URL。未配置任何中心变量的旧环境仍读原库。配置不完整、远端故障不回落旧库。Gateway 负责 shared 扇出，核对所有服务并重试失败项。单服务配置和业务数据仍归各自服务所有。
6. 在预发布环境模拟 C 离线，冷启动业务网关、验证 CORS、登录和历史会话，确认管理操作失败但已有有效业务策略仍可用。回滚配置源前冻结写入，先将新版本安全反向同步并校验，再同时移除 Core 的两个配置中心绑定。旧快照不可覆盖更高版本，恢复配置需发布新版本。

## 域名

首轮无需购买域名。独立 Pages 可先用 pages.dev，两个 Worker 可先用 workers.dev。正式环境优先选择对应账号已有 Zone 的自定义域名。Pages 先在项目里关联域名，再按提示配置 DNS；不要把跨账号 Worker 当普通 CNAME。阿里云四个服务可逐个拆为独立子域名，先完成证书、反代、鉴权和业务验收，再切换地址，旧地址留作回滚。相同的源站和 DNS 区域仍有共同故障风险。

- https://developers.cloudflare.com/pages/configuration/custom-domains/
- https://developers.cloudflare.com/workers/configuration/routing/custom-domains/
- https://developers.cloudflare.com/workers/configuration/routing/workers-dev/


## 配置中心离线演练

`pnpm check` 在各服务测试编译后执行 `node --test scripts/control-plane-drill.test.mjs`。用独立 SQLite 实例执行真实迁移，在内存中连接管理入口、业务网关、Core、Agent、Content 与配置中心。登录使用测试账号，Redis 和跨服务网络使用本地替身，不触碰线上数据。模拟配置中心离线后更换网关缓存命名空间，验证用户登录、历史消息、爆款查看/收藏/取消收藏，以及普通用户无权管理、管理员配置操作不可用。恢复后验证共享配置扇出、在管理站发布新 CORS 并以更高版本恢复原策略。此测试不替代生产管理员本人登录，也不执行生产断网。

## 2026-12-14 分阶段发布验收（新加坡时间）

- 配置中心导入时为 shared v3、gateway v4，共 7 条审计。两次重新读取并逐值比对；新库完成重加密。先启用只读转发，业务网关确认同步后关闭导入入口，再启用远端写入。旧 Core 数据仅供历史恢复，不能作为当前配置源。
- 通过独立管理站登录态修改文档和沙箱地址，Agent 本地配置升至 v17；存储地址变更新增 shared v4，5 个消费方都确认同步。管理站重新读取云凭证列表成功。11 个服务就绪，外部服务按各自域名报告。Gateway 策略 v4 的核验时间在远端写入启用后继续更新。
- C 端先发预览再将同一份 `dist-client` 发布到原项目生产分支，保留 Pages Functions。旧 `/admin/*` 只跳往独立站固定入口，不附带查询参数。兼容构建仍能用于前端回滚。后续更新请显式使用 `build:client` 和 `build:admin`，不要用默认兼容构建覆盖已拆分的站点。
- 故障演练在隔离库完成，未主动中断生产。配置回滚通过独立管理入口按最新版本发布原值，不回退版本号。若需要撤回本次外部服务切换，按相反顺序将存储、沙箱、文档 URL 恢复至原 PPT 入口，再验证扇出和服务探测。不要回滚整个 Core 数据库。
- 爆款功能仅在合成榜单上做业务联调，真实生产采集开关保持关闭，未配置热榜聚合服务。启用前需覆盖并确认所有平台来源授权，不仅是聚合接口。
