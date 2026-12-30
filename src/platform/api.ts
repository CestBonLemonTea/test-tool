/**
 * 渲染进程访问 Electron 主进程的唯一入口。
 *
 * 为什么用 Proxy 惰性取 window.api，而不是 `const api = window.api`：
 *   1. 模块顶层直接取值，一旦 preload 失效（asar 漏文件 / 沙箱策略变化），
 *      拿到的是 undefined，之后每个调用点都以
 *      「Cannot read properties of undefined (reading 'xxx')」炸掉 ——
 *      报错位置和真实原因（预加载没注入）完全对不上，用户只能重启；
 *   2. 顶层直接 throw 更糟：React 还没挂载就抛，整窗白屏，
 *      ErrorBoundary 也接不住（边界只能接渲染阶段的错）。
 *
 * 现在的行为：模块加载永远成功，页面照常渲染；缺失时每个方法返回的 Promise
 * 都 reject 一个 ApiUnavailableError，由调用方 / ErrorBoundary 给出明确文案。
 *
 * ---------------------------------------------------------------------------
 * 【契约类型就在本文件】（评审报告 A5：渲染层契约是 any）
 *
 * 一份 IPC 契约在仓库里有 4 个副本：preload.js / electron/ipc\* / src/mockApi.ts /
 * 本文件。这里不是要把它们合成一个生成器（那是架构决策，另议），而是至少让
 * **渲染层这一侧有静态类型**，并让 mock 与窗口对象在编译期就被比对一次。
 *
 * 冻结的字段见 `RendererApi` 里带「已冻结」标记的那几个方法；
 * 通道名 ↔ 方法名的对照表在 ../api.ts 的 `API_CONTRACT`。
 * 想改这几个通道的出入参：**先改这里，再改 ../api.ts 的 API_CONTRACT，再改 mockApi**，
 * 否则 scripts/test-mock-coverage.cjs 这类文本护栏是发现不了语义漂移的。
 */

/** 预加载脚本没注入时的错误：名字固定，便于 ErrorBoundary 给专属文案 */
export class ApiUnavailableError extends Error {
  constructor(prop: string) {
    super('Electron 预加载脚本没有注入（window.api 不存在），无法调用 ' + prop);
    this.name = 'ApiUnavailableError';
  }
}

/** 判定是否为「预加载缺失」错误（跨打包副本时 instanceof 会失效，用名字兜底） */
export function isApiUnavailableError(e: any): boolean {
  return !!e && (e instanceof ApiUnavailableError || e.name === 'ApiUnavailableError');
}

/* ========================================================================== *
 * 一、数据形状（渲染层契约的单一事实源）
 * ========================================================================== */

/**
 * 集合里的一条记录（主进程 store.hydrate 的产物）。
 *
 * 注意 `deleted_at`：主进程把「删除」实现成软删除（写时间戳），
 * 默认查询会把它过滤掉，但 `includeDeleted` 和回收站通道会带出来。
 * 界面拿它判断「这条在回收站里」，不要自己猜。
 */
export type RecordItem = {
  /** 主键，`r_` 前缀（新记录由主进程生成） */
  id: string;
  /** 集合名（apis / sites / accounts / runs / pages …，见 shared/collections） */
  collection: string;
  /** 标题：主进程按集合的 titleField 从 data 里算出来，空则「(未命名)」 */
  title: string;
  /** 业务字段整包（表单直接提交回来的就是它） */
  data: Record<string, any>;
  /** 标签（落库是逗号串，这里是数组） */
  tags: string[];
  /** 收藏 */
  favorite: boolean;
  /** 0 = 未删除；非 0 = 移入回收站的时间戳（毫秒） */
  deleted_at?: number;
  /** 创建时间（毫秒时间戳） */
  created_at: number;
  /** 最后更新时间（毫秒时间戳） */
  updated_at: number;
  /**
   * 本机解不开的密码字段名（hydrate 时已从 data 里摘掉，不落库）。
   * 界面看到它要给「留空保持不变」的提示，提交时不要带这个键。
   */
  __secretUnreadable?: string[];
};

