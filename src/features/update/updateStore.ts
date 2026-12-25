/**
 * 应用内更新的渲染层状态（模块级唯一一份，不随设置页卸载）。
 *
 * 下载在主进程跑，进度事件也由主进程发。以前这些状态放在 SettingsPage 的 useState 里：
 * 切去别的页面，设置页卸载，回来又变成 idle —— 明明后台还在下，界面却什么都不知道。
 * 这里把「下载轮次 + 进度 + 结果」放到页面之外，页面只负责订阅和提示；
 * 页面卸载不会取消下载，也不会丢掉进度。
 */
import api from '../../api';

export type UpdateState = 'idle' | 'checking' | 'latest' | 'found' | 'downloading' | 'ready' | 'failed';

export type UpdateSnapshot = {
  state: UpdateState;
  info: any;
  pct: number;
  speed: number;
  eta: number;
  conns: number;
  received: number;
  total: number;
  error: string;
  file: string;
};

const INITIAL: UpdateSnapshot = {
  state: 'idle',
  info: null,
  pct: 0,
  speed: 0,
  eta: 0,
  conns: 0,
  received: 0,
  total: 0,
  error: '',
  file: ''
};

let snapshot: UpdateSnapshot = { ...INITIAL };
const listeners = new Set<() => void>();
/** 下载轮次号；只有当前轮次的进度和结果能改界面 */
let seq = 0;
let offProgress: (() => void) | null = null;

function emit(patch: Partial<UpdateSnapshot>) {
  snapshot = { ...snapshot, ...patch };
  for (const fn of Array.from(listeners)) {
    try {
      fn();
    } catch (e) {
      /* 一个订阅者出错不影响其他人 */
    }
  }
}

export function getUpdateSnapshot(): UpdateSnapshot {
  return snapshot;
}

export function subscribeUpdateStore(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

function detachProgress() {
  if (offProgress) {
    try {
      offProgress();
    } catch (e) {
      /* ignore */
    }
    offProgress = null;
  }
}

function attachProgress(mine: number) {
  detachProgress();
  if (!api.onUpdateProgress) return;
  offProgress = api.onUpdateProgress((d: any) => {
    if (mine !== seq || snapshot.state !== 'downloading') return;
    emit({
      pct: d && Number.isFinite(Number(d.pct)) ? Number(d.pct) : 0,
      speed: (d && Number(d.speed)) || 0,
      eta: (d && Number(d.eta)) || 0,
      conns: (d && Number(d.connections)) || 0,
      received: (d && Number(d.received)) || 0,
      total: (d && Number(d.total)) || 0
    });
  });
}

function errText(e: any): string {
  return String((e && e.message) || e || '未知错误');
}

/** 检查更新。下载进行中不允许检查，免得把下载状态冲掉。 */
export async function checkForUpdate(force = false): Promise<any> {
  if (snapshot.state === 'downloading') {
    return { ok: false, busy: true, message: '正在下载，请先取消或等下载完成' };
  }
  if (snapshot.state === 'checking') {
    return { ok: false, busy: true, message: '正在检查更新，请稍候' };
  }
  emit({ state: 'checking', error: '' });
  try {
    const res = await api.updateCheck(!!force);
    if (!res || !res.ok) {
      emit({ state: 'idle' });
      return res || { ok: false, message: '检查更新失败' };
    }
    emit({ info: res, state: res.hasNew ? 'found' : 'latest' });
    return res;
  } catch (e) {
    emit({ state: 'idle' });
    throw e;
  }
}

/**
 * 开始（或从设置页回到同一个进行中的）下载。
 * 重复调用不会另开一轮；下载中直接回 busy。
 */
export async function startUpdateDownload(): Promise<any> {
  if (snapshot.state === 'downloading') {
    return { ok: false, busy: true, message: '正在下载，请稍候' };
  }
  const info = snapshot.info;
  if (!info || !info.asset) return { ok: false, message: '没有可下载的安装包' };
  if (info.integrity && !info.integrity.ok) {
    const why = info.integrity.message || '未知原因';
    emit({ state: 'failed', error: '拿不到官方校验文件（latest.yml）：' + why + '。可以手动下载安装包。' });
    return { ok: false, integrity: true, message: why };
  }

  const mine = ++seq;
  attachProgress(mine);
  emit({
    state: 'downloading',
    pct: 0,
    speed: 0,
    eta: 0,
    conns: 0,
    received: 0,
    total: info.asset.size || 0,
    error: '',
    file: ''
  });
  try {
    const res = await api.updateDownload(info.asset);
    if (mine !== seq) return res;
    if (res && res.ok) {
      emit({ state: 'ready', file: res.file, pct: 100 });
    } else if (res && res.cancelled) {
      emit({ state: 'found', pct: 0, speed: 0, eta: 0, received: 0 });
    } else {
      emit({ state: 'failed', error: (res && res.message) || '下载失败' });
    }
    return res || { ok: false, message: '下载失败' };
  } catch (e) {
    const message = errText(e);
    if (mine === seq) emit({ state: 'failed', error: message });
    return { ok: false, message };
  } finally {
    if (mine === seq) detachProgress();
  }
}

/**
 * 取消下载。旧实现有一个 2.5 秒兜底：主进程的 Promise 万一不结算，界面不能一直卡在下载中。
 * 现在兜底也留在模块里，切页后依然生效；onSlow 用来在兜底触发时告知用户。
 */
export async function cancelUpdateDownload(onSlow?: (text: string) => void): Promise<any> {
  const mine = seq;
  let failure: any = null;
  try {
    await api.updateCancel();
  } catch (e) {
    failure = e;
  }
  window.setTimeout(() => {
    if (mine !== seq || snapshot.state !== 'downloading') return;
    seq += 1;
    detachProgress();
    emit({ state: 'found', pct: 0, speed: 0, eta: 0, received: 0 });
    if (onSlow) onSlow('取消已发出，但下载没在预期时间内停下：按钮已复位，可以直接重试');
  }, 2500);
  if (failure) throw failure;
  return { ok: true };
}

/** 把已下载并校验过的安装包交给主进程（成功后程序会自己退出）。 */
export async function installReadyUpdate(): Promise<any> {
  if (snapshot.state !== 'ready' || !snapshot.file) {
    return { ok: false, message: '还没有下载好的安装包' };
  }
  return api.updateInstall(snapshot.file);
}

/** 单测复位用；不参与业务。 */
export function __resetUpdateStoreForTests() {
  seq += 1;
  detachProgress();
  listeners.clear();
  snapshot = { ...INITIAL };
}
