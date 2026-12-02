# 委托食品批次台账

品牌方、代工厂和门店可以分别记录办理事实，按产品批次查到当时的委托版本、标签与出货去向。数据保存在本地 SQLite 库。本服务使用约定的办理规则、人工查验资料与合成样本，可用于联调业务流程。

## 启动

使用 Node.js 22.13 或更高版本。首次准备开发环境时按锁文件安装工具依赖。已准备的环境可直接运行：

```sh
npm run build
npm start
```

服务绑定 `127.0.0.1`，端口由 `PORT` 指定，默认 8080。数据库路径由 `COMMISSIONED_DB` 指定，默认 `var/lots.sqlite`。应将数据库及其旁文件放在服务账户私有的目录中。

通过 `COMMISSIONED_STAFF_FILE` 提供本地 JSON 数组，每条记录包含唯一的 `id`、机构编号 `org`、`role` 和至少 24 个字符的随机 `secret`，凭据由部署方生成并保管。岗位有 `registry`（登记台）、`brand`（委托方）、`plant`（生产方）、`lab`（厂内质量组）、`warehouse`（厂内库房或门店）、`regulator`（属地收件台）。属地账号的机构编号是县编号，其他岗位使用其企业或门店编号。未提供人员文件时，只开放健康检查和已有放行批次的公开追溯。

## 办理方式

所有写入走 `POST /commands/<名称>`，正文为 JSON，每条请求须带本岗位生成的 `request` 编号。重发同内容返回原回执。带 `version` 的写入基于读回的当前 `revision`。除工作日日历和报表日期外，时间字段用带毫秒的 UTC ISO 时间。查件接口以 `GET /desk/` 开头。岗位接口都需带 `Authorization: Bearer …`。

| 工作 | 写入命令和关键业务字段 | 回查 |
| --- | --- | --- |
| 登记主体与许可 | `register-party` 用 `party,type,name,address,contact,county`；`grant-permit` 用 `party,permit,categories,validFrom,validUntil`；`revoke-permit` 登记取消生效时间 `effectiveAt`；`update-contact` 变更主体地址与联系方式。 | `party/<编号>`、`compliance` |
| 委托和变更 | `propose-agreement` 指定 `agreement,plant,terms`。条款含 `product,category,brandPermit,plantPermit,validFrom,validUntil,maxUnits,metrics`。每个检验项有 `name,unit,minimum,maximum`。受托方用 `sign-agreement` 签署具体版本及 `fingerprint`。`amend-agreement` 提交新条款，`end-agreement` 带 `effectiveAt,agreementVersion` 锁定终止生效时间和适用版本并关闭新批次登记。 | `agreement/<编号>`、`capacity/<签署版本>`、`relationship/<签署版本>`、`termination/<委托编号>` |
| 终止善后 | 终止后用 `backfill-lot` 补记生效前已生产事实（仅接受 `effectiveAt` 之前的生产并永久标记补记）；双方分别用 `confirm-winddown-stock` 确认未发货、剩余标签、退回和销毁数量；`record-winddown-goods` 按 `shop-return`（门店退件）、`goods-destroyed`（厂内实物销毁）、`line-destroyed`（发货行拒收少件销毁）登记凭据；`destroy-winddown-labels` 单独登记剩余标签销毁；`file-termination-report` 与 `decide-termination-report` 在各自属地完成终止材料的提交、退回、补正和受理；全部待办结清后 `settle-termination` 结案。 | `termination/<委托编号>` |
| 分别申报 | `file-report` 用 `agreementVersion,sentAt,document`，退回重报加当前 `version`；属地用 `decide-report` 登记受理或退回，`set-calendar` 给 `offsetMinutes,working,holidays`。没有配置时使用北京时间和周一至周五。首次送报后保留当次计算的截止日。 | `filings`、`county-history/<委托编号>` |
| 标签核准 | `create-artwork` 指明 `artwork,agreementVersion,brand,plant,customerContact`，两个主体对象填写 `heading,name,address`。双方用 `approve-artwork` 确认同一个指纹，可用 `retire-artwork` 停用。 | `artwork/<编号>` |
| 生产和查验 | `open-lot` 登记 `lot,agreement,agreementVersion,artwork,produced,producedAt,sources`。每个来源有 `supplier,supplierLot,material,quantityGrams`。检验用 `record-inspection`，包含 `inspection,report,collectedAt,readings`，读数采用委托规定的整数单位。实贴清点用 `check-packaging`，含 `proof,printRun,artworkFingerprint,printed,applied,retained,destroyed,witnessedAt,statement`。 | `lot/<编号>`、`sources/<供方>?lot=<来源批次>`、`work` |
| 偏差整改 | 生产方或质量组用 `report-deviation` 登记 `lot,deviation,category,observedAt,observation`。生产方以 `submit-remedy` 交 `performedAt,document,summary`。品牌方在 `review-remedy` 核对材料编号，选择 `accept` 或 `return`。整改后的放行使用相应的新检验和清点。 | `deviation/<编号>`、`deviations` |
| 放行 | 委托方用 `release-lot` 核对 `lot,inspection,inspectionFingerprint,packagingProof`，也可用 `reject-lot` 记录拒绝理由。 | `lot/<编号>`、`lot-history/<编号>?after=…&limit=…` |
| 分拨与收件 | 委托方维护 `add-receiver` 与 `suspend-receiver`；库房用 `dispatch` 指定 `dispatch,docket,receiver,lines`，每行带 `lot,qty,version`。收货方用 `sign-dispatch` 记录 `code,signedAt` 以及每行的 `lot,received,refused`。未签收且无实物处置的发货单可通过 `cancel-dispatch` 撤销。 | `dispatch/<编号>`、`receivers`、`work` |
| 隔离与召回 | 用 `hold-stock` 与 `lift-hold` 管理厂内隔离。委托方用 `raise-recall` 指定 `recall,scope,reason`。范围按 `lot`、`artwork` 或 `source`，用 `ref` 指批号或标签号；以来源召回时另填 `supplier`。厂内以 `confirm-containment` 清点未出货实物，出货件用 `file-recovery` 按发货行、位置和处置凭据记录实物。核对全部数量后用 `close-recall` 结案。 | `recall/<编号>`、`recalls`、`activity?from=…&until=…` |

