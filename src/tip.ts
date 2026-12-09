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
 * 与 src/msg.ts 的 toast 的区别：
 *   toast 是 antd 的一次性轻提示（1.8~6 秒、无进度、不能更新）；
 *   这里是「停一会儿、还能带着倒计时看」的常驻提示，支持同 id 更新（比如进度推进）。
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
  /** 默认 8000；0 或 sticky:true 表示不自动收。对外暴露的是**生效值**（sticky 的会读成 0） */
  durationMs?: number;
  sticky?: boolean;
  /** 0-100；给了就不按时间收，绿条固定成这个宽度 */
  progress?: number;
  /** 给了就是同 id 覆盖更新，不给则自动生成 */
  id?: string;
};

/** 同时最多显示几条（新的在上，超出的挤掉最老的） */
export const MAX_TIPS = 3;

/** 默认自动收起时长（毫秒） */
export const DEFAULT_DURATION_MS = 8000;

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
 *   durationMs <= 0   → 调用方显式给 0
 *   只给了 progress    → 进度模式自己管宽度，按时间收会跟固定宽度打架
 */
function effectiveDuration(o: TipOptions): number {
  if (o.sticky) return 0;
  if (typeof o.durationMs === 'number' && isFinite(o.durationMs)) return Math.max(0, o.durationMs);
  if (typeof o.progress === 'number') return 0;
  return DEFAULT_DURATION_MS;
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
