import React, { useState } from 'react';
import { Popover } from 'antd';
import { CheckOutlined, DownOutlined } from '@ant-design/icons';

/**
 * 筛选浮层（v1.3.0，取代 v1.2.0 的折叠筛选卡 FilterCard）。
 *
 * 用户要的三件事，逐条对应：
 * 1. **展开不挤列表** —— 原来是卡片直接长在页面流里（折叠条 / 通栏条），展开就往下
 *    顶，表格跟着跳；现在整块变成一个浮层，绝对定位盖在列表上方，页面高度纹丝不动。
 * 2. **可多选** —— 每维不再是单选：同一维选了多个值取「或」（冒烟 **或** 高风险），
 *    不同维之间取「与」（风险=冒烟 **且** 格式=JSON）。单选时代点一项就替换，
 *    多选时代点一项是切换，所以每行前面挂一个勾选框，让「已选几个」看得见。
 * 3. **点空白处收起** —— 交给 antd Popover 的 click-outside 处理，不用自己挂
 *    document 监听（自建的那版要处理时机、要清理、还得防住浮层内部的点击）。
 *
 * 为什么用 Popover 而不是自己画一层绝对定位：定位要算「贴右边界不溢出」、
 * 要处理滚动容器里的坐标、要管 z-index 和点击外部 —— 这些 antd 都做过了，
 * 自己再来一遍只会多一份会发霉的代码。
 *
 * 计数为什么 0 也渲染：0 是一条结论（「这一批里没有异常」），滤掉它等于把这条信息一起藏了。
 */
export type FilterDimRow = { value: string; label: string; count: number };
export type FilterDim = {
  key: string;
  title: string;
  /** 当前选中的值（多选）；空数组表示这一维没生效 */
  values: string[];
  rows: FilterDimRow[];
};

type Props = {
  dims: FilterDim[];
  /**
   * 可选：按维度给「全部」行单独算计数。
   *
   * 集合页里所有维度共用「已载入的记录数」，是因为它的维度都挂在同一批记录上；
   * 索引页不一样 —— 「风险：全部」应该是「放开风险、其他条件照旧」的条数，
   * 跟别的维度的「全部」不是同一个数。不给就退回所有维度同一个数。
   */
  totalOf?: (dimKey: string) => number;
  /** 兜底计数：没给 totalOf 时用它 */
  total: number;
  /** 有几维正在生效（不是选中值个数：一维里选 3 个仍算 1 维） */
  activeCount: number;
  /** 浮层底部那句口径提示 */
  note: string;
  /** 点某一项 = 切换该值的选中状态 */
  onToggleValue: (dimKey: string, value: string) => void;
  /** 点「全部」行 = 清掉这一维 */
  onClearDim: (dimKey: string) => void;
  onClear: () => void;
  /** 显示「清空全部筛选」的条件，由调用方决定（集合页还看搜索词） */
  showClear: boolean;
  idPrefix?: string;
  /** 触发器额外类名：索引页要跟集合页的工具行节奏对齐 */
  triggerClassName?: string;
};

export default function FilterPopover({
  dims,
  totalOf,
  total,
  activeCount,
  note,
  onToggleValue,
  onClearDim,
  onClear,
  showClear,
  idPrefix = 'collection',
  triggerClassName
}: Props) {
  const [open, setOpen] = useState(false);
  const bodyId = idPrefix + '-filter-pop';

  const body = (
    <div className="filter-pop-body" id={bodyId}>
      {dims.map((d) => {
        const none = d.values.length === 0;
        return (
          <div className="filter-dim" key={d.key}>
            <div className="filter-dim-title">{d.title}</div>
            {/* 「全部」行：点它 = 清掉这一维（多选时代的「取消全选」） */}
            <button
              type="button"
              className={'filter-row' + (none ? ' active' : '')}
              onClick={() => onClearDim(d.key)}
              aria-pressed={none}
            >
              <span className={'filter-tick' + (none ? ' is-on' : '')} aria-hidden="true">
                {none ? <CheckOutlined /> : null}
              </span>
              <span className="filter-row-name">全部</span>
              <span className="filter-count">{totalOf ? totalOf(d.key) : total}</span>
            </button>
            {d.rows.map((r) => {
              const on = d.values.indexOf(r.value) >= 0;
              return (
                <button
                  key={r.value}
                  type="button"
                  className={'filter-row' + (on ? ' active' : '')}
                  onClick={() => onToggleValue(d.key, r.value)}
                  aria-pressed={on}
                  title={d.title + '：' + r.label + '（' + r.count + ' 条）'}
                >
                  <span className={'filter-tick' + (on ? ' is-on' : '')} aria-hidden="true">
                    {on ? <CheckOutlined /> : null}
                  </span>
                  <span className="filter-row-name">{r.label}</span>
                  <span className={'filter-count' + (r.count ? '' : ' is-zero')}>{r.count}</span>
                </button>
              );
            })}
          </div>
        );
      })}
      {showClear ? (
        <button type="button" className="filter-clear" onClick={onClear}>
          清空全部筛选
        </button>
      ) : null}
      {/* 口径提示进浮层：工具行上放不下，但它又是「这些数不是全库结论」的唯一出口 */}
      <div className="filter-pop-note">{note}</div>
    </div>
  );

  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      trigger="click"
      placement="bottomRight"
      arrow={{ pointAtCenter: true }}
      overlayClassName="filter-pop"
      content={body}
      destroyTooltipOnHide
    >
      <button
        type="button"
        className={'filter-trigger' + (activeCount ? ' is-active' : '') + (triggerClassName ? ' ' + triggerClassName : '')}
        aria-expanded={open}
        aria-controls={bodyId}
        title={activeCount ? activeCount + ' 个筛选维度正在生效' : '筛选'}
      >
        <span>筛选</span>
        {activeCount ? <span className="filter-trigger-badge">{activeCount}</span> : null}
        <DownOutlined className="filter-trigger-caret" />
      </button>
    </Popover>
  );
}
