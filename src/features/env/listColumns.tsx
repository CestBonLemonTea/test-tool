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
          weight: 1.7,
          render: (row: any) => {
            const base = siteBaseUrl(row);
            if (!base) return <span className="muted">未填</span>;
            return monoTip(base, 'ellipsis mono');
          }
        },
        {
          key: 'envVarCount',
          title: '变量数',
          weight: 0.7,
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
          title: '引用接口数',
          weight: 0.9,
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
          title: '完整地址（当前环境）',
          weight: 2.4,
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
