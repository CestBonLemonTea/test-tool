/**
 * 全局提示条（TipBar）的状态仓库 —— 纯模块，不碰 DOM。
 *
 * 为什么要有这一层：
 *   1. 原来的「缺环境提示 + 30 秒绿条」是 CodeRunnerPage 里的一段私有 state + setInterval，
 *      别的地方想弹一条同样观感的提示，只能再抄一遍逻辑（倒计时、手动关、样式全抄）。
 *      抽成 store + 一个宿主组件之后，任何页面 `showTip({...})` 就行。
 *   2. 提示是**跨页面**的：弹出的瞬间用户可能正好在切页，挂在某个页面里的状态会跟着卸载消失。
 *      放在模块级 store 里，页面卸载不影响提示的生命周期（谁弹的谁负责收）。
 *   3. 让 `showTip` 在没有 DOM 的 node 环境里也能调用 —— 逻辑（默认时长、超过 3 条截断、
 *      同 id 覆盖）可以脱离界面单测，不用起浏览器。
 *
 * 与 src/msg.ts 的 toast 的关系（v0.90.0 起是「同一个东西」）：
 *   以前 toast 是 antd 的 message（顶部居中），跟这里的右下角提示条是两套观感 ——
 *   用户看到的就是「一条在顶上、一条在右下角」，同一个动作弹两次还长得不一样。
 *   现在 `toast()` 内部直接调 `showTip()`，带 light:true 标记；消息仓库只剩这一份。
 *
 * 谁来渲染：src/components/TipBar.tsx（默认导出 TipBarHost，App 根挂一次）。
 */

export type TipType = 'info' | 'success' | 'warning' | 'error';

export type TipOptions = {
  /** 一行主文案 */
  content: string;
  /** 次要说明（小一号灰字，可省略） */
  detail?: string;
  /** 默认 'info' */
  type?: TipType;
  /** 不给时用偏好里的「停留时长」（默认 8000）；0 或 sticky:true 表示不自动收。对外暴露的是**生效值**（sticky 的会读成 0） */
  durationMs?: number;
  sticky?: boolean;
  /** 0-100；给了就不按时间收，绿条固定成这个宽度 */
  progress?: number;
  /** 给了就是同 id 覆盖更新，不给则自动生成 */
  id?: string;
  /**
   * 轻提示标记（v0.90.0）：全局 `toast()` 转过来的那种「已保存 / 已复制」。
   * 只有一行字、没有 detail，渲染侧据此把卡片内边距收窄一点，
   * 免得一行字下面空出一块（详情卡才需要那个高度）。
   */
  light?: boolean;
};

/** 同时最多显示几条（新的在上，超出的挤掉最老的） */
export const MAX_TIPS = 3;

/** 默认自动收起时长（毫秒） */
export const DEFAULT_DURATION_MS = 8000;

/* ============================================================
 * 偏好：停留时长 + 要不要画倒计时条（v0.90.0，设置 → 外观 → 提示）
 *
 * 为什么放在这个模块而不是塞进 React state：
 *   1. `showTip()` 在调用方没给 durationMs 时要能拿到用户设置的值 ——
 *      它是个纯函数式的 store 入口，拿不到组件树里的 context；
 *   2. 纯数据、没有 DOM 依赖，node 里能直接单测（scripts/test-tip-bar.cjs）。
 * 谁来写：App 启动时按 boot.settings 灌一次，之后设置一变就再灌一次；
 *         SkinCard 里滑杆/开关改完也会（经由 settings 回执）走到同一条路。
 * ============================================================ */

export type TipPrefs = {
  /** 调用方没指定时长时的默认停留时长（毫秒，夹在 3000~20000） */
  durationMs: number;
  /**
   * 是否渲染底部那条倒计时绿条。
   *
   * **关掉它不会关掉自动消失** —— 这是这一对设置里最容易踩的一脚：
   * 用户以为「不要进度条了」= 「提示别自己走」，结果两件事被绑一起，
   * 关掉进度条后提示反而全赖着不走（还得一条条点叉）。
   * 所以这里只管「画不画」，多久收由上面的 durationMs 决定，两者互不牵连。
   */
  showBar: boolean;
};

/** 停留时长下限（毫秒）：设置页的滑杆是 3~20 秒，这里与之对齐 */
export const TIP_DURATION_MIN_MS = 3000;
/** 停留时长上限（毫秒） */
export const TIP_DURATION_MAX_MS = 20000;

/** 当前偏好（**对象引用只在真的变了时才换**，useSyncExternalStore 靠这个判变化） */
let prefs: TipPrefs = { durationMs: DEFAULT_DURATION_MS, showBar: true };
const prefListeners = new Set<() => void>();

