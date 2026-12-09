/**
 * 全局「当前环境」的读写（v0.81.0）。
 *
 * 只有一份真相：settings.currentSiteId（页头切换器写它，接口记录列读它）。
 * 这里做个轻量 store，是因为页头切换器和表格列在两个互不相识的组件里：
 *   - 页头切了环境，接口记录列的「完整地址」要立刻跟着变；
 *   - 「网站管理」里改了根地址/新建了环境，页头下拉也要立刻能看到。
 * 用 context + provider 也行，但要多改 App 的外壳结构；这个包只有两个 DataSource 两份真相，不值得。
 *
 * 渲染层拿不到 settings 时（老数据、IPC 抽风、还没实现 saveSettings），
 * 一切都退回空值 + error 文案，不抛异常、不白屏。
 */
import { useEffect, useState } from 'react';
import api from '../../platform/api';
import type { SiteEnv } from './types';
import { siteBaseUrl, apiUrlView } from './resolve';

export type EnvState = {
  sites: any[];
  /** settings.currentSiteId，空串 = 未选 */
  currentId: string;
  loading: boolean;
  /** 上一次刷新失败的原因（界面只用来提示，不挡操作） */
  error: string;
  /** 至少成功刷过一次（区分「没选环境」和「还没读出来」） */
  loaded: boolean;
};

const EMPTY: EnvState = { sites: [], currentId: '', loading: false, error: '', loaded: false };

let state: EnvState = EMPTY;
const listeners = new Set<(s: EnvState) => void>();

function emit(patch: Partial<EnvState>) {
  state = { ...state, ...patch };
  listeners.forEach((fn) => {
    try {
      fn(state);
    } catch (_e) {
      /* 某个订阅者崩了不影响别人 */
    }
  });
}

export function getEnvState(): EnvState {
  return state;
}

export function subscribeEnv(fn: (s: EnvState) => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

/** sites 记录 → 环境形状（字段没迁完也别炸） */
export function toSiteEnv(rec: any): SiteEnv {
  const d = (rec && rec.data) || {};
  const env = Array.isArray(d.env) ? d.env.map((x: any) => String(x)) : d.env ? [String(d.env)] : [];
  return {
    id: String((rec && rec.id) || ''),
    name: String((rec && rec.title) || d.name || '未命名'),
    baseUrl: siteBaseUrl(rec),
    variables: Array.isArray(d.variables) ? d.variables : [],
    env
  };
}

/** 当前环境（没有就 null） */
export function currentSiteOf(s: EnvState): any | null {
  if (!s.currentId) return null;
  return s.sites.find((x: any) => String(x && x.id) === s.currentId) || null;
}

/** 是不是生产环境：看 sites 记录上那个 env 多选里有没有 prod */
export function isProdSite(rec: any): boolean {
  if (!rec) return false;
  const e = toSiteEnv(rec).env;
  return e.some((x) => x === 'prod' || x === 'production');
}

/**
 * 重新读 sites + settings。
 * 并发调用合并成一次（页头 mount 和各页面刷新可能同时打进来）。
 */
let inflight: Promise<void> | null = null;
export function refreshEnv(): Promise<void> {
  if (inflight) return inflight;
  emit({ loading: true });
  inflight = (async () => {
    try {
      const [res, settings] = await Promise.all([api.records('sites'), api.settings().catch(() => null)]);
      const list = (res && res.items) || [];
      const sites = Array.isArray(list) ? list : [];
      let currentId = '';
      if (settings && settings.currentSiteId != null) currentId = String(settings.currentSiteId);
      emit({ sites, currentId, loading: false, error: '', loaded: true });
    } catch (e: any) {
      emit({
        loading: false,
        error: String((e && e.message) || e || '读取环境失败'),
        loaded: true
      });
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}

/**
 * 切换当前环境 → 走现有 settings 保存通道（api.saveSettings）。
 * 先本地改（下拉立刻响应），保存失败再回滚并把原因抛给调用方。
 */
export async function setCurrentEnv(id: string): Promise<void> {
  const prev = state.currentId;
  const next = id == null ? '' : String(id);
  if (prev === next) return;
  emit({ currentId: next });
  try {
    const res: any = await api.saveSettings({ currentSiteId: next });
    const rejected = res && Array.isArray(res.rejected) ? res.rejected : [];
    if (rejected.length) {
      const first = rejected[0] || {};
      throw new Error(first.message || '保存被拒绝（' + (first.key || 'currentSiteId') + '）');
    }
  } catch (e) {
    emit({ currentId: prev });
    throw e;
  }
}

/**
 * 一条接口记录「现在该用哪个地址」（v0.81.0）。
 *
 * 复制 cURL、跳转到接口这些地方都要它：接口自己绑了环境就按绑定的拼，
 * 没绑就跟着全局当前环境走 —— 规则全在 resolve.ts 的 apiUrlView 里，这里只负责取当前快照。
 * 拼不出来返回空串，调用方自己决定退回原值还是提示（别在这里编地址）。
 */
export function envUrlOf(rec: any): string {
  return apiUrlView(rec, state.sites, state.currentId).url;
}

/** 组件里用：订阅 + 首次自动刷新 */
export function useEnv(): EnvState {
  const [s, setS] = useState<EnvState>(getEnvState());
  useEffect(() => {
    const un = subscribeEnv(setS);
    setS(getEnvState());
    if (!getEnvState().loaded && !getEnvState().loading) void refreshEnv();
    return un;
  }, []);
  return s;
}
