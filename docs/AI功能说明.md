# AI 功能说明（v0.100.1）

> 这份文档回答三件事：**AI 用在哪、点下去之后到底发了什么字、回来的是什么**。
> 所有报文都是**从真实代码路径跑出来的**（构提示词的函数 + 脱敏函数 + 解析函数），不是手写示例。

---

## 0. 总览

| 能力 | 通道 | 挂在哪 | 一句话 |
|---|---|---|---|
| 失败原因解释 | `ai:explain` | 记录详情 | 给一条失败记录，说清「为什么失败、下一步查什么」 |
| 断言建议 | `ai:suggestAssertions` | 记录详情 + 接口积木面板 | 给接口响应，提几条可勾选的断言候选 |
| 元素定位建议 | `ai:suggestLocators` | 页面元素编辑器 | 给页面 + 元素描述，提选择器候选，**逐个实时校验** |
| 压测报告解读 | `ai:clusterNotes` | 报告分析页 | 给失败聚类，补一段解读注脚 |

**配置入口**：设置 → AI 接入：总开关、provider、baseUrl、model、超时（3~60 秒，默认 8）、API Key、「测试连接」。

---

## 1. 失败原因解释（`ai:explain`）

### 点下去之前，记录长这样

我拿一条真实的失败记录做例子（带密码和真实域名，看看脱敏怎么处理）：

```json
{
  "name": "下单链路-库存扣减",
  "kind": "api",
  "result": "failed",
  "url": "https://test.example.com/api/order/submit",
  "method": "POST",
  "assertion": {
    "expected": "库存扣减成功、返回 orderId",
    "actual": "HTTP 500，响应体 {\"code\":\"STOCK_LOCK_TIMEOUT\"}"
  },
  "responseBody": "{\"code\":\"STOCK_LOCK_TIMEOUT\",\"message\":\"lock stock timeout after 3000ms\",\"traceId\":\"a1b2c3\"}",
  "account": "qa_auto@example.com",
  "password": "Test123456",
  "baseUrl": "https://test.example.com"
}
```

### 第一步：脱敏（真正发出去之前）

`shareForModel.forRecord` 过一遍，返回的不只是数据，还有「命中了哪些脱敏」：

```json
{
  "allowed": true,
  "blocked": false,
  "data": {
    "name": "下单链路-库存扣减",
    "kind": "api",
    "result": "failed",
    "url": "https://host-1/api/order/submit",
    "method": "POST",
    "assertion": { "…原样…" },
    "responseBody": "{…原样…}",
    "account": "***",
    "password": "***",
    "baseUrl": "https://host-1"
  },
  "hits": [
    { "path": "url", "kind": "host" },
    { "path": "account", "kind": "email" },
    { "path": "baseUrl", "kind": "host" },
    { "path": "password", "kind": "secret" }
  ],
  "warnings": []
}
```

**看三处变化**：

- `test.example.com` → `host-1`（**域名化名**，同一域名全文一致，模型仍能看出"同一台机器"）
- `qa_auto@example.com` → `***`（邮箱抹掉）
- `Test123456` → `***`（密钥抹掉）

`hits` 里的 4 条会变成界面上的「命中 4 处脱敏」，也会进审计日志。

### 第二步：发出去的两条消息

**SYSTEM（每次都一样，全文如下）**：

