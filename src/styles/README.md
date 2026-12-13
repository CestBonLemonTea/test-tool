# src/styles/ —— 样式片段

`src/styles.css` 由这里的片段按序拼接而成（**别直接改聚合文件，会被覆盖**）。

| 顺序 | 片段 | 内容 |
|---|---|---|
| 1 | `01-tokens.css` | 设计变量 + 基础重置（:root / 滚动条 / html,body）—— 其它片段都依赖这里的令牌 |
| 2 | `02-shell.css` | 应用外壳 + 列表页五区骨架（.app / .sidebar / .nav / .main / .pg-*） |
| 3 | `03-pages.css` | 通用页面与状态组件（.page-head / .panel / .tool-card / .state-* / 各工具页） |
| 4 | `04-antd.css` | antd 局部覆盖 —— **必须排在 03 之后**，否则组件默认样式会把覆盖压回去 |
| 5 | `05-features.css` | 功能区块（代码块、生成代码体检、AI 建议相关） |

## 怎么改样式

1. 改对应片段的 css；
2. 跑 `npm run build:styles`（或 `npm run build:renderer`，它会先拼）；
3. `npm run check` 会校验聚合文件与片段一致 —— 忘了跑构建就是它报错。

## 为什么保留聚合文件

29 个测试套件直接读 `src/styles.css`（它们要的是「完整样式表」这件事本身）。
让它们改读片段没有收益、只有改动面，所以聚合文件留在仓库里，用自检保证不漂移。
