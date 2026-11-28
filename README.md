# 邮轮离岸消费的家庭限额与航次关账

一个家庭共用一份船上消费押金：父母在船上缩额、小孩腕带只可在部分门店使用，岸上合作点还能用离线券结账。岸上终端与船上账本偶尔失联，所以航次结束不能简单把各商户账相加。

本服务把每笔钱分成三本账：

- **已发生**：已收到且校验通过的消费，减去商户已按原币确认的退款；
- **仍被占用**：已签发但终端尚未封存确认的离线承诺，继续占住额度；
- **应退**：已确认可退的余额，以及等待商户确认的退款项。

旅客与值班财务读同一份账；岸上商户只看得到自己站点的销售、应收和需更正的记录。

## 本地运行

需要 Node.js 22.23.4，依赖均为标准库。

```sh
npm test                 # 协议、账务与 HTTP 接口测试
npm start                # 启动对接方模拟器，默认 http://127.0.0.1:4100
npm run start:ledger     # 装入 fixtures 里的 Q25/F18 并启动航次账服务，默认 :4200
npm run demo             # 回放样例航次，打印已发生 / 占用 / 应退与商户可见范围
```

对接方模拟器读取 `fixtures/partner-http.json`，按路径顺序重放响应；`GET /health`、`GET /__simulation/requests`、`POST /__simulation/reset` 用于联调。

## 账务规则

**额度与腕带。** 子腕带有销售类别、个人上限、可用门店与禁用时段。在线消费与尚未结清的离线承诺合计不得超过家庭可用金额；离线承诺占住的是专用额度，不会因为在线消费而重复释放。停用子腕带后在线立刻拒绝新购；终端尚未确认停用前，已签发的离线承诺继续占住，不能给另一终端新用。

**离线券。** 只允许在签发它的终端、核定货类、原币和兑换窗内使用；落在腕带禁用时段也拒绝。窗口过后，若终端同步仍不足以确认旧券是否用过，财务视图把承诺标为 `unsettled` 并继续占住，既不算消费也不算未用。只有“已确认停用 + 明确封存该券 + 水位覆盖范围内流水无缺口”三者同时成立才释放占用。水位是独立确认，不替代缺失流水。

**汇率。** 船岸费用按交易当时生效的已公布航次汇率折成人民币分，单笔向上取整；`voyage.fx` 支持固定汇率或带 `from` 的生效时间表。迟到回执按原交易时间计价，不因跨入下一航次改价。航次登记后不能静默换一组汇率。

**退款。** 岸上退货先按原销售、原币、原商户确认；未确认的退款不计入实际入账，也不释放家庭占用。完整退货冲回原人民币分值，部分退货按原交易汇率折算。离船时可先退未涉争议的押金，占用中的离线承诺和待确认退款不参与可退金额。

**关账与调整。** 关账快照永久可查。之后补到的离线流水折抵尚留在账上的款，并作为 `adjustments` 里的独立调整保留；多笔共同出资时，任何退款都必须指明原出资渠道。

**重复与冲突。** 同一站点序号的重复上传只入账一次；同序号内容不同则记 `SEQUENCE_CONFLICT`，不覆盖已收流水。同一销售号金额或站点不同也走更正，不静默丢弃。

## 代码结构

| 文件 | 作用 |
| --- | --- |
| `src/ledger.mjs` | 航次账核心：额度、腕带、离线承诺、流水幂等、退款确认、关账、商户视图 |
| `src/money.mjs` | 外币最小单位与人民币分的换算、时间窗判断 |
| `src/errors.mjs` | 带业务码的 `LedgerError` |
| `src/partner-client.mjs` | 对接方 HTTP 协议客户端（终端同步、商户退款查询） |
| `src/scenario.mjs` | 读取 fixtures，按“真正送达批次”回放业务 |
| `src/server.mjs` | 航次账 HTTP 接口与权限受限的视图 |
| `sim/partner.mjs` | 按合约重放的对接方模拟器 |
| `sim/seed.mjs` | 把 `voyage.json` 装进一个新账本 |
| `sim/demo.mjs` | 样例航次完整演示 |

## HTTP 接口

所有金额均为人民币分。错误体为 `{ error, code, details }`；参数错误 422，业务冲突 409，找不到 404，对接方故障 502。

| 方法与路径 | 作用 |
| --- | --- |
| `GET /health` | 服务存活 |
| `GET /finance` | 财务总览：账户、承诺、更正、站点水位 |
| `GET /sites/:site` | 商户视图：仅本站销售、退款状态、应收与更正，不含家庭其他成员信息 |
| `POST /sites/:site/sync` | 经对接方取回终端水位并应用 |
| `GET /voyages/:voyage/families/:family?at=` | 家庭账：已发生、占用、可退、未结承诺、退款与调整 |
| `POST /voyages/:voyage/families/:family` 或 `.../contributions` | 家庭共同出资，记录出资人与渠道 |
| `POST /voyages/:voyage/families/:family/online` | 在线消费 |
| `POST /voyages/:voyage/families/:family/permits` | 签发离线承诺 |
| `POST /voyages/:voyage/families/:family/permits/:ref/revocation` | 停用离线承诺（连带子腕带） |
| `POST /voyages/:voyage/families/:family/bundles` | 接收岸上终端流水 |
| `POST /voyages/:voyage/families/:family/refunds/:sale/confirmation` | 商户退款确认（`applied` / `unconfirmed`） |
| `POST /voyages/:voyage/families/:family/settlement` | 关账并先退未涉争议押金 |
| `POST /voyages/:voyage/families/:family/payouts` | 指定金额退款，需符合原出资渠道 |
| `POST /voyages/:voyage/families/:family/late-funds` | 关账后补款，仍经原出资渠道并记独立调整 |
| `POST /voyages/:voyage/families/:family/bands/:band/cap` | 船上收紧子腕带额度，不能压到已发生与未结承诺之下 |

## 业务资料

- `fixtures/voyage.json`：航次、汇率、家庭资金、子腕带、离线承诺、终端批次与账户事件。
- `fixtures/terminal_bundles.json`：岸上终端按顺序导出的消费与退货；是否真正送达以 `deliveredBundles` 的批次序号为准。
- `fixtures/partner-http.json`：对接路径、样例请求与顺序回执。

样例 Q25 的结论：重复批次只算一次；5000 分消费在关账后补到，成为独立调整；剩余 5000 分离线承诺在终端确认前保持未结；商户未确认的退货不抵实际消费。