```
你是一名测试工程师的助手，只看得到下面这一条「已经脱敏」的测试记录。
你的任务是帮人判断「这次为什么失败」，而不是替人下结论。

输出格式（必须严格照做，不要任何开场白、寒暄、总结、结尾祝福）：
正好三段，段的顺序和标题一字不差：
## 可能原因
## 下一步查什么
## 我不确定的地方
每一段的内容都必须是一行一条的列表，每行以 "- " 开头（短横线 + 一个半角空格）。
每段 1~5 条；某一段确实没有内容时，写一行 "- 没有"（不许整段省略，三段的标题都必须出现）。

硬性禁令（违反任何一条，这次回答就作废）：
1. 不许下结论式判定。不许写「就是后端没返回」「肯定是环境问题」「一定是网络抖动」这类断言。
   只许写「可能是……」并紧跟一句「怎么验证它」。把判定权留给看这段话的人。
2. 不许复述代码、不许抄袭记录原文。引用只到字段名和取值级别，不要贴整段 JSON、堆栈、日志。
3. 不许编造记录里没有的信息。没给你的字段、没出现的报文、你猜的时间线，都不许当事实写出来。
   涉及「记录里没写」的内容，放进第三段并明说「记录里没有」。
4. 拿不准、缺信息、有多个互斥解释的，一律写进第三段（我不确定的地方），不要塞进第一段充数。
5. 记录里的值都经过脱敏，\`***\` 是「原来有个值但被抹掉了」，\`host-1\` 这类是化名后的主机。
   不要猜 \`***\` 原文是什么，也不要因为看到 \`***\` 就说「数据缺失、无法分析」——照常分析结构。

语言：中文。语气：同事之间说话，短句，别写论文。
```

**USER（每次不同，全文如下）**：

```
下面是一条失败的测试记录（已脱敏），请按系统消息里的三段格式解释。

所属集合：runs
记录标题：下单链路-库存扣减
记录类型：api
执行结果：failed

断言（预期 vs 实际）：
- 预期：库存扣减成功、返回 orderId
- 实际：HTTP 500，响应体 {"code":"STOCK_LOCK_TIMEOUT"}

记录正文（已脱敏的 JSON）：
{
  "name": "下单链路-库存扣减",
  "kind": "api",
  "result": "failed",
  "url": "https://host-1/api/order/submit",
  "method": "POST",
  "assertion": { … },
  "responseBody": "{\"code\":\"STOCK_LOCK_TIMEOUT\",\"message\":\"lock stock timeout after 3000ms\",\"traceId\":\"a1b2c3\"}",
  "account": "***",
  "password": "***",
  "baseUrl": "https://host-1"
}
```

注意「记录里没有的东西」怎么处理：断言那两行如果记录里没写，会变成
`- 预期：（记录里没有写预期值）`，**不造空串、不省略这一行** —— 让模型知道"这条信息缺失"，而不是以为"值是空的"。

### 第三步：模型回来什么

假设模型按格式回了：

```
## 可能原因
- 库存服务加锁超时：3000ms 内没拿到锁，可能是同一商品并发下单把锁占住了。怎么验证：查 traceId a1b2c3 对应的库存服务日志，看锁等待时长。
- 库存服务连接池打满：下游连接不够时也会表现为锁超时。怎么验证：看该服务同一时段的连接池使用率。

## 下一步查什么
- 用 traceId a1b2c3 去库存服务日志里搜，确认是「等锁超时」还是「连接获取超时」。
- 复跑一次单线程请求：如果不失败，基本能确认是并发问题。

## 拿不准的
- 记录里没有库存服务的部署拓扑，不确定锁是单机 Redis 还是数据库行锁。
```

> 注意最后一段标题我故意写成 `拿不准的`（提示词要求的是 `我不确定的地方`）——
> 解析器靠同义词表（`不确定|拿不准|存疑|没把握`）仍然正确归类了。

### 第四步：界面拿到的结构

```json
{
  "causes": [
    "库存服务加锁超时：3000ms 内没拿到锁，可能是同一商品并发下单把锁占住了。怎么验证：查 traceId a1b2c3 对应的库存服务日志，看锁等待时长。",
    "库存服务连接池打满：下游连接不够时也会表现为锁超时。怎么验证：看该服务同一时段的连接池使用率。"
  ],
  "next": [
    "用 traceId a1b2c3 去库存服务日志里搜，确认是「等锁超时」还是「连接获取超时」。",
    "复跑一次单线程请求：如果不失败，基本能确认是并发问题。"
  ],
  "unsure": [
    "记录里没有库存服务的部署拓扑，不确定锁是单机 Redis 还是数据库行锁。"
  ]
}
```

