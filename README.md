# 辅助器具服务站

供基层服务站办理器具适配与借用。受理人员登记申请，评估人员录入尺寸和承载需求，库管检查设备，工作人员可以用一笔预约同时锁定器具与试配时段。试配完成后登记交接回单。归还后的器具需通过检查才能再次预约。已发出停用通知的器具在退回后留在维修区，主管解除通知后还需由库管复检。

## 运行

需要 Node.js 22 或更高版本。构建环境用锁文件安装依赖，执行 `npm run build` 后以 `npm start` 启动服务。服务默认只监听 `127.0.0.1:8080`。

- `STATION_STAFF_FILE` 指向部署者提供的 JSON 数组。每项有 `id`、`station`、`role` 和 `token`；同站编号唯一，令牌由部署者安全生成和保管。角色为 `intake`、`assessor`、`stock`、`dispatch`、`supervisor`。
- `STATION_JOURNAL` 指向站点数据文件，默认 `var/station.json`。将文件放在服务账户独占的本地磁盘上。一个数据文件由一个进程持有，运维时应使用一致的文件路径。
- 除 `GET /health` 外，各路径要求 `Authorization: Bearer …`。令牌绑定站点和角色，业务记录按站点隔离。

## 操作

所有写入使用 `POST /commands/<操作名>` 和 JSON 请求体。每个请求携带客户端生成的 `requestId`。同一工作人员以相同编号重试同一请求时收到原回执。带版本号的操作必须使用当前记录版本，冲突时重新读取业务记录。时间统一使用含毫秒的 UTC ISO 格式。创建申请和器具时的内部编号与实际交接回单编号可以分别管理。

| 业务 | 操作 | 主要字段 |
| --- | --- | --- |
| 受理申请 | `openCase` | `id`、`applicant`（`reference`、`contactChannel`、`district`）、`requestedKind`、`priority`、`targetAt` |
| 记录评估 | `assess` | `caseId`、`caseVersion`、`profile`（`kind`、`minWidthMm`、`maxWidthMm`、`loadKg`、`requiredFeatures`）、`evidence` |
| 登记与检查 | `registerAsset`、`inspect` | 登记时提供 `id`、`serial`、`kind`、`widthMm`、`loadKg`、`features`。检查时提供 `assetId`、`assetVersion`、`passed`、`note`。 |
| 开放时段 | `addSlot` | `id`、`specialist`、`kinds`、`startsAt`、`endsAt` |
| 办理预约 | `reserve` | 申请、器具和时段的编号及版本，即 `caseId`、`caseVersion`、`assetId`、`assetVersion`、`slotId`、`slotVersion`。 |
| 试配和交接 | `fit`、`handover` | 试配记录结果 `satisfactory` 和依据 `evidence`；交接记录 `serial`、`dueAt` 和 `receipt`。两者均携带申请编号和版本。 |
| 归还和清点 | `acceptReturn`、`clearReturn` | 归还核对 `serial`，登记 `receipt` 和 `condition`。清点填写 `passed` 和 `note`。 |
| 停用和解除 | `withdrawAsset`、`clearWithdrawal` | `assetId`、`assetVersion`、`notice`、`reason` |
| 修改、转介和释放 | `correctCase`、`redirect`、`release`、`expire`、`cancelFitting` | 携带申请编号和版本。修改填新截止时间、优先级、联系渠道和原因。转介填接收站与原因。取消与释放记录原因。 |
| 巡回批件 | `openTourBatch`、`settleTourBatch` | 批件 `id`、小组 `group`，可带 `team`、`departedAt`、出发前安排的 `caseIds` 与授权专员 `specialists`；未列专员时按各预约时段专员生成范围。批件打开时按申请锁定的器具生成“已出发未回站”的实物材料。 |
| 试配表接收 | `receiveTourForm`（别名 `acceptTourForm`、`receiveForm`、`submitTourForm` 等） | `batchId`、`formId`（原表编号，配对键）、`kind`（`original`/`correction`）、`revision`（纸面版本，原表为 1）、`caseId`、现场 `specialist`、`fittedAt`、实际 `serial`、`satisfactory`、`evidence`，可选 `profile` 与 `group`、`note`。订正先到自动留待配对；重复同内容按重复交来登记。 |
| 实物回站与清点 | `receiveTourGear`、`countTourGear`（别名 `acceptTourGear`、`countGear`、`clearTourGear` 等） | 按 `gearId` 或 `assetId`/`serial` 定位批件实物。回站核对填 `condition`（`clear`/`damaged`/`unknown`）；清点填 `passed` 与 `note`，可带 `gearVersion`。 |
| 核查处置 | `resolveTourReview`（别名 `reviewTourForm`、`verifyTourForm`、`resolveTourForm`）、`reconcileTourBatch` | 核查裁决 `decision` 为 `accept`/`reject`（核查中）或 `uphold`/`recheck`（交接后后续核对），可带 `formVersion`、`basisRevision`、`note`。`reconcileTourBatch` 可按 `batchId` 或 `formId` 重跑联合处置。 |

器具类别为 `walker`、`wheelchair`、`bathing-chair`，优先级为 `routine` 和 `urgent`。本服务保存工作人员提交的适配参数，具体参数由站点人员确定。

