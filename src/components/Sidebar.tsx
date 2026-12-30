import React, { useEffect, useState } from 'react';
import { SettingOutlined, LockOutlined } from '@ant-design/icons';
import Icon from '../icons';
import { BRAND_ICON } from '../assets/brand';
import { COLLECTIONS, TOOLS } from '../../shared/collections';
import EnvSwitcher from '../features/env/EnvSwitcher';
import type { OnNavigate } from '../route';

type Props = {
  route: any;
  onNavigate: OnNavigate;
  counts: Record<string, number>;
  onLock: () => void;
  /** 回收站条数（单独传：它不在 counts 里，counts 只统计各集合的未删除记录） */
  trashCount?: number;
  /** 应用版本（来自 app:init 的 boot.version，即 package.json 那个号）；不写死 */
  version?: string;
};

/**
 * 侧栏（v0.91.0 改版）：品牌块 → 分组标签 → 列表 → 环境块 → 底部动作。
 *
 * 改版的三个动因：
 *   1. 原来 4 个分组标题一路竖排下去，15 个入口在小屏上要滚两三屏才看得全；
 *      改成一排分段标签之后，一次只显示一组，视线不用来回扫。
 *   2. 分组标签**只存组件内存**（和折叠状态同一套路），不落设置库：
 *      这是「我这一下想看哪组」，不是配置项；哪天顺手改了你的设置才叫烦。
 *   3. 页头那组「当前环境 + 根地址 + 环境标签」整组搬进侧栏底部（见 EnvSwitcher），
 *      页头不再有第二处真源。
 */