/**
 * `app:init` 的回包：开机信息（锁状态 + 版本 + 数据目录 + 完整 settings）。
 *
 * settings 里只列了界面一定会读的几个字段；主进程返回的是**全部**设置项
 * （见 store 的 publicSettings），所以这里留了索引签名，别拿它当白名单。
 */
export type BootInfo = {
  /** true = 已加锁，界面要先显示解锁页 */
  locked: boolean;
  /** 应用版本（预览模式下是 `0.1.0-preview`） */
  version: string;
  /** 数据目录绝对路径 */
  dataDir: string;
  /** 本机能不能用系统密钥加密密码字段（false 时降级成 raw: 前缀） */
  encryptionAvailable: boolean;
  settings: {
    /** 自动锁定分钟数 */
    autoLockMinutes: number;
    /** 复制密码后清空剪贴板的秒数 */
    clipboardClearSeconds: number;
    /** 是不是设过 PIN */
    hasPin: boolean;
    [key: string]: any;
  };
};

/** `records:list` 的入参（preload 把 collection 和 opts 摊平成一个对象发给主进程） */
export type ListOptions = {
  /** 关键词：匹配标题 + 标签 + data（密码字段被排除，见 store.searchableDataExpr） */
  keyword?: string;
  /** 标签精确匹配（SQL 里是 LIKE，语义上按单个标签用） */
  tag?: string;
  /** 只看收藏 */
  favorite?: boolean;
  /** 连回收站一起看（默认 false：回收站里的不出现） */
  includeDeleted?: boolean;
};

/**
 * `records:list` 的回包（**已冻结**）。
 *
 * 为什么从裸数组改成对象：主进程有 `LIMIT 5000` 的硬上限，裸数组没法告诉界面
 * 「你看到的是全集还是被截了」。界面于是只能拿列表长度当总数 —— 侧栏角标和
 * 页面行数一旦不同源，就会在同一屏里自相矛盾。
 *
 * 字段含义：
 *   items     这一页拿到的记录（已按 favorite/updated_at 排序）
 *   total     同一过滤条件下的**全量条数**（不受 LIMIT 影响）
 *   truncated 这次是不是被截断了（true 时 items.length < total，界面要明说）
 */
export type ListResult<T = RecordItem> = {
  items: T[];
  total: number;
  truncated: boolean;
};

/** `records:save` 的入参：id 有 = 更新，没有 = 新建 */
export type SaveInput = {
  /** 有就是更新（传了 id 但库里没有主进程会抛 RECORD_NOT_FOUND，见 M8） */
  id?: string;
  /** 集合名，必填（未知集合主进程直接抛 UNKNOWN_COLLECTION） */
  collection: string;
  /** 业务字段整包 */
  data: Record<string, any>;
  /** 标签数组 */
  tags?: string[];
  /** 收藏 */
  favorite?: boolean;
  /**
   * 乐观锁（D10）：客户端读到的 `updated_at`。和库里不一致时主进程**不写库**，
   * 回 `{ conflict:true, current }`（见下方 SaveResult 的说明）。
   */
  baseUpdatedAt?: number;
  /** 显式允许「传了 id 但库里没有 → 用这个 id 新建」（M8 的逃生口） */
  allowCreate?: boolean;
};

/**
 * `records:save` 的回包（**已冻结**）= 保存后的完整记录 + 落盘状态。
 *
 * `persisted` 是本轮新增的：以前存完只返回记录，界面无从知道「到底写进磁盘没有」。
 * 主进程写盘是 400ms 防抖 + 失败只进 debug.log（评审 M 系列），于是用户看到
 * 「保存成功」而文件其实没落盘。现在：
 *   true  = 这次改动已经同步落盘
 *   false = 只在内存里，写盘失败（配合 `persistState()` 看失败原因）
 *
 * 已知缺口：主进程还留着 D10 的乐观锁分支（撞锁时回 `{conflict:true, current}`，
 * 不是记录本体）。目前渲染层没有任何页面用它，所以这里没做成联合类型 ——
 * 谁要接线，先把本类型改成 `(RecordItem & {persisted:boolean}) | SaveConflict`。
 */
