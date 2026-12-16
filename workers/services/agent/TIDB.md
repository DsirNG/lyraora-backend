# Agent 数据库迁移到 TiDB Cloud Starter（原型）

状态：本地原型，未部署、未合并、未推送。默认 `AGENT_DB_PROVIDER=d1`，行为与现在完全一致；
切到 `tidb` 后，同一批 mapper、同一批 SQL 改走 TiDB。真实实例（TiDB v8.5.3）影子验证已完成两步：
基线 schema 26 表、生成列、upsert、JSON_EXTRACT、cron outbox、条件更新语义均通过；
唯一失败是 `JSON_TABLE` 被 TiDB 拒绝（官方文档列为 unsupported），已改用数字序列表展开（见下），
待在真实实例复验。

背景：D1 免费版单库 500MB、行读写额度已经限制 agent 服务。TiDB Cloud Starter 免费实例
（Singapore）提供 5GiB 行存 + 5GiB 列存 + 每月 5000 万 RU，spending limit 设为 0、无绑卡时
超额只会限流/暂停，不会扣费。代价是 MySQL 方言迁移，本文记录全部处理方式。

## 架构

```
Controller -> Service -> Interface -> Mapper (SQL 不变, 仍是 SQLite 写法)
                                          |
                                   resolveAgentDb(env)
                                    /              \
                          AGENT_DB_PROVIDER=d1   AGENT_DB_PROVIDER=tidb
                                env.DB (D1)      TiDBD1Binding
                                                    |  tidb-sql-translator.ts  方言翻译
                                                    |  事务内模拟 RETURNING / changes /
                                                    |  触发器 / FK 级联
                                                 @tidbcloud/serverless (HTTP)
                                                    |
                                              TiDB Cloud Starter
```

- `src/mappers/agent-db.ts`：provider 选择。`d1`（默认）原样返回 D1 binding；
  `tidb` 要求 Worker secrets `TIDB_HOST/TIDB_USERNAME/TIDB_PASSWORD/TIDB_DATABASE`
  或 `TIDB_DATABASE_URL`，缺失直接报错，绝不静默回退。凭据不进源码、不进日志、不进错误信息。
- `src/mappers/tidb-sql-translator.ts`：SQLite -> MySQL 方言翻译，只覆盖 agent 实际用到的
  方言面（见下表），超出范围抛错而不是生成错误 SQL。
- `src/mappers/tidb-d1-binding.ts`：实现 mapper 依赖的 `D1Binding` 接口
  （`prepare/bind/first/all/run/batch`），用交互事务模拟 D1 语义。
- 接线点：`agent-run-graph.ts`（含 cron sweep）、`index.ts`、图片/PPT Durable Object、
  task-transfer DO、附件 smoke test、weather 限流。Queue consumer 走同一 graph。
- **控制面留在 D1**：runtime settings（`admin_runtime_settings` 等）、health/readyz、
  control-transfer 仍用 `env.DB`。它们数据量小、且审计触发器在 TiDB 无对应物（见硬问题）。
  这是混合部署，不是把 D1 全部搬走。

## D1 使用面盘点（878f580）

- 33 个 migrations，27 张表，4 个触发器，约 255 处 `prepare(`、23 处 `batch(`，
  分布在 16 个 `d1-*-mapper.ts` 以及 gallery、weather、image trace、task-transfer、
  stale-run recovery。全部可抽取的完整 SQL 已用翻译器冒烟验证（本次抽取 264 条）：
  无 SQLite 残留 token、无 `JSON_TABLE`、占位符绑定经 paramOrder 精确映射。
- 方言点及处理：