## 巡回试配批次（离线返站接收）

巡回团队出发前的安排仍由站内既有流程确定：`openCase` → `assess` → `registerAsset`/`inspect` → `addSlot` → `reserve`，一笔预约同时锁定申请、器具与专员时段。出发后，被锁定的器具在返还并完成回站确认之前不计入可用库存，也不能被其他申请预约。

返站后按小组分批交回试配表与实物，用 `openTourBatch` 建立团队批件（`group` 为小组编号，`caseIds` 为出发前安排的申请，`specialists` 为授权专员范围）。批件为每个安排中的锁定器具生成一条实物材料（状态 `out`）。

- **来件确认与配对**：`receiveTourForm` 以 `formId`（原表编号）为配对键，原表与各次订正归入同一份配对记录。订正先到时状态为 `waiting-pair`，只留待配对，不改动申请与资源；原表到达后自动配对。最终依据按纸面声明的最高 `revision` 选取，与到达先后无关；同版本重复且内容一致记为 `duplicate`（重复交来），同版本内容分歧记 `duplicate-divergence`。
- **现场事实核对**：每份表的事实都对照原预约授权核验——实际时间落在预约时段 `[startsAt, endsAt)` 内、实际序列号等于预约锁定器具、现场专员在批件专员范围内、表载适配参数不超出授权器具。出现编号重复但内容分歧、器具与原授权不同、超出窗口、专员超范围或适配范围冲突时，该配对进入 `review`，申请转为 `tour-review`、对应器具转为 `quarantine` 隔离；同一批其他材料按各自状态独立处置，互不影响。
- **核查与交接**：主管用 `resolveTourReview` 裁决。`accept` 表示核实通过并采用指定版本（`basisRevision`，缺省取最高版本）；若实物尚未回站确认，配对先回到 `form-accepted`，待 `receiveTourGear`/`countTourGear` 完成后自动适用该版本。`reject` 释放该申请的预约：申请回到 `assessed`，器具转 `inspection` 由库管复检后才能重新安排，时段按当前时间置为 `cancelled` 或 `available`。核查通过且试配满意、实物确认无误时，系统以表载事实登记 `fitting`（来源 `tour-form`，专员与时间取表现场记录），申请进入 `fitting`、时段置 `used`、实物材料置 `await-handover`；随后仍用既有 `handover` 办理交接，交接凭证不变。
- **三种实物处置**：实物与有效试配共同确认后，满意且清点通过的器具保持锁定、`await-handover`（继续留作待交接）；清点不通过、损坏、核查冲突或与停用通知重叠的器具置 `quarantine`（需要隔离，原因区分为 `review`/`count-failed`/`damaged`/`withdrawal`）；试配不满意的，登记不合格试配并把器具转 `inspection`（经检查可重新安排）。停用通知重叠时保留既有停用链：主管 `clearWithdrawal` 解除后还需库管 `inspect` 复检。
- **交接后的订正**：申请已有交接记录（`on-loan`/`returning`/`closed`）时收到可能推翻原判断的订正，配对进入 `follow-up` 后续核对，不修改既有 `handover` 与原 `fitting`；原交接凭证仍可经 `/custody/receipts/<id>` 按当时内容查询。主管裁决 `uphold`（维持原交接）或 `recheck`（要求返还核对，之后走既有 `acceptReturn`/`clearReturn`）。
- **重启续收**：批件、配对、表页、实物材料与申请/器具/时段的每次处置都在同一本日志中提交；关停重开后状态与已认定事实完整恢复，同一 `requestId` 重试仍返回原回执，可继续接收同批剩余材料。`settleTourBatch` 在所有表配对与实物均有确认或处置后才能结清批件。

## 查询与检查

`/desk` 按角色给出待办，响应额外包含 `tour` 巡回待办（申请侧缺原表配对/核查裁决/交接，器具侧缺回站确认或清点）；`/cases/<id>` 查看申请，`/cases/<id>/plans` 查看适配候选，`/schedule/preview` 用当前库存与时段生成排班预览。预览不占用资源，预约通过写入命令确认。`/stock` 和 `/stock/capacity` 查看器具状态及数量（含 `quarantine` 隔离数量），`/calendar?from=…&until=…` 查看时段，`/exceptions` 查看逾期、待检查记录以及 `tour` 核查/后续核对/待回站实物。`/custody` 按回单追踪交接和归还，`/custody/receipts/<id>` 按编号查询。巡回批件可查 `/tour/batches`（可加 `?group=`）、`/tour/batches/<id>`（每条表页与实物的原记录、结论、处置时间线）、`/tour/forms/<formId>`（配对、 findings、采用版本与原授权快照）和 `/tour/desk`。主管可回查申请或器具记录，以及 `/reports/activity?from=…&until=…` 的办理变化。报表区间左闭右开，当前待办按当前已提交数据计算。

执行 `npm test` 检查业务边界及冲突处理。完成构建后，`npm run accept` 使用临时站点数据走一遍 HTTP 流程，核对预约、停用、退回以及关停重开后的回执；`npm run accept:tour` 走一遍巡回批件的订正先到、重启续收、联合处置、交接与交接后后续核对。
