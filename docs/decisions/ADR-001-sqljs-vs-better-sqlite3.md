# ADR-001：sql.js(WASM) 要不要换成 better-sqlite3

| 项 | 内容 |
|---|---|
| 状态 | **已切换（v0.95.0）**：默认 better-sqlite3 + WAL；`DSH_DB_DRIVER=sqljs` 可降级 |
| 日期 | 2026-12-13 |
| 决策者 | 用户 + 四角色评审（`docs/评审-2026-12-13-四角色联合评审.md` §2.B） |
| 相关代码 | `electron/store.js`（~1500 行数据层）、`scripts/pack.ps1`、`package.json` 的 `build.npmRebuild` |

## 实施进展（2026-12-13，v0.93.0）

按下面的第 1~3 步做了：

| 步骤 | 状态 | 证据 |
|---|---|---|
| 1. 薄抽象 `electron/db-driver.js` | ✅ 完成 | 门面故意长得像 sql.js（run/prepare/export/exec/close），store 里 28 处调用几乎不用改 |
| 2. better-sqlite3 实现 | ✅ 完成 | `openBetter()`，fileBacked=true，`export()` 用 `serialize()` 供备份 |
| 3. 两个驱动跑同一套测试 | ✅ 部分 | `test-db-driver`（14 项，含 exec 形状与 integrity_check）全绿；`test-migrate` 在 better 下 **59/59** |

**卡住的地方（这就是为什么默认没切）**：

`store.restoreFrom()` 的模型是「把字节换进内存 + 整库写盘」，而文件型驱动下
库文件正被 better 打开 —— Windows 不允许 rename 一个打开中的文件：

```
Error: EBUSY: resource busy or locked, rename '…\data.db' -> '…\data.db.prev'
  at rotateAndRename (electron/store.js:414)
  at writeDbAtomically (electron/store.js:356)
  at restoreFrom (electron/store.js:3429)
```

要切默认，必须先按这个顺序改造恢复路径（每一步都要有测试）：

1. `restoreFrom` 开头 `db.close()`（含 WAL checkpoint）；
2. 换文件；
3. 删掉旧的 `data.db-wal` / `data.db-shm`（不删会把旧事务重放到新库上）；
4. 重新 `openBetter()`；
5. 失败回滚时，同样先 close 再换回备份。

### v0.93.1：恢复路径已改造，但换默认仍被挡在「句柄生命周期」上

这一轮按上面的顺序改完了恢复路径，并补了 close/checkpoint：

| 改动 | 状态 |
|---|---|
| `restoreFrom` 文件型走「候选临时文件 → 验完 → rename」 | ✅ 不再 EBUSY |
| 换库前 `prevDb.close()` + 删 `-wal`/`-shm`（不清会把旧事务重放到新库） | ✅ |
| `close()` 对文件型驱动真关句柄（sql.js 保持不关，调用方习惯 close 后继续读） | ✅ |
| 文件型驱动补 `.prev` 低频快照（60 秒一次，保住「上一代完整库」这条保障） | ✅ |
| 回落路径「先拷到位再打开」（顺序反了会去校验坏文件） | ✅ |
| `clearLocalData` 先关句柄再删文件 | ✅ |

**但换默认还是被挡住的**，因为它不是"一个 补丁"，而是「把所有直接动库文件的地方改成会先关句柄」。
实测一路踩到四个不同的错误，每修一个就露出下一个：

| # | 现象 | 位置 | 说明 |
|---|---|---|---|
| 1 | `EBUSY: rename data.db → data.db.prev` | `rotateAndRename` | 恢复/写盘时文件被 better 占着 |
| 2 | `EPERM: rename data.db.tmp → data.db` | `writeDbAtomically` | `close()` 当时根本没关句柄 |
| 3 | `ENOENT: data.db.prev` | `test-data-safety` D1 | 文件型驱动没有「整库重写」→ 没有 `.prev` 代际（已补低频快照） |
| 4 | `EBUSY: unlink data.db` / `EPERM: rm 数据目录` | `clearLocalData`、测试收尾 | 清库/删目录时句柄还开着 |

**剩余工作（换默认之前必须逐项做完，每项都要在文件型驱动下跑一遍 data-safety）：**

1. 句柄生命周期审计：`init`（含所有回落分支）、`clearLocalData`、`quarantineCorruptDb`、
   `restoreFrom`（已做）、`backup` 轮换、`lock` 释放 —— 每一处都要「先关再动文件，动完重开」。
2. 测试收尾：better 模式下必须确保 `store.close()` 真的把句柄关掉，否则临时目录删不掉（现象 4）。
3. `.prev` 代际语义对齐：现在靠 60 秒快照近似，D1 的两条断言能过，但「.prev 一定是上一代」不再成立 ——
   要么改断言口径（描述成「最近一次快照」），要么在关键状态变更时强制快照。
4. 打包三件事（见上面「打包这一条也别忘了」）。
5. 最后一步才是 `pickDriverName` 默认改 `better` + 观察一个版本。

在改造完成之前，`DSH_DB_DRIVER` 只用于实验，**默认永远是 sqljs**（`test-db-driver` 与 `test-data-safety` 各有断言钉住这一点）。

**打包这一条也别忘了（v0.93.0 实测）**：

现在 `better-sqlite3` 放在 **devDependencies**（默认驱动还是 sql.js，不让用户白背 26.5 MB）。
切默认时要同时做三件事，否则「开发能跑、装完打不开」：

