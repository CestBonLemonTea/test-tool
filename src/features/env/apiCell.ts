/**
 * 接口记录列表「接口」格的第二行（v0.81.3）—— 纯逻辑，不碰 React。
 *
 * 一行灰字要说清三件事：路径、参数/头各几个、body 是什么格式。
 * 全部从记录里**现算**（paramTable / headers / bodyType / body），不写死、不缓存 ——
 * 写死的数字迟早和真实记录对不上，那比不显示更误导。
 *
 * 形状照 `src/pages/JmxPage.tsx` 的「脚本」列（名字一行 + 指标一行），不另造一套。
 */
import { METHOD_OPTIONS } from '../../../shared/collections';
import { apiPathOf } from '../../../shared/envResolve';

/** body 类型的短标签：列表里宽度紧张，`x-www-form-urlencoded` 这种全名会把一行撑爆 */
const BODY_SHORT: Record<string, string> = {
  none: '无',
  json: 'JSON',
  'form-data': 'form',
  'x-www-form-urlencoded': 'form',
  xml: 'XML',
  text: 'text',
  binary: 'binary',
  graphql: 'GraphQL',
  msgpack: 'msgpack'
};

/** 头部字段按「一行一个」存（也兼容数组形态）；空行不算 */
export function countHeaderLines(headers: any): number {
  if (Array.isArray(headers)) return headers.filter((x) => String(x == null ? '' : x).trim()).length;
  const s = String(headers == null ? '' : headers);
  if (!s.trim()) return 0;
  return s.split(/\r?\n/).filter((line) => line.trim()).length;
}

/** 参数个数：优先数 paramTable（结构化那张表），没有就按 params 文本的非空行数 */
export function countApiParams(data: any): number {
  const d = data || {};
  if (Array.isArray(d.paramTable)) {
    return d.paramTable.filter((row: any) => row && String(row.name == null ? '' : row.name).trim()).length;
  }
  const s = String(d.params == null ? '' : d.params);
  if (!s.trim()) return 0;
  return s.split(/\r?\n/).filter((line) => line.trim()).length;
}

/** body 类型 → 短标签；空 / none → 「无」 */
export function bodyTypeLabel(data: any): string {
  const d = data || {};
  const t = String(d.bodyType == null ? '' : d.bodyType).trim().toLowerCase();
  if (!t || t === 'none') {
    // bodyType 没填但正文里有东西（老记录）—— 别谎称「无」
    return String(d.body == null ? '' : d.body).trim() ? 'raw' : '无';
  }
  return BODY_SHORT[t] || t;
}

export type ApiCellMeta = {
  /** HTTP 方法（大写；没填 → GET，和表单默认值一致） */
  method: string;
  /** 已有的方法色（METHOD_OPTIONS），不在这里另起一套配色 */
  color: string;
  /** 路径（绝对地址会被剥成路径） */
  path: string;
  paramCount: number;
  headerCount: number;
  bodyLabel: string;
  /** 第二行整句：`/api/x · 3 参数 · 2 头 · JSON` */
  meta: string;
};

export function apiCellMeta(record: any): ApiCellMeta {
  const d = (record && record.data) || {};
  const method = String(d.method == null ? '' : d.method).trim().toUpperCase() || 'GET';
  const hit = METHOD_OPTIONS.find((o: any) => String(o.value).toUpperCase() === method);
  const color = (hit && hit.color) || 'default';
  const path = apiPathOf({ data: d }) || '（没有路径）';
  const paramCount = countApiParams(d);
  const headerCount = countHeaderLines(d.headers);
  const bodyLabel = bodyTypeLabel(d);
  const meta = path + ' · ' + paramCount + ' 参数 · ' + headerCount + ' 头 · ' + bodyLabel;
  return { method, color, path, paramCount, headerCount, bodyLabel, meta };
}