| SQLite | 出现 | TiDB 处理 |
|---|---|---|
| `strftime('%Y-%m-%dT%H:%M:%fZ','now')`（含 `+5 minutes`） | 66 | `DATE_FORMAT(UTC_TIMESTAMP(3),...)` 截到毫秒，格式逐字节一致 |
| `json_extract` | 87 | 类型保持模拟：整数/浮点/布尔(1/0)/文本/JSON 文本/NULL 与 SQLite 一致，非法 JSON 返回 NULL（SQLite 抛错，mapper 均有 `json_valid` 守卫） |
| `json_valid` / `json_type` / `json_object` / `json_quote` / `json_set` / `json_group_array` / `json()` | 33/6/4/2/1/1/2 | 对应 MySQL JSON 函数；返回文本处 `CAST(... AS CHAR)` 避免驱动把 JSON 解析成对象 |
| `json_each`（含 path 参数、`j.type='object'`、`wanted.value`、裸 `value`） | 10 | 数字序列表 JOIN + `JSON_LENGTH` 过滤 + `JSON_EXTRACT(arr,CONCAT('$[',n,']'))`（TiDB 不支持 `JSON_TABLE`，LATERAL 仅解析不执行；详见下节） |
| `ON CONFLICT ... DO NOTHING` | 8 | `ON DUPLICATE KEY UPDATE col=col`：重复时 rowsAffected=0，其他约束错误照常抛（不用 INSERT IGNORE） |
| `ON CONFLICT ... DO UPDATE SET excluded.x [WHERE cond]` | 14 | `ON DUPLICATE KEY UPDATE x=VALUES(x)`；条件式 upsert 把赋值包成 `IF(cond, 新值, 旧值)`，条件假时 rowsAffected=0 |
| `RETURNING` | 42 | 事务内预选主键 `FOR UPDATE` -> 写入 -> 按主键 SELECT 返回列；insert/upsert 用 `LAST_INSERT_ID`（upsert 追加 `id=LAST_INSERT_ID(id)`） |
| `.meta.changes` 条件更新冲突检测 | 21 处检查 | SQLite 数匹配行、MySQL rowsAffected 数变更行。adapter 预选匹配行数作为 changes（重复取消等同值更新仍报 1）；upsert 的 2 归一为 1 |
| `instr(a,b)` | 14 | `LOCATE(b,a)` |
| `IS ?` 空安全相等 | 17 | `<=> ?` |
| `GLOB 'tool_*'` | 2 | 转义后 `LIKE 'tool\_%'` |
| `CAST(x AS TEXT/INTEGER)` | 12 | `CAST(x AS CHAR/SIGNED)` |
| `length()`（字符数） | 6 | `CHAR_LENGTH()`（MySQL LENGTH 是字节数） |
| 标量 `max(a,b)` | 4 | `GREATEST(a,b)`；聚合 `max(col)` 不变 |
| `\|\|` 拼接 | 3 | `CONCAT(...)` |
| `INDEXED BY` / `NOT INDEXED` | 3/2 | `USE INDEX (...)` / 去掉提示 |
| `AS MATERIALIZED` CTE | 8 | 去掉（MySQL 无此语法，结果不变） |
| `sqlite_master` 表存在探测 | 2 | `information_schema.tables` |
| `LIMIT -1` | 1 | `LIMIT 18446744073709551615` |
| `LIMIT max((SELECT COUNT(*)...)-N,0)` | 2 | MySQL 禁止 LIMIT 子查询；adapter 在同一事务先求值再绑整数 |
| 同表子查询 UPDATE/DELETE | 3 | 改写为 JOIN 派生表，并重排绑定参数顺序 |
| `+col`、窗口函数、元组 IN、`USING`、CTE | 多处 | MySQL/TiDB 原生支持，不改 |
| 触发器 `agent_turn_retire`、`agent_interrupted_tool_event` | 2 | TiDB 无触发器；adapter 用更新前/后行镜像在同一事务重放 |
| FK `ON DELETE CASCADE` | 会话/消息 | 基线不建 FK；adapter 删除会话/消息时同事务删相同子表 |
| 函数默认值（created_at 等） | 20 表 | TiDB 表达式默认值表达不了；翻译器给省略该列的 INSERT 注入值 |

## json_each 展开（不用 JSON_TABLE / LATERAL）

TiDB 官方文档把 `JSON_TABLE()` 列为 unsupported，真实 v8.5.3 实例也直接拒绝；
LATERAL 派生表在 TiDB 只支持解析、执行报错。所以翻译器把 `json_each` 展开为：

- `JOIN json_each(arr) j` -> `JOIN (数字表 0..1999) j ON j.__n < JSON_LENGTH(arr)`，
  数字表由个/十/百/千位 cross join 生成（不用递归 CTE，无递归深度上限问题）。
- `FROM json_each(arr) [alias]` -> 同一张数字表，长度过滤注入该 SELECT 的 WHERE。
- `j.value` / `wanted.value` / 裸 `value` -> `JSON_EXTRACT(arr, CONCAT('$[', j.__n, ']'))`；
  `j.type='object'` -> `JSON_TYPE(<元素>)='OBJECT'`；`j.key` -> `j.__n`。