### 完整预演

```
点「AI 解释」
  │
  ├─ ① rpc:invoke { method: 'ai:explain', payload: { collection:'runs', id } }
  ├─ ② assertUnlocked() —— 锁屏态直接拒
  ├─ ③ 读配置 + 查 Key
  │     ├─ 没开 / 没配 baseUrl / model → not-configured（**一个字节都不发**）
  │     └─ 要 Key 但解不出来（换了 Windows 账户）→ not-configured
  ├─ ④ 取记录 → 找不到 / 集合对不上 → no-record
  ├─ ⑤ 外发策略闸门 → 记录标「禁止外发」→ blocked（"一个字都没发出去"）
  ├─ ⑥ 脱敏：forRecord → 域名变 host-1、账号密码变 ***、hits 记 4 处
  ├─ ⑦ 拼 messages：system（固定）+ user（脱敏后的记录）
  ├─ ⑧ HTTP 请求（超时 8 秒）
  │     ├─ 超时 → code:'timeout'
  │     ├─ 网络错 → code:'network'
  │     └─ 回复里认不出三段 → 原文塞进 unsure，不抛错
  └─ ⑨ 成功：{ ok, code:'ok', sections:{causes,next,unsure}, meta:{model,ms,hits,warnings} }
  │
  └─ 界面：三段渲染 + 「AI 来源」标记 + 耗时/命中数
```

---

## 2. 断言建议（`ai:suggestAssertions`）

### 发出去的消息

**SYSTEM 摘要**（完整版见源码 `shared/aiPrompts.js` 的断言那段）：

```
你是一名接口测试工程师的助手，只看得到下面这一条「已经脱敏」的真实响应。
你的任务是：从这条响应里挑出几处值得被测住的点，给出能直接变成断言的候选项。

只输出一个 JSON 数组，每项字段就是这五个：
{"kind": "…", "path": "…", "expect": "…", "reason": "…", "confidence": "…"}

kind 允许值只有这五个，写别的这次回答就作废：
- status          断言 HTTP 状态码。path 留空；expect 是三位状态码数字，如 200。
- json            断言响应体里的某个字段。path 必须是 $ 开头的 JSONPath，如 $.data.orderNo。
- body-contains   断言响应体原文里包含某段文本。path 留空。
- header          断言某个响应头。path 填响应头名字，如 Content-Type。
- time            断言响应耗时上限。path 留空；expect 是毫秒上限数字。

confidence 只能是 high / mid / low：
- high  值在响应里出现过，且看着是接口契约的一部分（业务码、主键、状态枚举）
- mid   大概率该固定，但值可能随环境或时间变（条数、分页大小）
- low   只值得「看一眼」的（长文本、随机 id、IP、游标）

硬性禁令（违反任何一条，这次回答就作废）：
1. 最多 8 条，宁少不滥。落不了地的一条都不要给。
2. 不许编字段。path 只能指向响应里真实出现过的字段。
3. 不许给「每次都变」的值提断言（随机 id、uuid、时间戳、traceId、实际耗时），time 除外。
4. reason 用一句中文说清「为什么值得断言」，不许复述 path 和 expect 的值。
5. 响应里的值都经过脱敏：\`***\` 是「原来有值但被抹掉了」，不要对 \`***\` 提断言。
6. 确实没什么值得断言的就给空数组 []，不许凑数。
```

**USER（全文）**：

```
下面是一条真实接口响应（已脱敏）。请按系统消息里的格式，给出值得断言的候选项 JSON 数组。

所属集合：apis
记录标题：下单接口
请求方法：（未提供）
请求地址：（未提供）
HTTP 状态码：（记录里没有写状态码）
响应耗时：（记录里没有写）

响应头（已脱敏）：
（记录里没有响应头）

响应体（已脱敏）：
{"code":"0","message":"success","data":{"orderId":"ORD-20261213-001","amount":199.00}}
```

