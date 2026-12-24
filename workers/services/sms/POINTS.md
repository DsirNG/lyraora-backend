# 接码账户积分结算（HeroSMS / Bee-SMS）

## C 端约定

- 登录后读取 `GET /api/sms/config` 的 `pointsPerUsd`，固定为 70（1 美元折 7 元，每元 10 积分）。运行时配置 `SMS_PRICE_MARKUP_PERCENT`（0–500，默认 0）表示统一加价百分比，报价与预扣、结算均按加价后的美元基准折算毫积分。账户和订单使用毫积分，1 积分等于 1000 毫积分。
- 购买 `POST /api/sms/activations` 的 JSON 示例为 `{"service":"tg","country":2,"amount":1,"maxPrice":0.5,"requestId":"order-00000001"}`。每次用户确认生成新的 requestId，网络重试沿用原值。编号支持 8 至 96 位字母、数字、下划线和短横线。
- maxPrice 是每个号码的美元上限。每个号码先将上限乘 70000 向上取整为毫积分，再按数量预扣。按上游实际单价逐个结算，少发的号码及差价退回。订单的 costMilli 除以 1000 得到本次激活费用，旧记录可能无此字段。原 price 仍是上游美元报价。
- 续租与重新激活都传 requestId 和 duration。服务端按对应时长的上游选项单独计费。换号沿用当前激活账单。已生效的续租费用不随原激活自动退回。
- 积分不足返回 402。明确拒单自动退回，未收码且上游确认取消退回当前激活扣款。已过期的套餐额度不重新发放。查询余额与流水请沿用账户积分接口。409 或 503 时先查订单和流水，避免用新编号重复购买。

## 运维与核对

先为 Core 应用 0028_sms_points.sql 并发布 Core，再为 SMS 应用 0002_points.sql 并发布 SMS 和 Gateway。检查 SMS 的 CORE_SERVICE_URL 和集群服务鉴权，确认五分钟定时任务已生效。不要在公网注册内部结算路由。

SMS 通过服务鉴权调用 Core 的 `POST /internal/v1/sms/points`，传 userId、key、amount 和 refund。refund 为 null 表示预扣，整数表示累计退款目标。Core 保留批次分配和业务唯一键。重复或乱序的退款不会再次增加余额。

后台重试未确认退款，关闭超过 15 分钟且尚未提交供应商的 NEW 请求，并分批查询非终态订单。仅在上游明确取消后退回激活费用。若供应商响应超时、返回异常价格或补偿取消失败，保留 CALLING，禁止自动重购。按下列查询筛选待核对记录，结合用户、操作、UTC 时间及供应商账单人工核对。不可仅因超时判定失败。

```sql
SELECT key,user_id,request_id,operation,amount,state,target,sent,created_at
FROM sms_charge
WHERE (state='CALLING' AND created_at<datetime('now','-15 minutes')) OR target>sent;
```

确认未成交或已全额撤销后，仅将对应 CALLING 行条件更新为 FAILED、target=amount，由后台向 Core 发送退款。已成交但未落单的记录需先核清上游订单归属和实际金额，再补录或撤销。不得直接修改账户余额。

## 多供应商补充

- 订单记录新增 `provider`（`herosms` 或 `bee`），`POST /api/sms/activations` 可传 `provider` 指定线路（默认 `herosms`），`GET /api/sms/offers?provider=` 按线路查询报价。
- Bee-SMS 通过兼容接口 `handler_api.php` 下单，本地账本 ID 以 `bee_` 为前缀，上游 `order_id` 去前缀调用。Bee 仅支持单码订单：未出码取消退积分，出码即完成不可取消；不支持换号、语音、复用和按小时续租。
- 供应商错误处理区分确定性拒单（`NO_NUMBERS` 等，退款）与不确定结果（超时、`SERVER_ERROR`、响应缺字段，保留 CALLING 人工核对）。
