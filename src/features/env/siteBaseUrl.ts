/**
 * 站点表单里「根地址」的派生规则（v0.81.3）—— 纯逻辑，不碰 React。
 *
 * 为什么单独一个文件：这条规则要在三个地方用（表单灰字 / placeholder / 保存前拦截），
 * 而真正的算法只有一份，在 `shared/envResolve.js`（`originOf` / `siteBaseUrlOf`）。
 * 这里只负责「什么情况下该显示哪句话、什么时候转成必填」，**不再实现一遍拼装**。
 *
 * 硬约束（别改）：
 *   · 派生只在读取侧发生。算出来的自动值**绝不写回** data.baseUrl ——
 *     一旦回写，「自动」就变成了「手填」，用户之后改地址时根地址不会跟着变。
 *   · 地址是纯路径（`/admin`）时算不出域名，此时必须手填，否则会悄悄生成空根地址。
 */
import { originOf, siteBaseUrlOf } from '../../../shared/envResolve';

/** 只有「接口不在同一域名下」这条例外需要一直摆在界面上 */
export const BASE_URL_EXCEPTION_HINT = '接口不在同一域名下才需手填。';

/** 根地址框下方那条常驻说明（只有接口不在同一个域名下才需要手填） */
export const BASE_URL_HINT = '留空自动补域名；' + BASE_URL_EXCEPTION_HINT;

/** 「地址」框下方的说明：这个框既收完整 URL 又收纯路径，不说清就是混乱源 */
export const URL_FIELD_HINT = '填完整地址或路径，例如 https://test.example.com/admin 或 /admin';

/** 地址里连域名都没有（纯路径 / 空）时，根地址转必填 */
export const NO_DOMAIN_HINT = '地址里没有域名，根地址得自己填。';

/** 手填了不带协议的值（`test.com`）—— 它不会自动补协议，会原样拼进接口地址 */
export const LOOKS_WRONG_HINT = '少了 http:// 或 https://，会原样拼进接口地址。';

const ABSOLUTE_RE = /^https?:\/\//i;

export type SiteBaseUrlState = {
  /** 手填值（trim 后） */
  manual: string;
  /** 从地址域名算出来的值；算不出 → 空串 */
  auto: string;
  /** 读取侧最终生效的根地址（= siteBaseUrlOf） */
  effective: string;
  /** manual / auto / none */
  source: 'manual' | 'auto' | 'none';
  /** 地址框还是空的（还没开始填，不算「填错」） */
  urlEmpty: boolean;
  /** 地址里算不出域名（纯路径 / 空 / 非 http(s)） */
  noDomain: boolean;
  /** 必须手填：**地址填了但算不出域名**，且没手填 */
  needsManual: boolean;
  /** 手填值看着不像完整地址（非空且不带协议） */
  looksWrong: boolean;
  /** 输入框 placeholder：有自动值就用它，否则用提示语 */
  placeholder: string;
  /** 输入框下方第一行灰字（自动值 / 缺域名提示 / 手填生效说明） */
  derivedNote: string;
  /** 常驻说明（BASE_URL_HINT） */
  hint: string;
  /** 需要额外提醒的一句（没有就是空串） */
  warn: string;
};

export function siteBaseUrlState(url: string, baseUrl: string): SiteBaseUrlState {
  const manual = String(baseUrl == null ? '' : baseUrl).trim();
  const rawUrl = String(url == null ? '' : url);
  const urlEmpty = !rawUrl.trim();
  const auto = originOf(rawUrl);
  const noDomain = !auto;
  const effective = siteBaseUrlOf({ data: { url: rawUrl, baseUrl: manual } });
  const source: SiteBaseUrlState['source'] = manual ? 'manual' : auto ? 'auto' : 'none';

  let derivedNote = '';
  if (manual) {
    derivedNote = noDomain
      ? '按你填的拼；地址里没域名，不会自动补'
      : '以你填的为准；清空回到自动（' + auto + '）';
  } else if (auto) {
    /* 「留空就用它、改了会跟着变」这层意思已经并进常驻说明（BASE_URL_HINT），这里只报值 */
    derivedNote = '自动：' + auto;
  } else if (urlEmpty) {
    /*
     * 地址一个字都还没填 —— 这不是「填错了」，是「还没开始」。
     * 这种中间态不能判红：新建站点先填名字、地址稍后补是正常流程
     * （只填名字就点保存的冒烟用例一直是这么走的），弹红只会让人觉得表单在无理取闹。
     */
    derivedNote = '填了地址，这里留空会自动补';
  } else {
    derivedNote = NO_DOMAIN_HINT;
  }

  let warn = '';
  if (manual && !ABSOLUTE_RE.test(manual)) warn = LOOKS_WRONG_HINT;

  return {
    manual,
    auto,
    effective,
    source,
    urlEmpty,
    noDomain,
    /*
     * 必填只在**地址填了、却算不出域名**时成立（纯路径 / 少了协议）。
     * 地址空着 = 还没填，不拦 —— 拦下来会把「先建个空站点再补地址」这条路堵死。
     */
    needsManual: !urlEmpty && noDomain && !manual,
    looksWrong: !!warn,
    placeholder: auto || '如 https://test.example.com',
    derivedNote,
    hint: BASE_URL_HINT,
    warn
  };
}


/**
 * 「地址」字段下方要补的那行说明。只对站点集合的 url 字段生效。
 * 不塞进 shared/collections.js 的 f.hint，是因为那个文件是主进程/渲染层共用的数据契约，
 * 加字段说明得走版本号，不值得 —— 界面文案留在界面层。
 */
export function siteFieldHint(confKey: string, fieldKey: string): string {
  if (confKey !== 'sites') return '';
  if (fieldKey === 'url') return URL_FIELD_HINT;
  return '';
}

/**
 * 保存前拦截。返回第一条说不通的地方（空数组 = 可以保存）。
 *
 * 只拦一种：地址算不出域名、根地址又没填 —— 这种记录存下去就是个空根地址，
 * 接口地址会静默拼成半截路径，比当场拦下来糟得多。
 */
export function siteFormBlockers(confKey: string, data: any): string[] {
  if (confKey !== 'sites') return [];
  const d = data || {};
  const st = siteBaseUrlState(String(d.url == null ? '' : d.url), String(d.baseUrl == null ? '' : d.baseUrl));
  return st.needsManual ? [NO_DOMAIN_HINT] : [];
}
