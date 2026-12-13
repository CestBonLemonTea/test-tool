# AI 功能说明（v0.99.1）

> 这份文档回答三件事：**AI 用在哪、怎么用、实际会发生什么**。
> 每个能力都附一段「一次完整调用会经历什么」的预演，按真实代码路径写，不是示意。

---

## 0. 总览

| 能力 | 通道 | 挂载位置 | 一句话 |
|---|---|---|---|
| 失败原因解释 | `ai:explain` | 记录详情（`RecordDetail`） | 给一条失败的测试记录，说清「为什么失败、下一步查什么」 |
| 断言建议 | `ai:suggestAssertions` | 记录详情 + 接口积木面板（`ApiBricksPanel`） | 给接口响应，提几条可勾选的断言候选 |
| 元素定位建议 | `ai:suggestLocators` | 页面元素编辑器（`PageElementsEditor`） | 给页面 + 元素描述，提几条选择器候选，**逐个实时校验** |
| 压测报告解读 | `ai:clusterNotes` | 报告分析页（`ReportPage`） | 给 JMeter 报告的失败聚类，补一段解读注脚 |

**配置入口**：设置 → AI 接入（`AiAccessCard`）：总开关、provider、baseUrl、model、超时（3~60 秒，默认 8）、API Key、「测试连接」。

---

## 1. 失败原因解释（`ai:explain`）

### 怎么用
打开一条失败的测试执行记录 → 点「AI 解释」→ 拿到三段结构。

### 效果
输出**三段**，不是一段话：

| 段 | 字段 | 内容 |
|---|---|---|
| 可能原因 | `sections.causes` | 按可能性排序的原因 |
| 下一步怎么查 | `sections.next` | 可执行的动作 |
| 拿不准的 | `sections.unsure` | 缺信息、有多个互斥解释的 |

第三段是刻意设计的：**不让模型把猜测塞进第一段充数**。

### 预演：一次完整调用会经历什么

```
点「AI 解释」
  │
  ├─ ① 通道：rpc:invoke { method: 'ai:explain', payload: { collection, id } }
  ├─ ② 锁屏门禁：assertUnlocked() —— 锁定态直接拒
  ├─ ③ 读配置 + 查 Key：normalizeConfig(store.getMeta(CONFIG_KEY))
  │     ├─ 没开 / 没配 baseUrl / model → 返回 not-configured（**一个字节都不发**）
  │     └─ 要 Key 但解不出来（换了 Windows 账户）→ not-configured，提示重填
  ├─ ④ 取记录：按 id 找
  │     └─ 找不到 / 集合对不上 → no-record，提示刷新列表
  ├─ ⑤ 外发策略闸门
  │     ├─ 记录标记「禁止外发」→ blocked（"一个字都没发出去"）
  │     └─ 「脱敏后可外发」→ 继续
  ├─ ⑥ 脱敏：每字节过 shareForModel.forRecord，never 字段直接拦、其余先脱敏
  ├─ ⑦ 拼 prompt（shared/aiPrompts.js）：角色 + 三段格式要求 + 脱敏后的记录正文
  ├─ ⑧ HTTP 请求（超时 8 秒）
  │     ├─ 超时 / Abort → code: 'timeout'
  │     ├─ 网络错误 → code: 'network'
  │     └─ 模型没按 JSON 格式回 → 报错并附原始回复片段（截断 200 字）
  └─ ⑨ 成功：{ ok, code:'ok', sections, meta }
        meta = { model, ms, hits（脱敏命中处数）, warnings }
  │
  └─ 界面：渲染三段 + 「AI 来源」标记（AiSourceMark）+ 耗时/命中数
```

**审计**：只记「问过谁、发了多少、命中几处脱敏」，**不落 prompt 正文与模型回复**。

---

## 2. 断言建议（`ai:suggestAssertions`）

### 怎么用
在记录详情或接口积木面板点「建议断言」→ 拿到候选列表 → **勾选的才进流程**。

### 效果
- 输出 `candidates[]`，每条是一条可采纳的断言
- **默认不采纳**：勾了才进流程，不勾完全不影响这条记录
- 没有响应体 / 响应样例时直接拒：`no-response`（"先去把接口跑一次，或者把响应示例补上"）

### 预演：一次完整调用会经历什么

