import React from 'react';
import { DownOutlined, UpOutlined } from '@ant-design/icons';

/**
 * 折叠筛选卡（v1.2.0 从 CollectionPage 抽出来）。
 *
 * 为什么要抽：用户要求「索引页的目录 + 筛选也做成这个样式」。这一套卡
 * （标题行「筛选」+「N 项生效」+ 展开/收起 + 口径提示，展开后一维一行、
 * 右边挂计数胶囊）原本是写死在 CollectionPage 里的 JSX，四个索引页要么复制
 * 一遍（两份真相，改一处忘一处），要么就没有。所以这里做成纯展示组件：
 * 自己只管画，筛选状态与计数仍然由各页算好传进来。
 *
 * 为什么不用 antd 的 Collapse（沿用原注释的结论）：它自带一层内边距和 16px
 * 的字号节奏，塞进 320~360px 的窄栏会把每一行都顶到两行高；这里只有一个折叠
 * 开关，一个 button + 条件渲染就够了，不引组件（也就不引入新的样式依赖）。
 *
 * 计数为什么 0 也渲染：0 是一条结论（「这一批里没有异常」），滤掉它等于把
 * 这条信息一起藏了。
 */
export type FilterDimRow = { value: string; label: string; count: number };
export type FilterDim = {
  key: string;
  title: string;
  /** 当前选中值；空串表示这一维没生效 */
  value: string;
  rows: FilterDimRow[];
};

type Props = {
  dims: FilterDim[];
  /** 「全部」那一行的计数（= 当前已载入的记录数） */
  total: number;
  /**
   * 可选：按维度给「全部」行单独算计数。
   *
   * 集合页里所有维度共用 `total`（全量记录数），是因为它的维度都挂在同一批
   * 记录上；索引页不一样 —— 「风险：全部」应该是「放开风险、其他条件照旧」
   * 的条数，跟别的维度的「全部」不是同一个数。给了这个函数就按维度算，
   * 不给就退回 `total`（集合页行为一位不变）。
   */
  totalOf?: (dimKey: string) => number;
  /** 有几维正在生效 */
  activeCount: number;
  /** 标题行下面那句口径提示（折叠时也看得见） */
  note: string;
  open: boolean;
  onToggle: () => void;
  onPick: (dimKey: string, value: string) => void;
  onClear: () => void;
  /** 显示「清空全部筛选」的条件，由调用方决定（集合页还看搜索词） */
  showClear: boolean;
  /** aria-controls 的 id 前缀：同屏只有一个筛选卡，但索引页和集合页会撞名 */
  idPrefix?: string;
  /** 折叠卡的 ref（集合页要拿它做「点空白处收起」） */
  cardRef?: React.Ref<HTMLDivElement>;
};

export default function FilterCard({
  dims,
  total,
  totalOf,
  activeCount,
  note,
  open,
  onToggle,
  onPick,
  onClear,
  showClear,
  idPrefix = 'collection',
  cardRef
}: Props) {
  const bodyId = idPrefix + '-filter-body';
  return (
    <div className={'collection-filter' + (open ? '' : ' is-folded')} ref={cardRef}>
      <button
        type="button"
        className="collection-filter-head"
        aria-expanded={open}
        aria-controls={bodyId}
        onClick={onToggle}
      >
        <span className="collection-filter-title">筛选</span>
        {activeCount ? <span className="collection-filter-badge">{activeCount} 项生效</span> : null}
        {/* 展开/收起做成一颗看得见的按钮（原来那个 12px 的 ⌄ 几乎看不出来） */}
        <span className="collection-filter-toggle" aria-hidden="true">
          {open ? '收起' : '展开'}
          <span className="collection-filter-caret">{open ? <UpOutlined /> : <DownOutlined />}</span>
        </span>
        <span className="collection-filter-note">{note}</span>
      </button>
      {open ? (
        <div className="collection-filter-body" id={bodyId}>
          {dims.map((d) => (
            <div className="filter-dim" key={d.key}>
              <div className="filter-dim-title">{d.title}</div>
              {/* 「全部」行：点它 = 清掉这一维（全局清空是底部那颗按钮 / 空态里的按钮） */}
              <button
                type="button"
                className={'filter-row' + (!d.value ? ' active' : '')}
                onClick={() => onPick(d.key, '')}
                aria-pressed={!d.value}
              >
                <span className="filter-row-name">全部</span>
                <span className="filter-count">{totalOf ? totalOf(d.key) : total}</span>
              </button>
              {d.rows.map((r) => (
                <button
                  key={r.value}
                  type="button"
                  className={'filter-row' + (d.value === r.value ? ' active' : '')}
                  onClick={() => onPick(d.key, r.value)}
                  aria-pressed={d.value === r.value}
                  title={d.title + '：' + r.label + '（' + r.count + ' 条）'}
                >
                  <span className="filter-row-name">{r.label}</span>
                  <span className={'filter-count' + (r.count ? '' : ' is-zero')}>{r.count}</span>
                </button>
              ))}
            </div>
          ))}
          {showClear ? (
            <button type="button" className="filter-clear" onClick={onClear}>
              清空全部筛选
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