- path 参数 `json_each(content,'$.items')`：先 `JSON_EXTRACT(content,'$.items')` 取子数组，
  长度用 `JSON_LENGTH(content,'$.items')`。
- 数组表达式会被重复（长度过滤 + 每个元素引用各一份）；占位符先 token 化再展开，
  `paramOrder` 记录重复映射，绑定精确。`?` 数组（如附件 id 列表）因此会被绑多次，值相同。
- UNION 两分支复用同一别名 `j`（project media 查询）按分支分别解析，各自展开。
- **上限 2000 个元素**：超过只展开前 2000 个。业务数组远小于此（每条消息附件 <=5、
  gallery items、绑定的 id 列表为数百量级），上限高出一个数量级；若未来出现超 2000 的
  数组，先分批或调大数字表，不要默默依赖截断。
- RU 代价：数字表每条查询物化 2000 行再按长度过滤，元素引用会重复求值数组表达式
  （含 `json_valid` 守卫与 JSON 解析）。这些查询是 gallery/project 列表与 id 批量查询，
  不在每轮对话热路径；真实 RU 需在影子验证复验时看 Metrics。若明显偏高，
  可按上下文缩小数字表（列数组上下文上限可降到 256）或把大内容外置后改查元数据表。
- 只支持数组语义：`json_each` 对 JSON 对象迭代成员、对标量的单行语义未模拟，
  当前 mapper 全部传数组。UPDATE/DELETE 中的 `json_each` 直接抛错（无现用例）。

## 基线 schema（tidb/0001_agent_baseline.sql）

等价于 D1 migrations 0001-0033 的最终形态，一次性建在空库上，不要逐条回放 SQLite migrations。

- 类型：自增主键 `BIGINT AUTO_INCREMENT`；0/1 标志 `TINYINT` + 原 CHECK；
  短文本/索引列 `VARCHAR(n)`；JSON 与长内容 `LONGTEXT`（MySQL TEXT 上限 64KB，
  `arguments_json` 已截到 100KB，必须 LONGTEXT）；时间戳保持 ISO 文本 `VARCHAR(32)`，
  排序与比较语义不变。
- 排序规则：全库 `utf8mb4_bin` 保持 SQLite `=` 的大小写敏感；只有
  `agent_project.name` 用 `utf8mb4_general_ci` 对应原来的 `COLLATE NOCASE`
  （差异：general_ci 还对重音不敏感，NOCASE 只折 ASCII 大小写）。
  标题搜索与小写关键词 LIKE 由翻译器显式 `LOWER(...)` 保持原来的不敏感语义。
- 索引：部分索引改全索引（谓词列前置）；两个表达式索引改生成列
  `event_tool` / `event_invocation_id` + 普通索引；outbox 部分索引改生成列
  `dispatch_pending`。生成列需在真实实例上验证 DDL（见硬问题）。
- 不建 FK、不建触发器，理由与替代见上表。唯一约束、CHECK 与 D1 一致；
  MySQL 唯一键允许多个 NULL，与 SQLite 一致（fork_key 等）。
- 种子行：`agent_weather_geocoding_rate_limit` 单例行，与 migration 0010 一致。
- AUTO_INCREMENT 在 TiDB 是分段分配，id 有间隙、跨事务不保证严格递增顺序；
  代码只依赖 id 唯一与同一会话内比较大小，数据迁移时显式导入原 id 并校准起始值。

## RU 预算设计

- cron sweep 每分钟 3 条索引查询（pendingDispatches / pendingApprovalDispatches /
  pendingModelCharges）加逐条 markDispatched，约 4320 次/天，量级远小于一轮 agent
  对话的几十条语句；三条都走 outbox 索引（`dispatch_pending`、`(delivered_at, retry_after)`），
  不扫历史。合并成一条 UNION 查询收益小、形状差异大，未做。
- adapter 为保证 changes 语义，每条 UPDATE 多一次主键/唯一索引预选。点更新代价低；
  这是正确性优先的取舍。若影子验证显示 RU 紧张，可评估驱动是否支持
  CLIENT_FOUND_ROWS 后去掉预选。
- 分页与字段裁剪沿用现有 mapper（LIMIT、substr 截断、只查元数据列），未改产品行为。
- `batch()` 是一次交互事务，但驱动仍逐条 HTTP 执行；批量写省的是原子性不是往返。
  真正的往返合并需要把多行 INSERT 合并，现有 mapper 多为单行语义，未擅自改。
