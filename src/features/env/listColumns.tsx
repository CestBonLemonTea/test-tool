import React, { useEffect, useMemo, useState } from 'react';
import { Tooltip } from 'antd';
import api from '../../platform/api';
import { OverflowTip } from '../../components/OverflowTip';
import { useEnv } from './store';
import { apiUrlView, siteBaseUrl } from './resolve';
import { countEnvVars, parseEnvVars } from './siteFields';

/**
 * 「网站管理」「接口记录」两个列表上新增的环境列（v0.81.0）。
 *
 * 为什么做成 hook 而不是直接写进 CollectionPage 的 listMeta：
 *   listMeta 是「conf.listFields → 字段定义」的一一映射，列宽/渲染都靠
 *   renderListField 的 type 分支；而这三列的值是**算出来的**（引用接口数要跨集合，
 *   完整地址要跟当前环境联动），塞不进字段定义。所以这里出一份独立的列描述，
 *   CollectionPage 只负责把权重加进 totalWeight、把列拼进 columns —— 改一行就够。
 *
 * 数据必须真算：引用接口数按 apis 记录里的 siteId 现数，不缓存、不写死。
 */

export type EnvCol = {
  key: string;
  title: string;
  /** 与 FIELD_WEIGHT 同一套权重口径，参与百分比分摊 */
  weight: number;
  /**
   * 表格宽度小于这个值（px）时整列不渲染（v0.81.1）。
   * 用途只有一个：把「计数类」的次要列在窄窗口让位给要读的列，
   * 而不是让所有列一起被压到只能看省略号。省略这个字段＝永远渲染。
   */
  minTableW?: number;
  /** 该列的最小宽度（px），参与 shared/columnWidths 的下限抬升；不填用默认 120 */
  min?: number;
  render: (row: any) => React.ReactNode;
};

function monoTip(text: string, className: string, maxWidth = 520) {
  return <OverflowTip text={text} className={className} maxWidth={maxWidth} />;
}

export function useEnvColumns(confKey: string, rows: any[]): EnvCol[] {
  const env = useEnv();
  const [apis, setApis] = useState<any[]>([]);
  const [apisLoaded, setApisLoaded] = useState(false);
  const needApis = confKey === 'sites';

  useEffect(() => {
    if (!needApis) {
      setApis([]);
      setApisLoaded(false);
      return;
    }
    let live = true;
    api
      .records('apis')
      .then((res: any) => {
        if (!live) return;
        setApis((res && res.items) || []);
        setApisLoaded(true);
      })
      .catch(() => {
        if (!live) return;
        setApis([]);
        setApisLoaded(true);
      });
    return () => {
      live = false;
    };
  }, [needApis, rows.length]);

  const refCounts = useMemo(() => {
    const m = new Map<string, number>();
    for (const a of apis) {
      const d = (a && a.data) || {};
      const id = d.siteId == null ? '' : String(d.siteId).trim();
      if (!id) continue;
      m.set(id, (m.get(id) || 0) + 1);
    }
    return m;
  }, [apis]);

  return useMemo<EnvCol[]>(() => {
    if (confKey === 'sites') {
      return [
        {
          key: 'envBaseUrl',
          title: '根地址',
          // 2.0（v0.81.1）：这列是本页最主要的识别信息，1.7 时只剩 94px，
          // 「https://t-cloud.chehaiyang…」连域名都看不全
          weight: 2.0,
          // 120 而不是 140：默认窗口下表格只有 760 左右，根地址多要的 20px 是直接从
          // 「名称」身上抢的（名称是这一行的身份列）。露到域名够认机器就行，全地址悬停看。
          min: 120,
          render: (row: any) => {
            const base = siteBaseUrl(row);
            if (!base) return <span className="muted">未填</span>;
            return monoTip(base, 'ellipsis mono');
          }
        },
        {
          key: 'envVarCount',
          /*
           * 标题叫「变量」不是「变量数」（v0.81.1）：默认窗口下这一列只有 70 出头，
           * 三个整字 + 单元格内边距刚好放不下，表头被省略成「变…」——
           * 一个只剩半截的表头比短名字更难认。Tooltip 里仍然说全称。
           *
           * minTableW：表格窄于 980px 时整列不渲染。
           * 它只是一个计数（详情抽屉里能看到变量名），窗口一窄就该让位给
           * 「账号列表 / 根地址」这种真正要读的列 —— 不是把所有人一起压瘦。
           */
          title: '变量',
          weight: 0.6,
          minTableW: 980,
          render: (row: any) => {
            const d = (row && row.data) || {};
            const n = countEnvVars(d.variables);
            if (!n) return <span className="muted">0</span>;
            const names = parseEnvVars(d.variables)
              .rows.filter((r) => r.key)
              .map((r) => r.key + (r.secret ? '（密钥）' : ''))
              .join('、');
            return (
              <Tooltip title={names}>
                <span className="mono env-count">{n}</span>
              </Tooltip>
            );
          }
        },
        {
          key: 'envApiRefs',
          // 「引用接口数」→「引用」：同「变量」，窄列下原来被截成「引用…」
          // minTableW 同「变量」：计数类列，窄窗口让位（接口记录页能看到绑定关系）
          title: '引用',
          weight: 0.7,
          minTableW: 980,
          render: (row: any) => {
            const id = String((row && row.id) || '');
            if (!apisLoaded) return <span className="muted">—</span>;
            const n = refCounts.get(id) || 0;
            const tip =
              n > 0
                ? '有 ' + n + ' 条接口绑在了这套环境上（按接口记录的绑定环境统计）'
                : '还没有接口绑定这套环境；没绑定的接口跟着右上角「当前环境」走';
            return (
              <Tooltip title={tip}>
                <span className={n ? 'mono env-count' : 'muted env-count'}>{n}</span>
              </Tooltip>
            );
          }
        }
      ];
    }

    if (confKey === 'apis') {
      return [
        {
          key: 'envFullUrl',
          /*
           * 标题只留「完整地址」（v0.81.1）：原来叫「完整地址（当前环境）」，
           * 11 个字符 + 内边距要 140px 以上，窄窗口下表头自己先被截成「完整地址（当…」。
           * 「当前环境」这层意思放到列 Tooltip 里说 —— 表头首先是让人扫一眼找到列。
           */
          title: '完整地址',
          weight: 2.4,
          /*
           * 220：这列是接口记录页的主要识别信息，域名 + 一级路径要能扫出来
           * （「https://staging.refund.example.c…」）。名称列并不长，让 40px 过来值。
           */
          min: 220,
          render: (row: any) => {
            const view = apiUrlView(row, env.sites, env.currentId);
            if (!view.url) {
              // 没有地址就说明白为什么 —— 尤其绑了别的环境时，绝不用当前环境的值冒充
              const tip = view.hint || view.note;
              return (
                <Tooltip title={tip}>
                  <span className="muted env-url-note">{view.note || '暂无地址'}</span>
                </Tooltip>
              );
            }
            if (!view.hint) return monoTip(view.url, 'ellipsis mono');
            return (
              <Tooltip title={view.hint}>
                <span>{monoTip(view.url, 'ellipsis mono')}</span>
              </Tooltip>
            );
          }
        }
      ];
    }

    return [];
  }, [confKey, env.sites, env.currentId, refCounts, apisLoaded]);
}
