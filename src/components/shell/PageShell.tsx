import React from 'react';
import { DownOutlined, UpOutlined } from '@ant-design/icons';

/**
 * 列表页五区骨架。
 *
 * 为什么要有这个组件：
 *   改造前 `.main` 自己滚、`.panel` 里又滚一层，两个滚动容器叠在一起，
 *   表格滚下去表头就跟着走；筛选条和统计卡也随页面滚走。
 *   现在只保留 `.pg-body` 一个滚动区：
 *
 *     Z1 顶部条 .pg-head     72px 渐变窄条（标题行 + 工具行），折叠 36px
 *     Z2 工具行 .pg-bar      36px，住在 .pg-head 里
 *     Z3 内容   .pg-body     1fr，★唯一滚动区★
 *     Z4 结果   .pg-dock     可选，40%，独立滚动（详情/对比类结果）
 *     Z5 状态栏 .pg-status   26px，--bg-subtle
 *
 *   页面不需要自己写 flex/高度，只要把内容塞进对应插槽。
 *
 *   v0.89.0「观感复兴」只动了 Z1/Z2 的**外观**：原来 44px 无底色页头 +
 *   40px 白底工具条两层共 88px，现在并成一条 72px 的渐变带（工具行在带内），
 *   正文反而多 12px。页面传进来的 props 一个没变，数据流没动。
 *
 * 注意：`.pg-body` 是唯一滚动区后，antd <Table> 必须开 sticky 才能固定表头。
 * 见 CollectionPage 里 `sticky={{ offsetHeader: 0 }}` 旁的实测说明。
 */

export interface PageShellProps {
  title: React.ReactNode;
  desc?: React.ReactNode;
  /** 页头计数（「5 条」）；0 也会显示，undefined 不占位 */
  count?: number;
  /** 页头右上，通常 1 个 primary + 1 个「⋯」 */
  actions?: React.ReactNode;
  /** 工具行（筛选 / 搜索）；有它才出折叠按钮 */
  bar?: React.ReactNode;
  /** 可选结果区：给详情、对比、日志这类需要独立滚动的区域 */
  dock?: React.ReactNode;
  /** 状态栏 */
  status?: React.ReactNode;
  /** true = 内容区吃满并内部滚动（列表页用） */
  fill?: boolean;
  children: React.ReactNode;
}

export default function PageShell({
  title,
  desc,
  count,
  actions,
  bar,
  dock,
  status,
  fill,
  children
}: PageShellProps) {
  /**
   * 顶部条折叠状态（v0.89.0）。
   *
   * 只存组件内存、默认展开、**不落设置库**：
   * v0.76.5 的教训是「把折叠状态记住了，用户下次进来找不到筛选条」。
   * 每次进页面都从展开开始 —— 大不了多点一次，好过东西凭空消失。
   */
  const [folded, setFolded] = React.useState(false);
  /** 工具行的 id：给折叠按钮的 aria-controls 用（读屏要知道它控制的是哪块） */
  const barId = React.useId();
  /** 没有工具行就没有可折叠的东西，按钮不渲染（点了没反应比不显示更糟） */
  const foldable = !!bar;

  return (
    <div className={'pg' + (fill ? ' pg--fill' : '') + (folded ? ' pg--folded' : '')}>
      <section className="pg-surface">
        <header className="pg-head">
          <div className="pg-head-row">
            <div className="pg-head-main">
              {/*
                为什么标题是 <h1> 而不是 <div>：6 个集合页是用户停留最久的页面，
                改造前它们一个标题标签都没有，读屏用户按标题跳转只能拿到空列表。
                <h1> 自带 UA 的 margin: .67em 0，会把条撑高、标题下沉 ——
                这一层由 styles.css 的 .pg-title { margin: 0 } 压掉（字号/行高/字重
                .pg-title 本来就有，跟 .page-title 用同一套数）。
              */}
              <h1 className="pg-title">
                <span className="pg-title-text">{title}</span>
                {count !== undefined ? <span className="pg-count">{count} 条</span> : null}
              </h1>
              {desc ? <div className="pg-desc">{desc}</div> : null}
            </div>
            {/*
          右侧竖列（v0.91.3 用户批注）：动作按钮 + 折叠钮包进一个绝对定位容器，
          在**整条 72px 页头里垂直居中**。
          以前它们跟标题同处第一行，而标题行只占上半条 —— 视觉上偏上；
          右边「工具行」所在的那半边本来就是空的，悬到中线反而更舒展。
        */}
        <div className="pg-head-side">
  {actions ? <div className="pg-actions">{actions}</div> : null}
              {foldable ? (
                <button
                  type="button"
                  className="pg-fold"
                  aria-expanded={!folded}
                  aria-controls={folded ? undefined : barId}
                  aria-label={folded ? '展开工具条' : '收起工具条'}
                  title={folded ? '展开工具条' : '收起工具条'}
                  onClick={() => setFolded((v) => !v)}
                >
                  {folded ? <DownOutlined /> : <UpOutlined />}
                </button>
              ) : null}
        </div>
          </div>
          {bar && !folded ? (
            <div className="pg-bar" id={barId}>
              {bar}
            </div>
          ) : null}
        </header>
        <div className="pg-body">{children}</div>
        {dock ? <div className="pg-dock">{dock}</div> : null}
        {status ? <div className="pg-status">{status}</div> : null}
      </section>
    </div>
  );
}
