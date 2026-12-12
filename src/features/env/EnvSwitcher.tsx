import React, { useState } from 'react';
import { Select, Tooltip } from 'antd';
import { toast } from '../../msg';
import api from '../../platform/api';
import { siteIsEnv } from '../../../shared/envResolve';
import { useEnv, currentSiteOf, setCurrentEnv, isProdSite, toSiteEnv } from './store';

/**
 * 左侧栏「当前环境」块（v0.91.0 从页头搬进来）。
 *
 * 位置：侧栏底部、设置/锁定之上（Sidebar.tsx 里挂在 .sidebar-foot 前面）。
 *
 * 为什么要搬：页头原来那条 `.env-bar` 通栏是**唯一一处环境真源**，但它在文档流里
 * 坐吃掉约 40px、还跟着页面滚动，而且「切环境」是全局动作、跟当前是哪一页无关 ——
 * 挂在页面上方会让人误以为是「这一页的环境」。搬进常驻侧栏之后：
 *   · 任何页面下都在同一个位置，切页不跳；
 *   · 页头那组控件整组删掉，全站只剩这一处（不再两处真源）；
 *   · 环境名、根地址、环境标签、测试按钮挤在一列里，宽度够、不用左右横排抢位置。
 *
 * 一条真相：settings.currentSiteId。切换就写它（走现有 api.saveSettings 通道），
 * 「接口记录」的完整地址列订阅同一个 store，切完立刻跟着变。
 *
 * 生产环境的处理：整块加 `env-bar--prod`（黄底 + 写明「生产」），因为这时接口地址
 * 打到线上，复制出去就是**真实请求** —— 只靠下拉里一个红色小标签不够醒目。
 * 样式侧沿用已有的 `.env-bar*` 系列（不新造一套颜色），`--prod` 那几条选择器
 * 也照着原样保留，换主题时和全站一起变色。
 */

const ENV_LABEL: Record<string, string> = {
  test: '测试',
  staging: '预发',
  prod: '生产',
  other: '其他'
};

/**
 * 键盘通道：Enter / Space 等同点击（和 Sidebar 的 nav-item 同一个最小配方）。
 *
 * 说明：这个 6 行函数在仓库里已经是「每文件各一份」的既有做法（CasePage / JmxPage /
 * KnowledgePage / NotesPage / CollectionPage / ScriptTemplatesDrawer / ChangeImpactModal
 * 共 7 处），**没有任何一个共享导出**，所以没有可 import 的单一来源；
 * 这里沿用同一份实现，避免为了省 6 行去新建 util 文件（本任务只允许改本文件）。
 */
function activateOnEnterSpace(e: React.KeyboardEvent, run: () => void) {
  if (e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar') {
    e.preventDefault();
    run();
  }
}

/**
 * 显示用：去掉协议前缀和结尾斜杠，只留 host（+ 端口 + 路径）。
 * 复制出去的仍是完整地址 —— 这里只负责「显示得下」。
 */