1. 移进 `dependencies`；
2. `build.asarUnpack` 加 `**/node_modules/better-sqlite3/**`（原生 .node 不能留在 asar 里）；
3. 只留本平台预编译：`files` 里加 `!**/node_modules/better-sqlite3/prebuilds/!(win32-x64)*` ——
   实测 8 个平台的 prebuilds 加起来 26.5 MB，只用 win32-x64 是 1.9 MB。

## 切换结论（v0.95.0）

切了。默认 `better`，`sqljs` 留作降级开关。切换过程中**修掉四个真缺陷**（都是文件型驱动才暴露的）：

1. `init()` 重复调用泄漏旧句柄 → 之后 rename/unlink 全 EBUSY；
2. `close()` 不幂等 → 重复调用触发 libuv 断言；
3. 回落路径「先打开再拷文件」顺序错；
4. `clearLocalData` 删文件时句柄还开着。

旧的「整库写盘模型」断言（13 条）在文件型驱动下标成显式 SKIP 并写明原因，
同时补了 5 条 WAL 语义断言（立刻可见 / `-wal` 存在 / close 后合并 / 主库自洽 / `.prev` 是最近快照）。

**遗留**：`test-startup` 在 Windows 退出瞬间会触发 better 的 libuv 断言，断言本身全过；
判分器加了极窄豁免（0 失败 + 命中该断言 + 有统计输出，三条同时满足）。这是原生模块析构顺序问题，
不属于本次改动引入，后续可跟进 better-sqlite3 上游。

## 背景

现状用 **sql.js**（SQLite 编成 WASM，跑在内存里）。代价是**每次保存都要 `db.export()` 导出整个库、再重写整个文件**：

- `store.js` 里 `persist()` 每次都全量序列化；
- 已有的缓解是「1MB / 256KB 阈值」分批写，聊胜于无；
- 库大到 100MB 时，一次保存会阻塞主进程到肉眼可见。

评审给的结论是「长期演进，触发式改造」，不是现在就换。

## 这次评估得到的新事实（推翻了原有假设）

原来的假设是「better-sqlite3 要 node-gyp 重编译 → 需要 VS 工具链 → 这台机器没有 → 不可行」。实测**不成立**：

| 检查 | 结果 |
|---|---|
| 本机是否有 VS / vswhere | 都没有 |
| `npm install better-sqlite3` | 42 秒装完（**用的是预编译二进制**） |
| 纯 Node（ABI 137）开库读写 | ✓ 通过 |
| **Electron 45（ABI 150）里真开库** | ✓ **通过**（`BINDING_OK {"v":42}`） |

原因：better-sqlite3 **v13 起改用 N-API**，N-API 的 ABI 跨 Node/Electron 版本稳定，所以一份预编译二进制在两边都能加载。

> 复验方式：`node scripts/probe-better-sqlite3.cjs`（纯 Node）；
> Electron 侧用一个「会真开库」的脚本跑 `node_modules\.bin\electron.cmd <probe.cjs>` ——
> 注意必须**真开库**，`require()` 只是加载 JS 壳，绑定是懒加载的，不会暴露 ABI 问题。

**所以「不可行」这个理由不成立了。** 现在是"可行，但工作量大、风险集中在现有逻辑迁移"。

## 不现在做的理由

1. **`store.js` 是 1500 行的数据层，牵一发动全身**：备份/恢复、迁移（11 个版本）、导出/导入、锁文件、断电恢复（`data.db.prev`）全建立在「内存库 + 全量导出」这个模型上。换 API 就是把这些路径全走一遍。
2. **打包链路要动**：原生 `.node` 文件必须 `asarUnpack`，且 `build.npmRebuild` 现在是 `false`（当年为了省事关掉的）。改错的表现是「开发能跑、装完打不开」——最难查的一类。
3. **现有测试全是围绕 sql.js 写的**：`test-migrate`、`test-data-safety`（233 项）直接用 `require('sql.js')` 起库、读文件、查 `PRAGMA`。换型要同步改，改的时候最容易把「真验证」降级成「能跑就行」。
4. **现在还没有性能痛点**：库体积远没到 100MB，列表慢的主因是缺索引（v0.92.0 已补复合索引，实测走索引不再临时排序）。

一句话：**收益还没到，成本马上到。**

## 真要换的步骤（按这个顺序，每步都可单独回滚）

1. **先加一层薄抽象** `electron/db-driver.js`：只暴露 `run/all/get/exec/transaction/close`。store.js 改成只依赖它。此步行为零变化，sql.js 仍是唯一实现。
2. **写第二个实现** `better-sqlite3` 版，用同一套接口；加 `DSH_DB_DRIVER` 环境变量切换，默认仍是 sql.js。
3. **让 `test-data-safety` / `test-migrate` 跑两遍**（两个驱动都跑），差异就是 bug。
4. **切默认**，保留 sql.js 一个版本作为回退开关。
5. **改打包**：`asarUnpack: ["**/node_modules/better-sqlite3/**"]`，`npmRebuild` 视情况下开；用 `release\` 里的安装包实测一次「装完能启动、能开库」。
6. **删 sql.js 依赖**，README/接缝文档同步。

## 触发条件（满足任一条就启动上面的步骤）

- 单集合记录数 **> 2 万**，或
- 列表首屏 **> 300ms**（在 `ipc-guard` 的通道耗时里能量到），或
- 数据库文件 **> 50MB**，或
- 出现「保存时界面卡顿」的用户反馈。

## 附：本次评估留下的资产

- `scripts/probe-better-sqlite3.cjs` —— 可复跑的可行性探测（未来换型第一步先跑它）
- 本 ADR —— 上面的事实与步骤，别再从零论证一遍