export type SaveResult = RecordItem & {
  persisted: boolean;
};

/**
 * `data:persistState` 的回包（**已冻结**，只读通道）。
 *
 * 用途：给「数据到底落盘了没」一个可观测出口（设置页 / 状态条 / 诊断）。
 * 字段含义：
 *   ok        当前是否健康：true = 最近一次落盘成功（没有未解决的写盘失败）
 *   lastOkAt  最近一次成功落盘的时间戳（毫秒）；null = 本进程还没成功落过盘
 *   failedAt  最近一次失败的时间戳（毫秒）；null = 从没失败过
 *   attempts  累计落盘尝试次数（成功 + 失败），用来判断「是不是一直在重试」
 *   lastError 最近一次失败的错误文本；没失败过就是空串（不是 null）
 */
export type PersistState = {
  ok: boolean;
  lastOkAt: number | null;
  failedAt: number | null;
  attempts: number;
  lastError: string;
};

/**
 * `runs:cases` 的一条（**已冻结**）：一次执行里某条用例的结果。
 *
 * 字段与 Allure 的解析结果对齐（见 electron/allure.js 的 tests[]），
 * 因为 runs 里的用例明细就是从报告解析出来的：
 *   case_id    用例唯一 id（Allure 的 uuid）；手工补的没有 → null
 *   case_name  用例名（Allure 的 name）
 *   status     passed / failed / broken / skipped / unknown（小写，主进程已归一）
 *   duration_ms 耗时（毫秒）；报告里没有 start/stop → null
 *   message    失败原因一行（Allure 的 statusDetails.message）；通过 → null
 *   stack      失败堆栈（Allure 的 statusDetails.trace）；没有 → null
 *   source     来源：Allure 的 fullName（类#方法），用来「在项目中定位」
 *
 * 只读通道，不写库：每次打开详情都从报告目录现解析，免得旧快照和磁盘对不上。
 */
export type RunCase = {
  case_id: string | null;
  case_name: string;
  status: string;
  duration_ms: number | null;
  message: string | null;
  stack: string | null;
  source: string | null;
};

/**
 * `jmxgen:save` 的回包（**已冻结**，只新增可选项，老调用照旧）。
 *
 * 同名文件已存在时，主进程弹原生三选框（覆盖 / 另存 / 取消）：
 *   覆盖 → ok:true + replaced:true
 *   另存 → ok:true（file 是新文件名）
 *   取消 → ok:false + canceled:true（**不是失败**，界面不要弹红条）
 * 判定顺序固定：先看 `canceled`，再看 `ok`（ScriptGenPage 就是这么写的）。
 */
export type JmxSaveResult = {
  ok: boolean;
  /** true = 用户在原生对话框里点了「取消」；这种情况不该报错 */
  canceled?: boolean;
  /** 写成功的绝对路径 */
  file?: string;
  /** 文件名（覆盖同名时可能和请求的名字不同） */
  filename?: string;
  /** true = 覆盖了已存在的同名文件 */
  replaced?: boolean;
  /** 机器可读的错误码（主进程边界不再吞 err.code） */
  code?: string;
  /** 人话错误文案，直接可以 toast */
  message?: string;
};

/**
 * 主进程返回的失败对象（约定：`ok:false` 时**必须**带 code）。
 *
 * 以前各 handler 各写各的 `{ ok:false, message }`，`err.code` 在 IPC 边界被吞掉，
 * 界面只能靠 message 文案猜分支。现在统一成这个形状，界面按 code 分发。
 */
export type ApiFailure = {
  ok: false;
  /** 机器可读错误码，如 BAD_PATH / NOT_FOUND / SAVE_FAILED / NO_DIR */
  code: string;
  /** 人话文案 */
  message: string;
  /** true = 用户取消（不算错误） */
  canceled?: boolean;
};

/**
 * 主进程抛过来的 Error（IPC 会把异常序列化成 `Error: xxx`，code 挂在对象上）。
 * 抓 `catch (e)` 时先看 e.code 再退回 e.message。
 */
export type ApiError = Error & { code?: string };

