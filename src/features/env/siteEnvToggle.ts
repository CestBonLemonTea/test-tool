/**
 * 站点「设为环境 / 取消环境」的落盘计划（v0.81.3）—— 纯逻辑，不碰 React。
 *
 * 为什么单独拎出来：
 *   1. 落盘通道必须走 `api.saveRecord`（这个仓库没有 `api.records('update', …)`），
 *      payload 形状错了不会报错、只会**静默清空字段**（`electron/store.js` 的
 *      save() 对已知字段是整体覆盖的），这种坑只靠人眼 review 挡不住；
 *   2. 所以这里把 payload 拼好，测试直接拿假 saver 断言「传了什么」。
 */
import { siteIsEnv } from '../../../shared/envResolve';

export type SiteEnvTogglePlan = {
  ok: boolean;
  /** 不 ok 时的人话原因 */
  reason: string;
  /** 可以直接喂给 api.saveRecord 的入参 */
  payload: { id: string; collection: 'sites'; data: any; baseUpdatedAt?: number } | null;
};

/**
 * 拼 payload。
 *
 * **必须整份 data 回写**（`{...record.data, asEnv}`），不能只传 `{asEnv}`：
 * 保存端对已知字段是覆盖语义，只传一个字段会把 name / url / 根地址全清掉。
 * `baseUpdatedAt` 是乐观锁（别人刚改过就返回 conflict，不会互相覆盖）。
 */
export function planSiteEnvToggle(site: any, next: boolean): SiteEnvTogglePlan {
  const id = site && site.id != null ? String(site.id) : '';
  if (!id) {
    return { ok: false, reason: '这条站点还没有 id，刷新列表再试', payload: null };
  }
  const data = Object.assign({}, (site && site.data) || {}, { asEnv: !!next });
  const payload: any = { id, collection: 'sites', data };
  if (site && site.updated_at != null) payload.baseUpdatedAt = site.updated_at;
  return { ok: true, reason: '', payload };
}

/** 切换后的预期状态（乐观更新用；同时给测试一个可断言的口径） */
export function toggledAsEnv(prev: boolean): boolean {
  return !prev;
}

/**
 * 真的去落盘。`save` 可注入（测试替身），默认走 `api.saveRecord`。
 * 返回 `{ ok, conflict, message }`：conflict = 别人先改了，调用方刷新即可，
 * 不算错误（不要弹红色 toast 吓人）。
 */
export async function applySiteEnvToggle(
  site: any,
  next: boolean,
  save?: (payload: any) => Promise<any>
): Promise<{ ok: boolean; conflict: boolean; message: string; payload: any }> {
  const plan = planSiteEnvToggle(site, next);
  if (!plan.ok || !plan.payload) return { ok: false, conflict: false, message: plan.reason, payload: null };
  const doSave =
    save ||
    ((payload: any) => {
      // 延迟 require：这个模块要能被纯 node 测试直接加载，不去拉整个渲染层依赖树
      const apiMod = require('../../platform/api');
      const api = apiMod && apiMod.default ? apiMod.default : apiMod;
      return api.saveRecord(payload);
    });
  const res: any = await doSave(plan.payload);
  if (res && res.conflict) {
    return { ok: false, conflict: true, message: '这条站点刚被别处改过，已刷新', payload: plan.payload };
  }
  return { ok: true, conflict: false, message: '', payload: plan.payload };
}

/** 列表里这一行当前是不是环境（统一走 shared 的兼容口径，别自己写 `=== true`） */
export function siteIsEnvRow(site: any): boolean {
  return siteIsEnv(site);
}