export default function Sidebar({ route, onNavigate, counts, onLock, trashCount = 0, version }: Props) {
  const caseItem = { key: 'cases', name: '测试用例', icon: 'ProfileOutlined', isCase: true };
  const jmxItem = { key: 'jmx', name: '压测脚本', icon: 'DashboardOutlined', isJmx: true };
  const kbItem = { key: 'kb', name: '知识库', icon: 'BookOutlined', isKb: true };
  const notesItem = { key: 'notes', name: '测试笔记', icon: 'FileTextOutlined', isNotes: true };
  /** 回收站：独立一项，挂在「资产」组最后 —— 删掉的东西就在资产里，找回去最顺手 */
  const trashItem = { key: 'trash', name: '回收站', icon: 'DeleteOutlined', isTrash: true };
  /**
   * 资产组排序（v1.21.0）：需求待办排第一 —— 每天一打开就先看它；其余集合保持 collections.js 的原顺序。
   *
   * 为什么不直接把 todos 挪到 COLLECTIONS 数组第一位：App 的 HOME_KEY = COLLECTIONS[0].key，
   * 那样会顺手把启动首页从「网站管理」改成待办看板 —— 这次没要求改首页，所以只在侧栏排序。
   */
  const assetItems = [...COLLECTIONS.filter((c: any) => c.group === '资产')];
  const todoItem = assetItems.find((c: any) => c.key === 'todos');
  const orderedAssets = todoItem ? [todoItem, ...assetItems.filter((c: any) => c.key !== 'todos')] : assetItems;
  /**
   * 侧栏分组：按「测试工作流」排序。
   *
   *   资产   → 网站/账号、接口记录、SQL 片段、测试执行（存什么）
   *   索引   → 测试用例、压测脚本、知识库、测试笔记（读什么）
   *   自动化 → 代码生成、代码调试、代码体检、报告分析（写/跑/查）
   *   辅助   → 测试数据、JSON 工具、工具箱（日常小工具）
   */
  const groups = [
    { label: '资产', items: [...orderedAssets, trashItem] },
    { label: '索引', items: [caseItem, jmxItem, kbItem, notesItem] },
    {
      label: '自动化',
      items: TOOLS.filter((t: any) => t.group === '自动化').map((t: any) => ({
        key: t.key,
        name: t.name,
        icon: t.icon,
        isTool: true
      }))
    },
    {
      label: '辅助',
      items: TOOLS.filter((t: any) => t.group === '辅助').map((t: any) => ({
        key: t.key,
        name: t.name,
        icon: t.icon,
        isTool: true
      }))
    }
  ];

  const isActive = (item: any) => {
    if (item.isTool) return route.type === 'tool' && route.key === item.key;
    if (item.isCase) return route.type === 'cases';
    if (item.isJmx) return route.type === 'jmx';
    if (item.isKb) return route.type === 'kb';
    if (item.isNotes) return route.type === 'notes';
    if (item.isTrash) return route.type === 'trash';
    // 待办看板走专用路由 type:'todos'；按 collection 跳进来的也认，避免出现「进了页面但侧栏没选中」
    if (item.key === 'todos') return route.type === 'todos' || (route.type === 'collection' && route.key === 'todos');
    return route.type === 'collection' && route.key === item.key;
  };

  /**
   * 当前分组：**只存组件内存**，不落设置库（也就不进 SettingsPage）。
   *
   * 初值按当前路由反推 —— 从「接口记录」跳到「代码生成」时，侧栏该跟着翻到
   * 「自动化」那组，否则用户点完发现侧栏里一个选中项都没有（人就开始怀疑点击没生效）。
   * 之后用户手点标签就以手点的为准，不再被路由拉着跳。
   */
  const groupOfRoute = (() => {
    for (const g of groups) {
      if (g.items.some((it: any) => isActive(it))) return g.label;
    }
    return '';
  })();
  const [picked, setPicked] = useState<string>('');
  /**
   * v1.16.1：路由一变（快捷窗 Ctrl+Alt+K 跳转 / 页面之间 onNavigate 等）就把分组
   * 切到这条路由所在的那组。
   *
   * 旧版只靠 `picked || groupOfRoute`：用户只要手点过一次分组标签（picked 非空），
   * 之后从快捷窗跳到别组的页面时侧栏还停在旧组 —— 新页面的入口根本不在眼前，
   * 看起来就像「没同步」。现在：手点标签还是立即生效（不触发路由变化，不会被拉回去）；
   * 但是：路由必须按**对象身份**当依赖 —— 快捷窗跳到与当前**同一个路由**时，
   * type/key 的字符串没变但 setRoute 仍传了一个新对象；只盯字符串就不会触发，
   * 侧栏还是停在手点的旧组。手点标签不碰 route 对象，所以不会被这个 effect 拉回去。
   */
  useEffect(() => {
    for (const g of groups) {
      if (g.items.some((it: any) => isActive(it))) {
        setPicked(g.label);
        return;
      }
    }
    // 路由不在侧栏任何一组里（比如设置页）：保留用户当前停留的分组，不乱跳
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [route]);
  /** 用户手动选过就先按他的选择；否则按路由反推（不写进 localStorage，见上） */
  const activeLabel = picked || groupOfRoute || groups[0].label;
  const activeGroup = groups.find((g) => g.label === activeLabel) || groups[0];

  const go = (item: any) => {
    if (item.isTool) onNavigate({ type: 'tool', key: item.key });
    else if (item.isCase) onNavigate({ type: 'cases' });
    else if (item.isJmx) onNavigate({ type: 'jmx' });
    else if (item.isKb) onNavigate({ type: 'kb' });
    else if (item.isNotes) onNavigate({ type: 'notes' });
    else if (item.isTrash) onNavigate({ type: 'trash' });
    else if (item.key === 'todos') onNavigate({ type: 'todos' });
    else onNavigate({ type: 'collection', key: item.key });
  };

  /** 角标数字：回收站自己一份，其他按集合计数 */
  const badgeOf = (item: any) => {
    if (item.isTrash) return Number(trashCount) || 0;
    if (item.isTool || item.isCase || item.isJmx || item.isKb || item.isNotes) return 0;
    return Number(counts[item.key]) || 0;
  };

  /**
   * 导航项键盘处理：Enter / Space 等同点击。
   *
   * 侧栏原来全是 `<div onClick>`，纯键盘用户完全够不到（全 src 0 个 tabIndex）。
   * 这里补最小集：可聚焦 + 语义角色 + 键盘激活，不引入整套 roving tabindex。
   */
  const onItemKeyDown = (e: React.KeyboardEvent<HTMLDivElement>, item: any) => {
    if (e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar') {
      e.preventDefault();
      go(item);
    }
  };

  return (
    <aside className="sidebar">
      {/*
        品牌块（v0.91.0）：原来这里是 .brand（LOGO + 测试工作台 + 本地 · 加密存储）。
        现在同一块位置放三行事实：工作台 / 版本号 / 存储方式 ——
        版本号从 build 注入的 boot.version 拿（和「设置 → 关于」、配置文件头的
        「由 X 生成」是同一个 number），不在这里写死。
      */}
      <div className="brand">
        {/* 品牌图标：用户提供的立绘（裁成正方形 + 内联 base64） */}
        <div className="brand-mark">
          <img src={BRAND_ICON} alt="" className="brand-mark-img" />
        </div>
        <div className="brand-text">
          <b>工作台</b>
          {/* 用户批注（v0.91.0）：存储方式在前、版本号在后，和「工作台 / 本地存储 / v…」的读法一致 */}
          <span>本地存储</span>
          <span className="brand-ver">{version ? 'v' + version : 'v—'}</span>
        </div>
      </div>

      {/*
        分组标签（分段控件）：点一下就换一组，一次只显示一组的入口。
        原来 4 个分组标题竖排，15 个入口要滚两屏；收起成 4 个标签后总高度稳定。
      */}
      <div className="nav-tabs" role="tablist" aria-label="导航分组">
        {groups.map((g) => {
          const on = g.label === activeGroup.label;
          return (
            <button
              key={g.label}
              type="button"
              role="tab"
              aria-selected={on}
              className={'nav-tab' + (on ? ' active' : '')}
              onClick={() => setPicked(g.label)}
            >
              {g.label}
            </button>
          );
        })}
      </div>

      <nav className="nav" aria-label="主导航">
        <div className="nav-group">
          {activeGroup.items.map((item: any) => (
            <div
              key={item.key}
              className={'nav-item' + (isActive(item) ? ' active' : '')}
              role="link"
              tabIndex={0}
              aria-current={isActive(item) ? 'page' : undefined}
              onClick={() => go(item)}
              onKeyDown={(e) => onItemKeyDown(e, item)}
            >
              <span className="nav-icon">
                <Icon name={item.icon} />
              </span>
              <span className="nav-name">{item.name}</span>
              {badgeOf(item) ? <span className="nav-count">{badgeOf(item)}</span> : null}
            </div>
          ))}
        </div>
      </nav>

      {/* 环境块：全站唯一一处「当前环境」（页头那组已经删掉，见 App.tsx） */}
      <EnvSwitcher />

      <div className="sidebar-foot">
        {/* 选中态用主题色变量：原来写死 #efecff / #5443d6，换主题后这一颗按钮不变色 */}
        <button
          className="foot-btn"
          onClick={() => onNavigate({ type: 'settings' })}
          style={
            route.type === 'settings'
              ? { background: 'var(--primary-soft)', color: 'var(--primary-text)' }
              : undefined
          }
        >
          <SettingOutlined /> 设置
        </button>
        <button className="foot-btn" onClick={onLock}>
          <LockOutlined /> 锁定
        </button>
      </div>
    </aside>
  );
}