/* ========================================================================== *
 * 二、窗口对象的方法表
 * ========================================================================== */

/**
 * `window.api` 的静态形状。
 *
 * 只精确声明**已冻结**的几个契约点；其余 100+ 个通道仍走索引签名 `any`。
 * 为什么不一口气全写完：那需要把 preload 每个方法的形参逐个核一遍，
 * 核错一个就在界面里造一个假报错。冻结一点写一点，剩下的按同一套样板补。
 *
 * 索引签名 `[key: string]: any` 是**过渡期**的逃生口：没声明的通道照样能调，
 * 但调用点不会因为这里漏写而编译失败 —— 也就意味着「没声明 ≠ 没契约」。
 */
export interface RendererApi {
  /** 【已冻结】列表：返回 `{items,total,truncated}`，不再是裸数组 */
  records(collection: string, opts?: ListOptions): Promise<ListResult>;
  /** 【已冻结】保存：返回记录 + `persisted` */
  saveRecord(record: SaveInput): Promise<SaveResult>;
  /** 【已冻结】落盘状态（只读） */
  persistState(): Promise<PersistState>;
  /** 【已冻结】一次执行里的用例明细（只读，数组） */
  runsCases(runId: string): Promise<RunCase[]>;
  /** 【已冻结】保存 jmx：可能回 `{ok:false,canceled:true}`，调用方必须先判 canceled */
  jmxgenSave(payload: any): Promise<JmxSaveResult>;
  /** v1.16.0：接口记录「发一次」—— 主进程发 HTTP，10 秒超时、响应体有上限 */
  sendApi(payload: { method?: string; url?: string; headers?: string; body?: string; timeoutMs?: number }): Promise<any>;
  /** v1.16.0：全局快捷窗 —— 订阅主进程的 palette:open 事件，返回取消订阅函数 */
  onQuickSearch(cb: (data?: any) => void): () => void;
  /** v1.23.0：待办到期提醒 —— 订阅主进程的 todos:open（通知被点击），返回取消订阅函数 */
  onOpenTodos(cb: () => void): () => void;

  /**
   * 其余通道（未逐一冻结）。想给某个方法上类型：
   * 在 `preload.js` 里确认形参与通道 → 在这里补一行 → 跑
   * `npx tsc -p tsconfig.preflight.json --noEmit` 看有没有反证。
   */
  [key: string]: any;
}

/* ========================================================================== *
 * 三、Proxy 实现
 * ========================================================================== */

/** 每次都现取：预览模式先装 mock 再 mount，所以不能在模块加载时把值缓存下来 */
function readRaw(): any {
  if (typeof window === 'undefined') return undefined;
  return (window as any).api;
}

/** 缺失时返回的占位方法：调用即得到 rejected Promise */
function makeUnavailable(prop: string): (...args: any[]) => Promise<never> {
  return function unavailableMethod() {
    return Promise.reject(new ApiUnavailableError(prop));
  };
}

/**
 * 不会被当成「业务方法」的属性名。
 *
 * then / catch / finally：api 若被 async 函数返回或 await，
 *   会先读 then 判断是否 thenable；返回函数会导致误判成 thenable 并触发未处理拒绝。
 * toJSON / inspect / constructor：序列化与调试器会摸这些属性。
 */
const SKIP_PROPS = new Set(['then', 'catch', 'finally', 'toJSON', 'inspect', 'constructor']);

const api: RendererApi = new Proxy(Object.create(null), {
  get(_target, prop) {
    // Symbol（如 Symbol.toStringTag / Symbol.iterator）交给引擎默认行为
    if (typeof prop === 'symbol') return undefined;

    const raw = readRaw();
    if (raw) {
      const value = raw[prop];
      // 方法绑定到真实对象上，避免调用方拿到的 this 是 Proxy
      return typeof value === 'function' ? value.bind(raw) : value;
    }

    if (SKIP_PROPS.has(prop)) return undefined;
    return makeUnavailable(prop);
  },

  has(_target, prop) {
    const raw = readRaw();
    return !!raw && prop in raw;
  }
}) as any;

export default api;
