'use strict';
/**
 * ipc-deps.js —— IPC 域模块的**类型契约**（只有 JSDoc typedef，没有运行时代码）。
 *
 * 为什么单独开一个文件：
 *   `electron/ipc/` 下 15 个域模块共用同一份 `deps`（由 electron/main.js 的 registerIpc() 注入），
 *   也共用同一种注册方式 `handle(channel, fn)`。在 checkJs 下，如果每个文件各自写一遍
 *   `@param {object} deps`，TypeScript 只能看到 `object` / `{}` —— 于是
 *   「Property 'root' does not exist on type '{}'」这类错误会按 handler 的个数复制一遍。
 *   把形状集中描述在这里，各域模块只需一行 `@param {import('./ipc-deps').IpcDeps} deps`。
 *
 * **刻意保持宽松的地方（重要，别收紧）**：
 *   本文件的目标是「让属性名拼错 / 缺属性被查出来」，不是给运行期加约束。
 *   因此 deps 里那些在 main.js 里是**裸透传**的成员（dialog / shell / app / clipboard /
 *   store / getSettings / getWindow）一律标成 any —— 它们背后是没有 .d.ts 的第三方或大型
 *   模块（Electron、store.js），硬标形状会凭空造出一批「本来能跑」的新错误（实测：第一版
 *   收紧 store/getSettings 后错误从 101 涨到 287，全是这类假阳性）。
 *   真正有收益且安全的只有三处：`handle`（泛型，让 payload 免写 any）、`fs`、`path`
 *   （Node 内置模块，有官方类型）。
 *
 * 本文件不含 register，也不被任何模块的运行时逻辑引用：
 *   main.js 用 `fs.readdirSync(ipc).filter(f => f.endsWith('.js'))` 遍历本目录，
 *   对 `typeof mod.register !== 'function'` 的模块直接跳过，所以它被 require 也没有副作用。
 */

/**
 * 统一的通道注册入口（main.js 注入的是 router.route）。
 *
 * **泛型签名是这套标注的关键**：`fn` 的 payload 参数由调用处的**实参**反推，
 * 于是域模块里既不用手写 payload 的 typedef，也不会被一个全局的 `object` 卡死。
 * event 固定为 any：它只被透传给 Electron，域模块从不消费它的成员。
 *
 * @template [T=any]
 * @typedef {(channel: string, fn: (event: any, payload: T) => any, opts?: {ipc?: boolean}) => any} IpcHandle
 */

/**
 * registerIpc() 注入给每个域模块的依赖集合（**唯一真源**：electron/main.js 的 registerIpc）。
 *
 * 只把「确认不会误伤」的成员标成具体类型，其余留给 any 透传 —— 理由见文件头。
 *
 * @typedef {object} IpcDeps
 * @property {IpcHandle} handle 注册通道（= router.route），默认要求已解锁
 * @property {typeof import('fs')} fs
 * @property {typeof import('path')} path
 * @property {any} ipcMain
 * @property {any} app Electron 的 app
 * @property {any} dialog Electron 的 dialog
 * @property {any} shell Electron 的 shell
 * @property {any} clipboard Electron 的 clipboard
 * @property {any} store 台账（electron/store.js，导出面很大，未写完整 JSDoc）
 * @property {() => any} getWindow 当前主窗口（可能为 null，域模块自己判）
 * @property {() => any} getSettings 运行期取值（settings 会被重新赋值，所以传的是函数）
 * @property {() => any} publicSettings 零参：把当前 settings 转成可给渲染层的视图
 * @property {() => any} loadSettings
 * @property {() => any} saveSettings 零参：读函数外的 settings，落 meta 并 persist
 * @property {string} dataDir
 * @property {() => any} resolveDataDir
 * @property {() => boolean} isLocked
 * @property {(value: boolean) => void} setLocked
 * @property {() => void} assertUnlocked 锁定态抛 code='LOCKED'
 * @property {(target: any, moreRoots?: any) => any} assertPathIn 路径归属守卫
 * @property {(target: any, moreRoots?: any) => any} isPathAllowed
 * @property {(target: any) => any} assertReadablePath 只读解析用（多认已归档报告目录）
 * @property {() => any} recordedReportDirs
 * @property {(dir: any) => any} rememberPicked
 * @property {(dir: any) => any} rememberRoot
 * @property {() => any} lastClearedExecPaths
 * @property {() => any} detectJmeter
 * @property {(...args: any[]) => any} jmeterVersionOf
 * @property {(jmxFile: any) => any} launchJmeter 异步版（等 'spawn' 事件才判成功）
 * @property {(...args: any[]) => any} logStartup
 */

module.exports = {};