/**
 * 把任意脏值收成合法偏好。
 *
 * 回落规则：durationMs 不是正数（null / NaN / 0 / 负数）一律回默认 8000 再夹 3~20 秒。
 * 注意 0 在这里**不**等于「不自动消失」——「durationMs:0 = 常驻」是 showTip 调用方
 * 的契约（见 effectiveDuration），不是设置项的语义。设置里存了 0 说明这份配置坏了，
 * 用户并不是想让所有提示永远赖在屏幕上。
 */
export function normalizeTipPrefs(raw: any): TipPrefs {
  const src = raw && typeof raw === 'object' ? raw : {};
  const n = Number(src.durationMs);
  const ms = isFinite(n) && n > 0 ? Math.round(n) : DEFAULT_DURATION_MS;
  return {
    durationMs: Math.max(TIP_DURATION_MIN_MS, Math.min(TIP_DURATION_MAX_MS, ms)),
    // 只有明确的 false 才算关；缺键 / "true" / 脏值都按开（老配置没这个键 = 保持老观感）
    showBar: src.showBar !== false
  };
}

/**
 * 写入偏好。值没变就什么都不做（不通知、不换引用），
 * 免得 App 每次重渲染都让整条提示栈跟着重画一遍。
 *
 * 只会影响**之后新弹**的提示：已经弹出来的那条按它入栈时的时长走完 ——
 * 用户拖完滑杆突然看见眼前所有提示一起改命，比不生效还困惑。
 */
export function setTipPrefs(p: TipPrefs): void {
  const next = normalizeTipPrefs(p);
  if (next.durationMs === prefs.durationMs && next.showBar === prefs.showBar) return;
  prefs = next;
  for (const fn of Array.from(prefListeners)) {
    try {
      fn();
    } catch (e) {
      /* 单个订阅者出错不能连累其它订阅者 */
    }
  }
}

/** 当前偏好快照（useSyncExternalStore 的 getSnapshot） */
export function getTipPrefs(): TipPrefs {
  return prefs;
}

/** 订阅偏好变化；返回取消订阅函数。只通知「变了」，参数就是 getTipPrefs 的快照 */
export function subscribeTipPrefs(fn: () => void): () => void {
  if (typeof fn !== 'function') return () => {};
  prefListeners.add(fn);
  return () => {
    prefListeners.delete(fn);
  };
}

type Listener = (list: TipOptions[]) => void;

/** 当前提示栈：**新的在前**（渲染顺序就是数组顺序） */
let tips: TipOptions[] = [];
let seq = 0;

const listeners = new Set<Listener>();
/** id → 自动收起的定时器（同 id 更新 / 手动关闭时都要清掉，否则会「自己消失」） */
const timers = new Map<string, any>();

/**
 * 生效时长：0 表示「不收」。
 *
 * 三种「不收」的来源故意收在一处，免得多处各判一遍、判出三种结果：
 *   sticky:true       → 明确要常驻
 *   durationMs <= 0   → 调用方显式给 0（v0.90.0 起这条契约照旧，先于偏好判断）
 *   只给了 progress    → 进度模式自己管宽度，按时间收会跟固定宽度打架
 *
 * 什么都没给时用**用户的偏好**（设置 → 外观 → 提示 → 停留时长），
 * 不再是写死的 DEFAULT_DURATION_MS —— 用户改了 12 秒，页面调的 showTip 也该是 12 秒。
 */
function effectiveDuration(o: TipOptions): number {
  if (o.sticky) return 0;
  if (typeof o.durationMs === 'number' && isFinite(o.durationMs)) return Math.max(0, o.durationMs);
  if (typeof o.progress === 'number') return 0;
  return prefs.durationMs;
}

function normalizeType(t: any): TipType {
  return t === 'success' || t === 'warning' || t === 'error' ? t : 'info';
}

/**
 * 收口成「对外形状」：
 *   - type 只认四档，脏值回到 'info'（界面上没有第五种颜色的徽标）
 *   - durationMs 落成生效值（sticky / progress 会变成 0，调用方读一眼就知道会不会自己收）
 *   - progress 夹在 0-100（外面传 120 不能把绿条画出卡片）
 *   - content 一律字符串（调用方传 null 不该让整条栈崩掉）
 */
