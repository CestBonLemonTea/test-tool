/**
 * 路由类型（**唯一事实源**）。
 *
 * ============================================================
 * 为什么从 App.tsx 搬出来
 * ============================================================
 * 以前 `Route` 定义在 App.tsx 里，而各页面的 `onNavigate` 长这样：
 *
 *     onNavigate?: (route: any) => void;
 *
 * `any` 让类型检查形同虚设。v0.74.3 我就栽在这上面：
 * 给「代码生成 → 新建配置」写的跳转是
 *
 *     onNavigate({ kind: 'tool', tool: 'config' })     // 错
 *     正确是 { type: 'tool', key: 'config' }
 *
 * 两个字段都写错，而 `any` 一个字都没拦。用户点下去看到的是
 * 「未知页面：undefined」，我去问才发现。
 *
 * 现在页面从本文件 import `Route`，`onNavigate` 写 `(route: Route) => void`，
 * 同样的错会在 `tsc --noEmit` 阶段就报出来。
 *
 * ⚠️ 为什么不能留在 App.tsx：页面 import App.tsx 会把整个页面树拉进循环依赖
 * （App → 页面 → App）。类型放独立文件，谁都能 import、没有副作用。
 */

/** 跨页跳转时要带过去的「焦点」（在目标页里高亮/定位到某一条） */
export type Focus =
  | { kind: 'record'; collection: string; id: string }
  | { kind: 'case'; filePath: string; caseTitle: string }
  | { kind: 'logRun'; collection: string; payload: any };

type FocusHolder = { focus?: Focus | null };

/**
 * 路由：判别联合。`type` 是字面量，switch 里能真的收窄；
 * 写错键名（哪怕在 JS 里拼错一个字母）也不会静默空白 —— 会落到 default 的 PageMissing。
 */
export type Route =
  | (FocusHolder & { type: 'collection'; key: string })
  | (FocusHolder & { type: 'cases' })
  | (FocusHolder & { type: 'jmx' })
  | (FocusHolder & { type: 'kb' })
  | (FocusHolder & { type: 'notes' })
  /* 需求待办看板（v1.21.0）：集合 todos 的专用页；从快捷窗等地方按 collection 跳过来也会落到同一页 */
  | (FocusHolder & { type: 'todos' })
  | (FocusHolder & { type: 'trash' })
  | (FocusHolder & { type: 'tool'; key: string })
  | (FocusHolder & { type: 'settings' });

/** 页面拿到 `onNavigate` 时统一的签名（可选 —— 不传时就地给提示，不做死按钮） */
export type OnNavigate = (route: Route) => void;