function hostOf(url: string): string {
  return String(url || '')
    .replace(/^https?:\/\//i, '')
    .replace(/\/+$/, '');
}

export default function EnvSwitcher() {
  const env = useEnv();
  const cur = currentSiteOf(env);
  /**
   * v0.81.3：下拉里**只列被设成环境的站点**（`siteIsEnv`）。
   *
   * 为什么不退回「全列」：环境开关的意义就是「哪些站点算环境」。
   * 如果取消勾选之后下拉里照旧全列，那个开关等于没有 —— 用户会以为点了没生效。
   * 兼容口径在 shared/envResolve.js：只有 `asEnv === false` 才算「非环境」，
   * 老记录（没这个字段）继续算环境，升级后下拉不会一夜清空。
   */
  const envSites = env.sites.filter((s: any) => siteIsEnv(s));
  /*
   * 当前环境指向的站点被取消环境了：胶囊不能再装作一切正常。
   * 这时不显示它的根地址/生产黄底，而是明说「已经取消了」—— 否则用户看到的
   * 是一个下拉里找不到、但侧栏还挂着的环境名，越想越糊涂。
   */
  const curIsEnv = !!cur && siteIsEnv(cur);
  const curOrphan = !!cur && !curIsEnv;
  const curEnv = curIsEnv ? toSiteEnv(cur) : null;
  const prod = curIsEnv ? isProdSite(cur) : false;
  const [saving, setSaving] = useState(false);
  /** 连通性测试进行中（防连点：同一时刻只发一次） */

  /*
   * 选项文案必须带环境标签（v0.81.1）。
   *
   * 用户反馈：下拉里只有「CRM」这种名字，一旦同一个系统有测试/预发/生产三条同名记录，
   * 根本看不出选的是哪台机器 —— 而这一选就决定下面所有地址打到哪儿。
   * 所以文案统一成「名字 · 环境」，没有环境字段的退化成名字本身。
   * 标签取值跟右边那颗胶囊同一套（ENV_LABEL），不另起一套映射。
   */
  const options = envSites.map((s: any) => {
    const name = String((s && s.title) || (s && s.data && s.data.name) || '未命名');
    const e = toSiteEnv(s);
    const tag = e && e.env && e.env.length ? ENV_LABEL[e.env[0]] || e.env[0] : '';
    return {
      value: String(s && s.id),
      label: tag ? name + ' · ' + tag : name
    };
  });

  /**
   * 空态的三种说法分开讲，别一句「暂无数据」糊过去：
   *   · 一个站点都没有 → 去建一条；
   *   · 有站点但一条都没点亮 → 去「网站管理」点「设为环境」；
   *   · 读失败 → 已经在 env.error 那条里说了。
   */
  const emptyText = envSites.length
    ? ''
    : env.sites.length
      ? '还没有站点被设为环境 —— 去「网站管理」把要用的那条点成环境'
      : '还没有站点被设为环境 —— 先去「网站管理」建一条';

  const onPick = async (v: any) => {
    const next = v == null ? '' : String(v);
    setSaving(true);
    try {
      await setCurrentEnv(next);
      if (!next) {
        toast('当前环境已清空', 'info');
      } else {
        const hit = envSites.find((s: any) => String(s && s.id) === next);
        const name = String((hit && hit.title) || '');
        toast('当前环境：' + (name || next) + (isProdSite(hit) ? '（生产，请求打真数据）' : ''));
      }
    } catch (e: any) {
      toast('切换环境失败：' + String((e && e.message) || e || '未知原因'), 'error');
    } finally {
      setSaving(false);
    }
  };

  const baseUrl = curEnv ? curEnv.baseUrl : '';
  const envTag = curEnv && curEnv.env.length ? ENV_LABEL[curEnv.env[0]] || curEnv.env[0] : '';

  /**
   * 测试环境单独一档配色（v0.91.2 用户批注）。
   *
   * 以前只有「生产」有颜色（黄），测试和预发都是中性灰 —— 日常干活 90% 时间在测试环境，
   * 那颗胶囊反而是最不起眼的。现在：测试 = 浅蓝胶囊 + 更浅一档蓝的卡片底；
   * 生产保持原来的黄（警示色不动，它是安全提示，不是装饰）。
   */
  const isTestEnv = !!(curEnv && curEnv.env && curEnv.env[0] === 'test');

  /**
   * v0.82.1：点这条根地址就复制。
   *
   * 为什么要做：用户原话是「只复制环境，方便新增/编辑接口」—— 每次去接口记录里新增
   * 一条，都要先把环境根地址复制出来拼完整 URL；以前得用鼠标在 168px 的小胶囊里
   * 拖选（地址一长就拖不干净、还容易只选中一半），点一下能省掉这一整套手工动作。
   *
   * 为什么用 api.copy 而不是 navigator.clipboard：应用跑在 file:// 下，
   * 那不是安全上下文，navigator.clipboard 在 v0.76.1 里静默失败过一次（点完没反应、
   * 控制台也不报错）。api.copy 走主进程的 Electron clipboard，file:// 下照常可用。
   */
  const copyBaseUrl = async () => {
    if (!baseUrl) return; // 空态下面根本没有这个 span，这里再兜一层
    try {
      // secret=false：根地址不是密码字段，不进加密那条轨
      await api.copy(baseUrl, false);
      toast('已复制根地址');
    } catch {
      // 复制失败大多是剪贴板被别的程序独占，与其说原因不如告诉用户还能怎么办
      toast('复制失败，请手动选中', 'error');
    }
  };

  
  return (
    <div className={'side-env' + (prod ? ' env-bar--prod' : isTestEnv ? ' is-test' : '')}>
      <div className="side-env-head">
        <span className="side-env-title">当前环境</span>
        {env.error ? (
          <Tooltip title={'环境列表没读出来：' + env.error + '（不影响用页面，重开一次试试）'}>
            <span className="env-bar-error">读取失败</span>
          </Tooltip>
        ) : null}
        {/*
          环境标签放在标题行右端（用户批注 v0.91.0）。
          它标的是「这块现在指向哪个环境」，和「当前环境」是同一句话的两半，
          放同一行才读得通；原来它跟在地址后面，地址一长就被挤到第二行最右，
          孤零零一颗，看不出是在修饰什么。
        */}
        {envTag ? (
          <span className={'env-bar-tag side-env-tag' + (prod ? ' is-prod' : isTestEnv ? ' is-test' : '')}>{envTag}</span>
        ) : null}
      </div>

      <Select
        className="env-bar-select side-env-select"
        size="small"
        // 当前环境指向非环境站点时，下拉里没有这个值，别让它显示成一串 id
        value={curIsEnv ? env.currentId || undefined : undefined}
        placeholder={envSites.length ? '未选环境' : '没有环境'}
        loading={env.loading || saving}
        disabled={saving || !envSites.length}
        allowClear={!!env.currentId}
        onChange={onPick}
        options={options}
        notFoundContent={emptyText}
        /*
         * 弹层样式跟触发器对齐（v0.81.1）：触发器是 small（24px 高），
         * 弹层原来用默认行高 32px + 固定 260px 宽，悬在一个 168px 的小框下面，
         * 看着像「另一个控件弹出来的」——用户反馈过「下拉框样式不统一」。
         * 宽度改成跟触发器一致（popupMatchSelectWidth 默认 true），行高/字号在
         * styles.css 的 .env-bar-popup 里压到 26px / 12px。
         */
        popupClassName="env-bar-popup"
        aria-label="当前环境"
      />

      <div className="side-env-row">
        {baseUrl ? (
          /*
           * 可点：悬停看全文（Tooltip 保留，title 就是完整地址），点击/Enter/Space 复制。
           * 两件事不冲突 —— Tooltip 只是加了 mouseenter/focus 监听，没有吃掉 click。
           *
           * 只用类名 `env-bar-base--copy` 表达「这个能点」，交互反馈全交给 styles.css：
           * 需要 `cursor: pointer`，以及 hover 下的下划线或底色（不要行内 style —— 行内
           * 优先级永远赢过 `.env-bar-base:hover`，样式侧就没法统一调了）。
           */
          <Tooltip title={baseUrl}>
            <span
              className="env-bar-base mono env-bar-base--copy"
              role="button"
              tabIndex={0}
              aria-label={'复制当前环境根地址 ' + baseUrl}
              onClick={copyBaseUrl}
              onKeyDown={(e) => activateOnEnterSpace(e, copyBaseUrl)}
            >
              {/*
                只显示主机（去掉 http(s)://）——用户批注 v0.91.0。
                侧栏只有 200 上下，`https://` 这 8 个字符吃掉小半行，而它对这个工具
                没有任何信息量（我们只支持 http/https，且没有 https 的也会写全 host）。
                复制出去的仍然是**完整地址**（copyBaseUrl 用的是 baseUrl），
                悬停的 Tooltip 也还是完整地址 —— 只是显示的时候省掉前缀。
              */}
              {hostOf(baseUrl)}
            </span>
          </Tooltip>
        ) : curIsEnv && !env.loading ? (
          /*
           * v0.81.3：根地址留空会自动从「地址」的域名派生，所以这里没值只剩一种可能 ——
           * 地址里连域名都没有（纯路径 `/admin`）。文案必须跟着改：
           * 原来写「还没填根地址」，用户会去填一个已经不必填的字段。
           */
          <span className="env-bar-base env-bar-base--empty">地址里没有域名，根地址也没填</span>
        ) : curOrphan && !env.loading ? (
          <Tooltip title="这条站点在「网站管理」里被取消环境了，侧栏还记着它；重新选一个环境，或把它设回环境">
            <span className="env-bar-base env-bar-base--empty">当前环境已取消</span>
          </Tooltip>
        ) : null}

        {/*
          这一行只剩地址（可点复制）——环境标签已经搬到标题行右端，
          连通性测试和复制两颗按钮按用户要求去掉了（复制就是点这段地址文字）。
        */}
      </div>
    </div>
  );
}