function normalize(raw: TipOptions, id: string): TipOptions {
  const p = raw && typeof raw.progress === 'number' && isFinite(raw.progress) ? raw.progress : undefined;
  return {
    id,
    content: raw && raw.content != null ? String(raw.content) : '',
    detail: raw && raw.detail != null && raw.detail !== '' ? String(raw.detail) : undefined,
    type: normalizeType(raw && raw.type),
    durationMs: effectiveDuration(raw || ({} as TipOptions)),
    sticky: !!(raw && raw.sticky),
    light: !!(raw && raw.light),
    progress: p === undefined ? undefined : Math.max(0, Math.min(100, p))
  };
}

function clearTimer(id: string) {
  const t = timers.get(id);
  if (t !== undefined) {
    clearTimeout(t);
    timers.delete(id);
  }
}

/** 按生效时长排一个自动收起；0 就什么都不排 */
function schedule(id: string, durationMs: number) {
  clearTimer(id);
  if (!(durationMs > 0)) return;
  // setTimeout 的返回类型在浏览器/Node 下不同，这里只当不透明句柄用
  timers.set(
    id,
    setTimeout(() => dismissTip(id), durationMs)
  );
}

function emit() {
  const snapshot = tips;
  // 一份拷贝：监听器里如果又调 showTip/dismissTip，正在遍历的集合不能被改动
  for (const fn of Array.from(listeners)) {
    try {
      fn(snapshot);
    } catch (e) {
      /* 单个监听器出错不能连累其它订阅者（宿主组件崩了不该让提示再也弹不出来） */
    }
  }
}

/**
 * 弹一条提示；返回它的 id（同 id 覆盖更新时返回的还是那个 id）。
 *
 * 同 id 更新是**原位**更新，不改变它在栈里的层级：一条正在看的环境提示被更新成
 * 新的文案时，不该因为「更新」而人生地不熟地跳到最上面又压住别人。
 */
export function showTip(opts: TipOptions): string {
  const raw = (opts || {}) as TipOptions;
  const id = raw.id || 'tip-' + ++seq;
  const next = normalize(raw, id);
  const before = tips;
  const idx = before.findIndex((t) => t.id === id);

  if (idx >= 0) {
    tips = before.slice();
    tips[idx] = next;
  } else {
    const merged = [next].concat(before);
    const dropped = merged.slice(MAX_TIPS);
    tips = merged.slice(0, MAX_TIPS);
    // 被挤出栈的那条：计时器必须一起清，否则它到点还会去 dismiss 一个不存在的 id
    for (const d of dropped) clearTimer(d.id as string);
  }

  schedule(id, Number(next.durationMs) || 0);
  emit();
  return id;
}

/**
 * 更新一条已在栈里的提示（只有给的字段会被改）。
 * 未知 id 静默忽略：提示可能刚被自动收掉，调用方（比如轮询进来的进度）不该因此抛错。
 */
export function updateTip(id: string, patch: Partial<TipOptions>): void {
  const idx = tips.findIndex((t) => t.id === id);
  if (idx < 0) return;
  const merged = normalize({ ...tips[idx], ...(patch || {}), id }, id);
  tips = tips.slice();
  tips[idx] = merged;
  // 改了时长就按新时长重排（比如进度条结束、转成 5 秒后收）
  schedule(id, Number(merged.durationMs) || 0);
  emit();
}

/** 不传 id 关闭全部；传了只关那一条（不存在就当没发生） */
export function dismissTip(id?: string): void {
  if (id == null) {
    if (!tips.length && !timers.size) return;
    for (const key of Array.from(timers.keys())) clearTimer(key);
    tips = [];
    emit();
    return;
  }
  const idx = tips.findIndex((t) => t.id === id);
  if (idx < 0) {
    clearTimer(id);
    return;
  }
  clearTimer(id);
  tips = tips.filter((t) => t.id !== id);
  emit();
}

/**
 * 订阅提示栈变化；返回取消订阅函数。
 * 订阅时立刻回放一次当前内容 —— 宿主组件挂载时不必再单独取一次初值。
 */
export function subscribeTips(fn: (list: TipOptions[]) => void): () => void {
  if (typeof fn !== 'function') return () => {};
  listeners.add(fn);
  try {
    fn(tips);
  } catch (e) {
    /* 订阅方自己抛的错不该让订阅失败 */
  }
  return () => {
    listeners.delete(fn);
  };
}

/**
 * 当前快照（契约外的补充）。
 *
 * 为什么需要它：React 的 useSyncExternalStore 要求「订阅 + 取快照」两个函数，
 * 只有 subscribeTips 的话宿主拿不到首次渲染的初值（会先空一帧再跳出来）。
 * 返回的是模块里那份数组本身，**没有变化时引用不变**，正好满足 useSyncExternalStore
 * 对 getSnapshot 的要求；调用方不要就地改它。
 */
export function getTips(): TipOptions[] {
  return tips;
}