- 大内容外置接口已预留：`src/interfaces/agent-large-content.ts`
  （64KB 阈值，仿 agent_attachment 的 object_key 模式）。尚未接线；
  message/event/tool JSON 是存储与 RU 的主要增长源，接近 5GiB 前应先做这件事
  或做历史归档，而不是删数据。

## 影子验证 -> 切主库 -> 回滚

1. **建库**：在 TiDB 控制台 Connect 处设置 root 密码（或新建最小权限用户），
   用控制台 SQL 编辑器或 mysql 客户端执行 `tidb/0001_agent_baseline.sql`。
   验证生成列 DDL、CHECK、唯一键都能建。
2. **凭据**：`wrangler secret put TIDB_HOST / TIDB_USERNAME / TIDB_PASSWORD / TIDB_DATABASE`
   （或 `TIDB_DATABASE_URL`）。不要把密码发到聊天或写进 wrangler.jsonc。
3. **影子验证**（不切流量）：本地 `AGENT_DB_PROVIDER=tidb` + `.dev.vars` 指向 TiDB，
   跑 agent 测试套件的集成路径与手工冒烟：建会话、claimTurn、工具调用、审批、
   取消、记忆 upsert、项目媒体、cron sweep。用 `EXPLAIN` 核对 outbox 与
   admin report 查询走索引，记录 RU 消耗（控制台 Metrics）。
4. **数据迁移**（切主库前）：冻结写入（现有 `AGENT_CUTOVER_MODE=frozen` 机制）->
   从 D1 导出 27 张表（`wrangler d1 export` 或逐表 SELECT）-> 按表导入 TiDB
   （显式保留 id，导入后校准 AUTO_INCREMENT）-> 校验：逐表行数、主键最大值、
   抽样行内容哈希、唯一键冲突报告。runtime settings 表不迁移（仍归 D1）。
5. **切换**：部署时设 `AGENT_DB_PROVIDER=tidb`。D1 数据保留不动作为回滚源。
6. **回滚**：把 `AGENT_DB_PROVIDER` 改回 `d1` 重新部署。注意切换后 TiDB 产生的新数据
   不会自动回流 D1；回滚窗口内的数据需要人工对账，所以切换应选低峰并先影子验证充分。

## 硬问题与未验证项

- **影子验证进度**：真实 TiDB v8.5.3 已验证基线 schema 26 表、生成列、upsert、
  JSON_EXTRACT、cron outbox、条件更新语义；`JSON_TABLE` 语法被拒绝（官方 unsupported），
  已改为数字序列表展开，待真实实例复验展开 SQL 与 RU。`WITH ... UPDATE`
  （fork 压缩边界一处）、`UPDATE ... AS alias` 相关子查询、驱动事务（beta）仍须实测。
- **ON CONFLICT 目标键**：MySQL 不能指定冲突目标，任何唯一键冲突都会走 upsert 分支。
  agent 的 upsert 插入中目标键是唯一可能冲突的键，例外是 `agent_turn.claim_id`
  （每轮新 UUID，实际不会撞）。若未来新增唯一键需重新审查。
- **runtime settings 审计触发器**：留在 D1 的原因之一。若将来要全量搬走，
  `packages/runtime` 的 settings mapper 需要改成应用层写审计行。
- **延迟**：Worker 在香港（aws:ap-east-1），TiDB 在新加坡，每条语句一次 HTTPS 往返。
  一轮对话几十条语句串行执行，延迟会比 D1 明显；影子验证要测真实轮次耗时，
  必要时把独立查询并行化（现有 batch 已是串行事务，不能简单并行）。
- **驱动 beta**：`@tidbcloud/serverless` 0.3.0，交互事务标 experimental。
  事务失败模式（超时、会话过期）需要在影子验证中观察；adapter 已做 rollback 兜底。
- **BIGINT 解码**：adapter 把 BIGINT/DECIMAL 解码为 JS number，id 超过 2^53 后失真；
  与 SQLite 现状一致，短期无风险。

## 还差什么

1. 在真实实例复验 json_each 展开 SQL（附件数组、`$.items` 路径、绑定 id 列表三种形状）并记录 RU。
2. 把连接信息放进 Worker secrets（密码不要发聊天），做完整影子验证（第 3 步）。
3. 影子验证通过后，再决定数据迁移与切换窗口；部署/合并/推送都需要你另行批准。
