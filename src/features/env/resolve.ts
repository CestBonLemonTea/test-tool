import {
  joinUrl,
  isAbsoluteUrl,
  apiPathOf,
  resolveApiUrl as resolveApiUrlResult,
  siteBaseUrlOf
} from '../../../shared/envResolve';

/**
 * 环境地址解析（v0.81.0）—— 渲染层的适配层。
 *
 * 真正的规则只有一份：`shared/envResolve.js`（主进程和渲染层共用）。
 * 这个文件不再实现任何拼装逻辑，只做两件事：
 *   1. 把数据层返回的 `{ url, reason }` 收成界面好用的形状；
 *   2. 决定列表那一列到底显示什么文案（「为什么没有地址」是界面的事，不是解析的事）。
 *
 * v0.81.3：`no-base` 的含义收窄了。「根地址」留空 = 自动用「地址」的域名派生
 * （`siteBaseUrlOf`），所以 no-base 现在只剩一种情况：**地址里连域名都没有**
 * （比如只填了 `/admin`，或者根本是空）。界面上的提示必须跟着改口风 ——
 * 让人「去补根地址」在绝大多数情况下指的是一个已经不必填的字段。
 *
 * 历史上这里曾有一份同签名实现（数据层还没落地时的临时货），
 * 现在**必须**只留这一份薄壳 —— 两套拼装逻辑迟早会分叉。
 */

export { joinUrl, isAbsoluteUrl, apiPathOf };

/** 一条站点记录里的根地址（记录被删 / 字段还没填都返回空串） */
export function siteBaseUrl(site: any): string {
  return siteBaseUrlOf(site);
}

/** 接口绑定的环境 id（空 = 跟随全局当前环境） */
export function apiSiteIdOf(api: any): string {
  const id = (api && api.data ? api.data : api || {}).siteId;
  return id == null ? '' : String(id).trim();
}

/** 完整地址字符串；拼不出来返回空串（别说「请检查配置」这种空话，调用方决定怎么说） */
export function resolveApiUrl(api: any, currentSite: any): string {
  return resolveApiUrlResult(api, currentSite).url;
}

export type ApiUrlView = {
  /** 拼出来的完整地址；空 = 这一行没有地址可显示 */
  url: string;
  /** 没有地址时的说明，如「该环境暂无地址」 */
  note: string;
  /** true = 用次要色（灰）显示，表示「这行不是当前环境的地址」 */
  muted: boolean;
  /** 悬停时补一句解释（有就显示） */
  hint: string;
};

/**
 * 「完整地址（当前环境）」这一列显示什么。
 *
 * 硬约束：接口绑了别的环境时**不许静默拿当前环境顶上去**。
 * 所以绑定环境优先：接口自己有 siteId 就按它绑的那套环境拼，没有才用全局当前环境。
 * 拼不出来一律说清原因，不用任何值冒充。
 */
export function apiUrlView(api: any, sites: any[], currentId: string): ApiUrlView {
  const list = Array.isArray(sites) ? sites : [];
  const find = (id: string) => list.find((s: any) => String(s && s.id) === String(id || '')) || null;
  const boundId = apiSiteIdOf(api);

  if (!apiPathOf(api)) {
    return {
      url: '',
      note: '还没填路径',
      muted: true,
      hint: '这条接口没有路径（老记录可能只有整条地址），先去编辑里补上 /api/xxx'
    };
  }

  if (boundId) {
    const bound = find(boundId);
    if (!bound) {
      return {
        url: '',
        note: '绑定的环境已删除',
        muted: true,
        hint: '绑定的是一个已经不存在的网站记录，去编辑里重新选一个环境'
      };
    }
    const r = resolveApiUrlResult(api, bound);
    if (r.reason === 'ok') {
      const same = String(bound.id) === String(currentId || '');
      return {
        url: r.url,
        note: '',
        muted: false,
        hint: same
          ? '按当前环境「' + (bound.title || '') + '」的根地址拼的'
          : '按这条接口绑定的环境「' + (bound.title || '') + '」拼的，不是当前环境'
      };
    }
    // absolute：接口自己就是完整地址，绑定环境此刻只是标注，别谎称「暂无地址」
    if (r.reason === 'absolute') {
      return { url: r.url, note: '', muted: false, hint: '这条记录存的是完整地址，不随环境变化' };
    }
    return {
      url: '',
      note: '该环境暂无地址',
      muted: true,
      // 同上：绑定的那套环境「地址里没有域名 + 根地址也空」，两处任一补上都行
      hint:
        '这条接口绑定在「' +
        (bound.title || '未命名') +
        '」上，但那套环境的地址里没有域名、根地址也空着 —— 补地址或根地址都行'
    };
  }

  const current = find(currentId);
  const r = resolveApiUrlResult(api, current);

  switch (r.reason) {
    case 'ok':
      return { url: r.url, note: '', muted: false, hint: '' };
    case 'absolute':
      return { url: r.url, note: '', muted: false, hint: '这条记录存的是完整地址，不随环境变化' };
    case 'no-site':
      return {
        url: '',
        note: '未选环境',
        muted: true,
        hint: '右上角还没选当前环境，选了才有完整地址'
      };
    case 'no-base':
      /*
       * v0.81.3：no-base 的定义收窄了 —— 只剩「地址里连域名都没有」这一种。
       * 只要站点的「地址」里带域名，根地址留空也会自动派生（shared/envResolve.js 的
       * siteBaseUrlOf），根本走不到这里。所以文案不能说「去补根地址」：
       * 用户会照着一个**已经不需要填**的字段去填，填完发现还是报同一个错。
       * 现在指向两个都能解决的入口：补完整地址（带了域名就自动好），或者直接填根地址
       * （地址是 `/admin` 这种纯路径时，这是唯一出路）。
       */
      return {
        url: '',
        note: '该环境暂无地址',
        muted: true,
        hint:
          '「' +
          (current && current.title ? current.title : '未命名') +
          '」的地址里没有域名，根地址也没填 —— 去「网站管理」补上完整地址，或者直接填根地址'
      };
    default:
      return {
        url: '',
        note: '还没填路径',
        muted: true,
        hint: '这条接口没有路径（老记录可能只有整条地址），先去编辑里补上 /api/xxx'
      };
  }
}