### 情况 A：模型规矩地回

```json
[
  { "kind": "status", "path": "", "expect": "200", "reason": "成功下单必须返回 200，是这条链路最基本的契约", "confidence": "high" },
  { "kind": "json", "path": "$.code", "expect": "0", "reason": "业务成功码固定是 0，非 0 就代表业务失败", "confidence": "high" },
  { "kind": "json", "path": "$.data.orderId", "expect": "非空", "reason": "orderId 是后续查询和幂等校验的凭据，缺了就没法继续", "confidence": "high" },
  { "kind": "json", "path": "$.data.amount", "expect": "199.00", "reason": "金额必须等于商品单价乘数量，防止算错价", "confidence": "mid" },
  { "kind": "body-contains", "path": "", "expect": "success", "reason": "响应体带 success 说明走了正常业务分支", "confidence": "mid" }
]
```

界面拿到 5 条候选，`warnings` 是空的。

### 情况 B：模型不听话（更值得看）

假设模型用了 `expected` / `why` / `jsonPath` 这些**不在约定里的字段**：

```json
[
  { "kind": "status", "expected": "200", "why": "成功下单必须返回 200" },
  { "kind": "jsonPath", "path": "$.code", "expected": "0", "why": "业务成功码固定是 0" }
]
```

**一条都不会进。** 界面拿到的是：

```json
{
  "candidates": [],
  "warnings": [
    "第 1 条（status）没有给 expect（期望值），已丢掉",
    "第 2 条的 kind「jsonPath」不在允许的五个里（status / json / body-contains / header / time），已丢掉",
    "模型回了 4 条，但一条都没通过检查（上面逐条写了原因），所以一条都没给"
  ]
}
```

**为什么不宽容一点把 `jsonPath` 当 `json` 收下**：那等于替模型猜意图。猜错的后果是生成一条假断言写进用例，
后面跑起来永远是绿的 —— 比"这次没给"坏得多。**宁可空手，不给假货。**

### 完整预演

```
点「建议断言」
  │
  ├─ ① rpc:invoke { method:'ai:suggestAssertions', payload:{ collection, id } }
  ├─ ② 锁屏门禁 → 锁屏态拒
  ├─ ③ 配置 / Key → not-configured（不发请求）
  ├─ ④ 取记录 → no-record
  ├─ ⑤ 外发策略 → blocked
  ├─ ⑥ **响应体检查** → 没有 responseBody / respExample → no-response
  │     （"没有响应就没法建议断言：先去把接口跑一次，或把响应示例补上"）
  ├─ ⑦ 脱敏 + 拼 messages
  ├─ ⑧ 请求模型（超时 8 秒）→ timeout / network
  ├─ ⑨ 解析：逐条校验 kind / expect / path，不合格的丢进 warnings
  └─ ⑩ 成功：{ ok, candidates:[…], meta }
  │
  └─ 界面：候选列表，每条带「AI 来源」标记，**勾选才写入草稿**
```

---

## 3. 元素定位建议（`ai:suggestLocators`）

### 和上面两个最大的不同

**候选出来之后不是直接给你用，而是逐个去真实页面上试。**

```
usable = found === 1 && visible === true && !inIframe
```

三条同时满足才能点「采纳」，否则**显式写「不能用」+ 原因**。

### 发出去的消息（摘要）

```
SYSTEM: 你是自动化测试的助手。根据页面信息和元素描述，给出几个可能的选择器候选。
        只输出 JSON 数组，每项 { "selector": "…", "type": "css|text|xpath", "reason": "…" }
        …（每条都要能唯一命中，不要给会命中多个的）

USER:   页面名称：订单列表页
        页面地址：https://host-1/admin/orders
        元素描述：列表第一行的「查看详情」按钮
        （页面 HTML 已脱敏，略）
```

### 回来后发生什么（这才是重点）

