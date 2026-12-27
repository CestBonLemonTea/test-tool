# MCP 只读查询服务（scripts/mcp-test-tool.cjs）

给外部 AI agent 用的一个**只读** MCP 服务：把测试工作台里的库（网站、接口、SQL 片段、执行记录、页面元素）查出来，不提供任何写操作。

- 传输方式：stdio（标准输入输出，一行一条 JSON-RPC 2.0 消息），不开端口、不联网。
- 数据来源：`<数据目录>\data.db`（SQLite）。服务只读，永远不写这个文件。
- 工具数量：6 个。

## 安全边界（先看这段）

1. **只读**：`data.db` 被拷到临时文件后加载，加载完立刻删副本；原库不加锁、不改 mtime、不产生 `.lock`。
2. **密钥打码**：`password / token / secret / cookie / apiKey` 这类字段一律替换成 `***`。
3. **URL 打码**：URL 只保留协议和路径，主机名替换成 `host-1`、`host-2`……
4. **禁止外发的记录会被拦**：记录里标了 `sharePolicy: 'never'`（或 `blocked: true` 之类）时，服务只回一句「这条记录标记为『禁止外发』，已拦截」，**不返回任何内容**。
5. **不缓存、不落盘**：每次工具调用都重新读一次库，没有常驻状态。
6. **有锁屏 PIN 时默认不服务**：库里设过 PIN 锁屏密码时，MCP 直接拒答；只有显式设置 `TT_MCP_ALLOW_PIN=1` 才放行（等于明确接受绕过锁屏，结果里会带警告）。

> 打码和拦截的具体规则来自 `shared\redact.js` 与 `shared\sharePolicy.js`。如果这两个文件缺失或被改坏，服务会降级为「最保守」模式（照样打码、照样拦 never），并在结果里附一条 `warnings` 说明。

## 怎么配

### Claude Code

命令行加一次就够（把路径换成你本机的）：

```
claude mcp add test-tool -- node D:\AI_Workspace\Project\test-tool\scripts\mcp-test-tool.cjs
```

或者写在项目根的 `.mcp.json` 里：

```json
{
  "mcpServers": {
    "test-tool": {
      "command": "node",
      "args": ["D:\\AI_Workspace\\Project\\test-tool\\scripts\\mcp-test-tool.cjs"]
    }
  }
}
```

### DSH

在 MCP 配置的 `mcpServers` 段里加同样一块：

```json
{
  "mcpServers": {
    "test-tool": {
      "command": "node",
      "args": ["D:/AI_Workspace/Project/test-tool/scripts/mcp-test-tool.cjs"],
      "env": { "TT_DATA_DIR": "C:/Users/<你>/AppData/Roaming/测试工作台" }
    }
  }
}
```

两个可选环境变量：

| 变量 | 作用 |
| --- | --- |
| `TT_DATA_DIR` | 指定数据目录。不写就按平台规则找：便携版取 `<exe目录>\data`，否则取 `%APPDATA%\测试工作台` |
| `TT_MCP_FORCE_DEGRADE` | 设成 `1` 时强制走「脱敏模块缺失」的降级路径，只用来验证降级行为 |

数据目录里没有 `data.db` 时：`initialize` 仍然正常握手（免得客户端连不上），但每个工具调用都会明确回「找不到 data.db，先打开测试工作台跑一次」。

## 6 个工具能问什么

### 1. `search_records`

> 「有没有跟退款有关的记录？」

在 `title / data / tags` 里做 LIKE 模糊搜，最多回 20 条。每条只给 `{id, collection, title, updatedAt, summary}`，`summary` 是从 data 里挑 2–3 个关键字段拼的一句话，**不返回整包 data**。

参数：`query`（必填）、`collection`（可选，限定集合）。

### 2. `get_record`

> 「把 `r_xxx` 这条记录完整给我。」

按 id 取整条记录（字段 + 脱敏后的 data）。被标成禁止外发的会直接被拦。

参数：`id`（必填）。

### 3. `list_records`

> 「apis 里都有哪些记录？」

按集合列标题，默认 20 条，上限 50。只回 `{id, title, updatedAt}`，不带 data。

参数：`collection`（必填）、`limit`（可选）。

常用集合 key：`sites`（网站）、`apis`（接口记录）、`sqls`（SQL 片段）、`runs`（测试执行）、`pages`（页面及其元素）、`flows`（流程模板）。权威列表在 `shared\collections.js`。

### 4. `get_element`

> 「登录页那个用户名输入框用的什么定位方式？」

返回元素的定位表达式（selector）、定位方式（css / xpath）和最近一次校验结果。元素数据存在 `pages` 记录的 `data.elements` 里（老库兼容 `elements` 集合）。

参数：`id` 或 `name`（至少给一个；`name` 支持子串匹配）。

最近校验结果平台本身不落库，所以通常是 `available: false` 加一句说明——这不是出错。

### 5. `get_jmx_detail`

> 「那个压测脚本的线程组、采样器、断言、CSV 是怎么配的？」

返回 JMX 记录的 `data`，并把线程组、采样器、断言、CSV 数据集的数量单独列出来。

参数：`id` 或 `name`（至少给一个）。

**注意**：平台目前不把 JMX 解析结果写进数据库（只在界面上即时解析），所以这个工具多数情况下会明确回「数据库里没有 jmx 记录」。这时它不会瞎编，只会告诉你去界面上看。

### 6. `search_cases`

> 「用例索引里有没有登录相关的？」

在 `cases` 集合里搜，返回标题 + 模块 + 路径。

参数：`query`（必填）。

**注意**：`cases` 也是界面上扫描 markdown 生成的镜像，不落库。所以这个工具和 `get_jmx_detail` 一样，查不到时给的是明确结论而不是空数组。

## 返回形状

所有工具的结果都是 MCP 标准形状：

```json
{ "content": [{ "type": "text", "text": "{ ... JSON 字符串 ... }" }] }
```

出错（记录不存在、被拦截、找不到库）时额外带 `"isError": true`。结果里如果出现 `warnings` 数组，说明发生了打码或降级，具体原因写在里面。

## 自测

```
npm run test:one -- test-mcp-server.cjs
```

45 条断言，覆盖握手、工具清单、脱敏、拦截、只读性（mtime / 大小 / 无 `.lock`）、空数据目录负向对照、降级路径。