消费者可用 `GET /trace/lot/<编号>` 查已放行批次当时的标签信息与召回提示。生产、检验、分拨、申报资料通过各岗位的独立入口办理。分拨活动报表按 UTC 日和传入的左闭右开区间统计，拒收与未收到数量分别计入。召回期间无论新旧放行记录，命中的批次均停止分拨。结案保留该批次的召回提示和已确认的处置历史。

## 终止善后工作台

`end-agreement` 不再只是一个状态开关：品牌方或工厂提交终止时必须给出 `effectiveAt` 与当时适用的签署版本 `agreementVersion`，系统校验生效时间不能晚于办理时间、版本与生效时间匹配，且不存在生效时间之后登记的批次。终止成功后同步建立终止台账，`open-lot` 与 `amend-agreement` 立即关闭，已放行批次的查询、追溯和既有分拨不受影响。

工作台入口为 `GET /desk/termination/<委托编号>`，委托双方及任一方属地收件台可查，返回被阻止的办理、仍可办理的入口、每个批次的实物与剩余标签余额、在途/已签收发货行的缺口、全部处置凭据、双方确认与台账的差异、两地终止材料状态，以及按规则汇总的 `openItems`；`openItems` 为空才允许结清。善后规则如下：

- **补记不等于追认**：`backfill-lot` 只接受 `effectiveAt` 之前的实际生产，按生产时间对应的签署版本、核准标签和版本容量入册并标记 `backfilled`；生效后擅自生产的货沿用旧委托编号也无法变成合格存量。
- **在途不自动签收**：终止前合法发出的发货单仍走 `sign-dispatch` 保留实际签收、拒收和少件。未签收的发货单不能登记退件，终止记录不会替门店签收或将货物清零。
- **两类凭据各减各的待办**：门店退件（`shop-return`）增加厂内存量并减少门店持有；厂内销毁（`goods-destroyed`）减少厂内实物；发货行销毁（`line-destroyed`）只结清拒收/少件缺口；标签销毁（`destroy-winddown-labels`）只减少包装清点中的剩余标签，不动货物数量。
- **双方分别确认**：品牌方和工厂各自提交未发货货品、剩余标签、已退回、已销毁数量；工作台同时给出台账余额和逐字段差异，任一方未确认或数字对不上都不能结清。
- **两地申报互不覆盖**：终止材料按品牌方、工厂各自属地分别流转，一县只能决定本县的受理或退回；另一县追加的补正不会覆盖已有受理回执。两份受理回执不能代替库存结清——实物、标签、发货行和双方确认全部归零后，`settle-termination` 才会把终止台账置为结清，结清后拒绝追加任何善后写入。

## 验证

`npm test` 使用临时数据库，覆盖双方确认、地方工作日、标签变更、整改后复检、分拨互斥、签收差异、召回恢复，以及终止生效与版本锁定、补记边界、在途不自动签收、退件与标签销毁分账、两地申报互不覆盖和善后结清。`npm run accept` 在构建后走独立 HTTP 实例，执行委托、检验放行、门店签收、召回和服务重开。测试凭据在进程内临时生成。