```
点「建议断言」
  │
  ├─ ① rpc:invoke { method: 'ai:suggestAssertions', payload: { collection, id } }
  ├─ ② 锁屏门禁
  ├─ ③ 配置 / Key 检查 ──→ not-configured（不发请求）
  ├─ ④ 取记录 ──→ no-record
  ├─ ⑤ 外发策略 ──→ blocked
  ├─ ⑥ **响应体检查**：这条记录里没有 responseBody / respExample
  │     └─→ no-response（没有响应就没法建议断言）
  ├─ ⑦ 脱敏 + 拼 prompt
  ├─ ⑧ 请求模型（超时 8 秒）
  │     ├─ timeout / network
  │     └─ 回复里找不到 JSON 数组 → 报错 + 原始回复片段
  └─ ⑨ 成功：{ ok, candidates: [...], meta }
        message: "模型给了 N 条候选断言：勾了才进流程，不勾不影响这条记录"
  │
  └─ 界面：候选列表逐条带「AI 来源」标记，勾选后写入编辑器草稿
```

**关键点**：候选**不自动落库**。勾选只是往当前编辑的草稿里加，保存仍走原来的「保存」按钮。

---

## 3. 元素定位建议（`ai:suggestLocators`）

### 怎么用
新建/编辑页面元素 → 卡在「选择器怎么写」→ 点「AI 建议定位」。

### 效果
**这个能力最特殊：候选出来后不是直接给你用，而是逐个实时校验。**

采纳门槛（`AiLocatorPanel` 的 `usable` 判据）：

```
found === 1 && visible === true && !inIframe
```

只有同时满足才能点「采纳」，其余一律**显式写「不能用」+ 原因**（命中 0 个 / 命中多个 / 不可见 / 在 iframe 里）。

### 预演：一次完整调用会经历什么

```
填好页面名 / 页面 URL / 元素描述，点「建议定位」
  │
  ├─ ① rpc:invoke { method: 'ai:suggestLocators',
  │                 payload: { pageName, pageUrl, elementName } }
  ├─ ② 锁屏门禁
  ├─ ③ 配置 / Key ──→ not-configured
  ├─ ④ 页面 HTML 检查：没抓到页面 HTML
  │     └─→ no-html（先让页面元素编辑器抓一次页面再点建议）
  ├─ ⑤ 脱敏（页面名、URL、元素描述都可能带业务信息）+ 拼 prompt
  ├─ ⑥ 请求模型（超时 8 秒）──→ timeout / network / 格式错
  ├─ ⑦ 成功：{ ok, candidates: [...], meta }
  │     message: "模型给了 N 条定位候选：下面逐个跑实时校验，命中唯一一个的才能采纳"
  │
  ├─ ⑧ **逐个实时校验**（复用既有通道，不是新造）
  │     ├─ sniff:start     —— 起浏览器打开 pageUrl
  │     ├─ sniff:highlight —— 用这个选择器去页面里找
  │     └─ 拿回 { found, total, visible, inIframe }
  │
  ├─ ⑨ 判 usable：found===1 && visible && !inIframe
  │     ├─ 通过 → 可点「采纳」
  │     └─ 不通过 → 显示「不能用」+ 具体原因
  │
  └─ ⑩ 采纳：只往编辑器草稿里插一行，**不写库**
        保存仍走编辑器原来的「保存」按钮
```

**为什么这个设计重要**：AI 给的选择器经常"看着对、实际不唯一"。逐个跑真实页面校验，把"能不能用"从模型的话变成页面的事实。

---

## 4. 压测报告解读（`ai:clusterNotes`）

### 怎么用
打开一份 JMeter 报告 → 看失败聚类 → 点「AI 补注脚」。

### 效果
- 输入是**已经聚类好的**失败分组（`clusterList`）
- 输出 `notes[]`：每类补一段解读
- **只批注，不动结论**：message 明确写「只是批注，聚类结论没动」

### 预演：一次完整调用会经历什么

