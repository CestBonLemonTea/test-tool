import React, { useMemo, useState } from 'react';
import { Segmented, Button, Tooltip, Tag } from 'antd';
import { toTable } from '../../shared/jsonTable.js';
import CodeBlock from './CodeBlock';

type Props = {
  /** 字段名（headers / body / paramTable） */
  fieldKey: string;
  /** 字段原文 */
  raw: string;
  /**
   * JSON 视图里代码块的最大高度（默认 260）。
   *
   * 详情页传 `'none'`：那里外层已经有一个滚动条了，内部再套一个是「右侧两条滚动条」的
   * 直接来源（v1.3.3）。超长内容由 CodeBlock 自己的 400 行折叠兜底，不会失控。
   */
  maxHeight?: number | string;
  /**
   * 代码块超过多少行先折叠（透传给 CodeBlock；默认 400）。
   *
   * 详情页在 maxHeight='none' 之后，几十行的 JSON 会整段铺开 —— 既没有内部滚动条
   * 也没有折叠按钮，跟「点开再看」的老手感差太多。传 20 就恢复折叠形态：
   * 只渲染前 20 行 + 「展开全部（共 N 行）」，依然不产生第二条滚动条。
   */
  collapseAt?: number;
};

/** 折叠阈值：超过这么多行就折叠 */
const COLLAPSE_AT = 5;
/** 代码块的默认最大高度（表单里按这个截，详情页会覆盖成 none） */
const DEFAULT_MAX_HEIGHT = 260;

/**
 * 参数表格：paramTable 是 [{in,name,required,type,example,desc}] 的 JSON 数组，
 * 渲染成 4 列表格（参数名 / 位置 / 类型 / 说明），比 JSON 好读。
 */
function ParamTable({
  raw,
  maxHeight = DEFAULT_MAX_HEIGHT,
  collapseAt
}: {
  raw: string;
  maxHeight?: number | string;
  collapseAt?: number;
}) {
  const [expanded, setExpanded] = useState(false);

  const rows = useMemo(() => {
    try {
      const arr = JSON.parse(raw);
      return Array.isArray(arr) ? arr : [];
    } catch (e) {
      return [];
    }
  }, [raw]);

  if (!rows.length) {
    // 表化失败（不是合法 JSON 数组）：原样展示，语言自动识别（能当 JSON 就按 JSON 染）
    return <CodeBlock code={String(raw)} maxHeight={maxHeight} collapseAt={collapseAt} />;
  }

  const shown = expanded ? rows : rows.slice(0, COLLAPSE_AT);
  const needCollapse = rows.length > COLLAPSE_AT;

  return (
    <div className="json-table-wrap">
      <div className="json-table-head">
        <span className="muted" style={{ fontSize: 12 }}>
          {rows.length} 个参数
        </span>
      </div>
      <div className="json-table param-grid">
        <div className="json-table-row json-table-header">
          <div className="json-table-key">参数名</div>
          <div className="json-table-value">位置</div>
          <div className="json-table-value">类型</div>
          <div className="json-table-value">说明</div>
        </div>
        {shown.map((r: any, i: number) => (
          <div className="json-table-row" key={i}>
            <div className="json-table-key mono" title={String(r.name || '')}>
              {r.name}
              {r.required ? <span style={{ color: '#e5534b' }}> *</span> : null}
            </div>
            <div className="json-table-value" title={String(r.in || '')}>
              <Tag style={{ margin: 0 }}>{r.in}</Tag>
            </div>
            <div className="json-table-value mono" title={String(r.type || '')}>
              {r.type || '—'}
            </div>
            <div className="json-table-value">
              {r.desc || <span className="muted">—</span>}
              {r.example ? (
                <span className="muted" style={{ marginLeft: 6, fontSize: 12 }}>
                  例：{r.example}
                </span>
              ) : null}
            </div>
          </div>
        ))}
      </div>
      {needCollapse ? (
        <div className="json-table-more">
          <Button type="link" size="small" onClick={() => setExpanded((v) => !v)}>
            {expanded ? '收起' : `展开全部（共 ${rows.length} 个）`}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

/**
 * JSON / 表格 双视图。
 *
 * - headers：按行 + 冒号解析成键值对
 * - body：JSON.parse 后转表格（非 JSON 不提供表格视图）
 * - paramTable：专门的参数表格（4 列）
 * - 表格只读，编辑还是切回 JSON
 * - 超过 5 行折叠，可展开
 */
export default function JsonTableToggle({
  fieldKey,
  raw,
  maxHeight = DEFAULT_MAX_HEIGHT,
  collapseAt
}: Props) {
  // paramTable 用专门的表格
  if (fieldKey === 'paramTable') {
    return <ParamTable raw={raw} maxHeight={maxHeight} collapseAt={collapseAt} />;
  }

  const table = useMemo(() => toTable(fieldKey, raw), [fieldKey, raw]);
  const [view, setView] = useState<'table' | 'json'>(table.canTable ? 'table' : 'json');
  const [expanded, setExpanded] = useState(false);

  // 不能表格化：直接显示原文（自动识别 json / 纯文本）
  if (!table.canTable) {
    return <CodeBlock code={String(raw)} maxHeight={maxHeight} collapseAt={collapseAt} />;
  }

  const rows = expanded ? table.rows : table.rows.slice(0, COLLAPSE_AT);
  const needCollapse = table.total > COLLAPSE_AT;

  return (
    <div className="json-table-wrap">
      <div className="json-table-head">
        <Segmented
          size="small"
          value={view}
          onChange={(v) => setView(v as 'table' | 'json')}
          options={[
            { label: '表格', value: 'table' },
            { label: 'JSON', value: 'json' }
          ]}
        />
        <span className="muted" style={{ fontSize: 12 }}>
          {table.total} 行
        </span>
      </div>

      {view === 'table' ? (
        <>
          <div className="json-table">
            <div className="json-table-row json-table-header">
              <div className="json-table-key">参数名</div>
              <div className="json-table-value">参数值</div>
            </div>
            {rows.map((r: any, i: number) => (
              <div className="json-table-row" key={i}>
                <div className="json-table-key mono" title={r.key}>
                  {r.key}
                </div>
                <div className="json-table-value">
                  {r.complex ? (
                    <Tooltip title={<pre className="json-table-tip mono">{r.title}</pre>} placement="left">
                      <span className="json-table-complex">{r.value}</span>
                    </Tooltip>
                  ) : (
                    <span className="mono" title={r.title}>
                      {r.value}
                    </span>
                  )}
                </div>
              </div>
            ))}
          </div>

          {needCollapse ? (
            <div className="json-table-more">
              <Button type="link" size="small" onClick={() => setExpanded((v) => !v)}>
                {expanded ? '收起' : `展开全部（共 ${table.total} 行）`}
              </Button>
            </div>
          ) : null}
        </>
      ) : (
        /*
         * 原文视图：和表格视图共用同一份原文，只是不再折叠（表格视图负责折叠）。
         * 语言交给自动识别而不是写死 json —— 这个组件也用在 headers 上
         * （`Key: Value` 每行一条，不是 JSON），写死会让徽标和染色都在说谎。
         */
        <CodeBlock code={String(raw)} maxHeight={maxHeight} collapseAt={collapseAt} />
      )}
    </div>
  );
}