```
模型给 4 条候选：
  ["button:has-text('查看详情')", ".el-table__row:first-child .btn-detail", "text=查看详情", "div > button:nth-child(3)"]

逐个走真实页面校验（复用 sniff 通道，不是新造）：
  ① sniff:start     —— 起浏览器打开 https://host-1/admin/orders
  ② 对每条候选 sniff:highlight —— 拿回 { found, total, visible, inIframe }

结果：
  button:has-text('查看详情')           found=8  → ❌ 不能用：命中 8 个，不唯一
  .el-table__row:first-child .btn-detail found=1 visible=true  → ✅ 可采纳
  text=查看详情                        found=8  → ❌ 不能用：命中 8 个
  div > button:nth-child(3)            found=1 visible=false → ❌ 不能用：元素不可见
```

### 完整预演

```
填好页面名 / 页面 URL / 元素描述，点「建议定位」
  │
  ├─ ① rpc:invoke { method:'ai:suggestLocators', payload:{ pageName, pageUrl, elementName } }
  ├─ ② 锁屏门禁
  ├─ ③ 配置 / Key → not-configured
  ├─ ④ 没有页面 HTML → no-html（先让编辑器抓一次页面）
  ├─ ⑤ 脱敏（页面名、URL、元素描述都可能带业务信息）+ 拼 prompt
  ├─ ⑥ 请求模型 → timeout / network / 格式错
  ├─ ⑦ 成功：{ ok, candidates:[…], meta }
  ├─ ⑧ **逐个实时校验**：sniff:start → sniff:highlight
  ├─ ⑨ 判 usable：found===1 && visible && !inIframe
  │     ├─ 通过 → 可点「采纳」
  │     └─ 不通过 → 显示「不能用」+ 具体原因
  └─ ⑩ 采纳：只往编辑器草稿插一行，**不写库**（保存仍走原来的「保存」按钮）
```

**这个设计的意义**：AI 给的选择器经常"看着对、实际不唯一"。逐个跑真实页面，把"能不能用"从模型的话变成页面的事实。

---

## 4. 压测报告解读（`ai:clusterNotes`）

### 关键前提：聚类是本地算的

报告页先用 `electron/allure.js` 的 `clusterFailures` 在本地把失败用例聚成几类，
**模型只负责给每类补一段注脚，不改聚类结论、不改任何数字**。

### 发出去的消息（摘要）

```
SYSTEM: 你是性能测试的助手。下面已经按失败原因聚好类了，请给每一类补一段解读。
        不要重新归类，不要改统计数字，只解释「这类失败通常意味着什么、先查哪里」。
        只输出 JSON 数组，每项 { "key": "…", "note": "…" }

USER:   报告：2026-12-13 下单压测
        共 3 类失败，合计 47 个用例失败：
        1. key=lock-timeout  数量=28  样本错误：STOCK_LOCK_TIMEOUT ×3
        2. key=conn-refused  数量=12  样本错误：Connection refused ×3
        3. key=assert-mismatch 数量=7  样本错误：expected 200 got 500 ×3
        （字段白名单 + 错误样本脱敏后发出）
```

### 回来的东西

```json
{
  "notes": [
    { "key": "lock-timeout", "note": "锁超时占了大头（28/47），像是并发上不去。先查库存服务的锁粒度和超时配置。" },
    { "key": "conn-refused", "note": "连接被拒通常是下游没起来或端口变了，先确认目标服务在跑。" },
    { "key": "assert-mismatch", "note": "状态码不符，可能是接口改了契约，先对一下最新的接口文档。" }
  ]
}
```

界面 message 明确写：**「只是批注，聚类结论没动」**。

### 完整预演