```
打开报告分析页，点「AI 补注脚」
  │
  ├─ ① rpc:invoke { method: 'ai:clusterNotes', payload: { ...聚类数据 } }
  ├─ ② 锁屏门禁
  ├─ ③ 配置 / Key ──→ not-configured
  ├─ ④ 取聚类结果（本地已经算好的，不是让模型聚类）
  │     └─ 没有可批注的类 → no-clusters（"先在报告页把报告解析出来"）
  ├─ ⑤ 脱敏：聚合摘要走 forDigest（字段白名单）+ 错误样本走 forPaste
  ├─ ⑥ 请求模型（超时 8 秒）
  │     ├─ timeout / network
  │     └─ 回复里找不到 JSON 数组 → 报错 + 片段
  └─ ⑦ 成功：{ ok, notes, meta }
        message: "模型给 N 类补了注脚（共 M 类）：只是批注，聚类结论没动"
  │
  └─ 界面：每类失败下面挂一段注脚 + 「AI 来源」标记
```

**注意**：这里用的是 `forDigest`（字段白名单）而不是 `forRecord`（整段脱敏）——因为报告聚类涉及的是聚合数据，只发必要字段。

---

## 5. 共性设计（四个能力都一样）

### 5.1 三道闸门，缺一个都不发请求

| 闸 | 判据 | 返回 |
|---|---|---|
| 配置 | 开关开 + baseUrl + model 齐 | `not-configured` |
| 密钥 | 要 Key 时能解出来 | `not-configured`（提示换账户后重填） |
| 外发策略 | 记录不是「禁止外发」 | `blocked` |

**这三种都是「一个字节都没出去」**，所以**不落审计**。

### 5.2 脱敏
四个能力都走 `shared/shareForModel.js`，但用的函数不同：

| 函数 | 用法 | 谁在用 |
|---|---|---|
| `forRecord` | 整段脱敏，`never` 字段直接拦 | 失败解释、断言建议（记录正文） |
| `forDigest` | 字段白名单，只发必要字段 | 报告聚类（聚合摘要） |
| `forPaste` | 粘贴内容脱敏 | 报告聚类（错误样本） |

**注意**：聚类通道三个都会用到 —— 入参是「已有聚类结果 + 每类 3~5 条错误样本」，所以既有白名单也有整段脱敏，不是单一函数。

### 5.3 审计
只落：**问过谁、发了多少、命中几处脱敏**。不落 prompt 正文，不落模型回复。

### 5.4 来源标记
所有 AI 产出的内容都带 `AiSourceMark`，和人工结论视觉上分开——**不让人误以为 AI 说的就是系统判定**。

### 5.5 错误码全集

**按能力分的完整清单**（每个通道的前置检查不同，别以为四个都一样）：

| code | 含义 | explain | assertions | locators | clusterNotes |
|---|---|---|---|---|---|
| `ok` | 成功 | ✓ | ✓ | ✓ | ✓ |
| `not-configured` | 没开 / 没配 / Key 解不出 | ✓ | ✓ | ✓ | ✓ |
| `no-record` | 记录不在了 / 集合对不上 | ✓ | ✓ | — | — |
| `blocked` | 记录禁止外发 | ✓ | ✓ | — | ✓ |
| `no-response` | 没有响应体 | — | ✓ | — | — |
| `no-html` | 没有页面 HTML（定位建议专有） | — | — | ✓ | — |
| `no-clusters` | 没有失败聚类可解读 | — | — | — | ✓ |
| `timeout` | 超时 | ✓ | ✓ | ✓ | ✓ |
| `network` | 网络错误 | ✓ | ✓ | ✓ | ✓ |

**前 7 个都是「一个字节都没出去」**（所以不落审计）；只有 `timeout` / `network` 是真的发了请求才失败。

---

## 6. 已知短板

1. **没有按能力分级开关**：只有全局 `enabled`。只想用「失败解释」不想用「断言建议」做不到。
2. **审计不记内容**：隐私优先的取舍，但出问题时无法回溯具体请求。
3. **超时是全局的**：四个能力共用一个 `timeoutMs`（3~60 秒），压测报告解读这种可能更需要长超时。

---

## 7. 怎么自己验一遍

```powershell
# 1. 设置里配好 AI（baseUrl + model + Key），点「测试连接」应回绿
# 2. 断网状态下点任意 AI 按钮 → 应回 network（证明真的在发请求）
# 3. 把某条记录的外发策略改成「禁止外发」→ 点 AI → 应回 blocked 且提示「一个字都没发出去」
# 4. 关掉总开关 → 点 AI → 应回 not-configured
```

第 3、4 步是最值得验的：它们证明**闸门真的在拦**，而不是提示文案好看。