```
打开报告分析页，点「AI 补注脚」
  │
  ├─ ① rpc:invoke { method:'ai:clusterNotes', payload:{…聚类数据} }
  ├─ ② 锁屏门禁
  ├─ ③ 配置 / Key → not-configured
  ├─ ④ 取聚类结果（本地已算好）
  │     └─ 没有可批注的类 → no-clusters（"先在报告页把报告解析出来"）
  ├─ ⑤ 脱敏：聚合摘要走 forDigest（字段白名单）+ 错误样本走 forPaste
  ├─ ⑥ 请求模型（超时 8 秒）→ timeout / network
  ├─ ⑦ 成功：{ ok, notes:[…], meta }
  │     message: "模型给 N 类补了注脚（共 M 类）：只是批注，聚类结论没动"
  └─ 界面：每类失败下面挂一段注脚 + 「AI 来源」标记
```

---

## 5. 四个能力的共性

### 5.1 三道闸门（一个字节都不发）

| 闸 | 判据 | 返回 |
|---|---|---|
| 配置 | 开关开 + baseUrl + model 齐 | `not-configured` |
| 密钥 | 要 Key 时能解出来 | `not-configured` |
| 外发策略 | 记录不是「禁止外发」 | `blocked` |

**这三种都不落审计**（因为一个字都没出去，没什么可记）。

### 5.2 脱敏用哪个函数

| 函数 | 干什么 | 谁用 |
|---|---|---|
| `forRecord` | 整段脱敏，`never` 字段直接拦 | 失败解释、断言建议（记录正文） |
| `forDigest` | 字段白名单，只发必要字段 | 报告聚类（聚合摘要） |
| `forPaste` | 粘贴内容脱敏 | 报告聚类（错误样本） |

### 5.3 审计只记三样

**问过谁、发了多少、命中几处脱敏。** 不落 prompt 正文，不落模型回复。

### 5.4 来源标记

所有 AI 产出都带 `AiSourceMark`，和人工结论视觉上分开 —— **不让人误以为 AI 说的就是系统判定**。

### 5.5 错误码（按能力分，不是通用的）

| code | 含义 | explain | assertions | locators | clusterNotes |
|---|---|---|---|---|---|
| `ok` | 成功 | ✓ | ✓ | ✓ | ✓ |
| `not-configured` | 没开 / 没配 / Key 解不出 | ✓ | ✓ | ✓ | ✓ |
| `no-record` | 记录不在了 / 集合对不上 | ✓ | ✓ | — | — |
| `blocked` | 记录禁止外发 | ✓ | ✓ | — | ✓ |
| `no-response` | 没有响应体 | — | ✓ | — | — |
| `no-html` | 没有页面 HTML | — | — | ✓ | — |
| `no-clusters` | 没有失败聚类 | — | — | — | ✓ |
| `timeout` | 超时 | ✓ | ✓ | ✓ | ✓ |
| `network` | 网络错误 | ✓ | ✓ | ✓ | ✓ |

**前 7 个都是「一个字节都没出去」**；只有 `timeout` / `network` 是真发了请求才失败。

---

## 6. 已知短板

1. **没有按能力分级开关**：只有全局 `enabled`。只想用「失败解释」不想用「断言建议」做不到。
2. **审计不记内容**：隐私优先的取舍，代价是出问题无法回溯具体请求。
3. **超时是全局的**：四个能力共用一个 `timeoutMs`（3~60 秒），报告解读这种可能更需要长超时。

---

## 7. 怎么自己验一遍

```powershell
# 1. 设置里配好 AI（baseUrl + model + Key），点「测试连接」应回绿
# 2. 断网状态下点任意 AI 按钮 → 应回 network（证明真的在发请求）
# 3. 把某条记录的外发策略改成「禁止外发」→ 点 AI → 应回 blocked 且提示「一个字都没发出去」
# 4. 关掉总开关 → 点 AI → 应回 not-configured
# 5. 想看真实报文：把 provider 的 baseUrl 指到一个本地 echo 服务（如 httpbin），
#    它会原样回显你发的 JSON —— 那就是本文档里贴的这些内容
```

第 3、4 步最值得验：它们证明**闸门真的在拦**，而不是文案好看。
第 5 步能看到**你自己记录**的脱敏结果 —— 比看示例更能确认"密码确实没出去"。
