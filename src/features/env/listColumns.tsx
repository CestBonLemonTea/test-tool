import React, { useEffect, useMemo, useState } from 'react';
import { Tag, Tooltip } from 'antd';
import api from '../../platform/api';
import { OverflowTip } from '../../components/OverflowTip';
import { siteBaseUrlSourceOf, siteIsEnv } from '../../../shared/envResolve';
import { useEnv } from './store';
import { apiUrlView, apiSiteIdOf, siteBaseUrl } from './resolve';
import { countEnvVars, parseEnvVars } from './siteFields';

/**
 * 「网站管理」「接口记录」两个列表上新增的环境列（v0.81.0，v0.81.3 扩）。
 *
 * 为什么做成 hook 而不是直接写进 CollectionPage 的 listMeta：
 *   listMeta 是「conf.listFields → 字段定义」的一一映射，列宽/渲染都靠
 *   renderListField 的 type 分支；而这里几列的值是**算出来的**（引用接口数要跨集合，
 *   用例引用数要查关联表，完整地址要跟当前环境联动），塞不进字段定义。
 *   所以这里出一份独立的列描述，CollectionPage 只负责把权重加进 totalWeight、
 *   把列拼进 columns —— 改一行就够。
 *
 * 数据必须真算：引用接口数按 apis 记录里的 siteId 现数，用例数按 case_api_links 现数，
 * 不缓存、不写死。
 *
 * v0.81.3 的两条新规矩：
 *   · 站点行多一列（现在的「可切换」）—— 它就是「这条算不算环境」的唯一入口，
 *     列标题**不能**叫「环境」：站点自己的 `env` 字段（测试/预发/生产）已经占了那个表头。
 *   · 接口行多「环境」「用例」两列，「完整地址」降权（它和环境列信息重叠）。
 *
 * v0.82.0 去撞：
 *   · 「环境开关」→「可切换」。原名里带着「环境」两个字，紧挨着「环境」列
 *     （测试/预发/生产）造成的歧义靠 tooltip 是救不回来的：用户扫表头时读到的
 *     是两个都含「环境」的标题，谁也说不清哪个才是「这条站点属于哪个环境」。
 *   · 站点那两列的表头都挂 Tooltip，把「哪一列管什么」写在悬停里。
 */

export type EnvCol = {
  key: string;
  /**
   * 表头。既可以是纯文字，也可以是 ReactNode —— 需要给表头挂 Tooltip 时传
   * <Tooltip><span>文案</span></Tooltip>（antd 的列 title 接受 ReactNode）。
   */
  title: React.ReactNode;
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
  /**
   * 排在「尾部」的列（v0.82.1）。
   *
   * 默认（不填）：跟其余环境列一起，紧跟在名称列之后、字段列之前 —— 这几列
   * （根地址 / 变量 / 引用）是「这条记录是什么」的一部分，挨着名称读才顺。
   *
   * tail: true：**不跟**上面这组排，由 CollectionPage 把它插到「更新时间」之后、
   * 操作列之前。「可切换」这种列说的是「这条记录能怎么操作」，不是身份信息，
   * 挤在名称旁边只会把要读的列挤窄；放尾部等于「结论在前、开关在后」。
   *
   * 注意：只是**排列位置**的标记，权重照旧进 totalWeight / allocateWidths
   * 的完整 envCols —— 少算一份就是「百分比总和 < 100%、浏览器摊空隙」那个老 bug。
   */
  tail?: boolean;
  render: (row: any) => React.ReactNode;
};

export type EnvColOpts = {
  /** 站点行「环境」标签切换：由页面负责落盘 + 刷新（列这里只管显示和点击） */
  onToggleEnv?: (site: any, next: boolean) => void;
  /** 正在切换的那条站点 id（那一行的标签降低透明度/不响应重复点击） */
  busyEnvId?: string;
};

function monoTip(text: string, className: string, maxWidth = 520) {
  return <OverflowTip text={text} className={className} maxWidth={maxWidth} />;
}

/**
 * 「环境」列的 Tooltip 锚点样式（v0.82.1）：撑满整格，而不是缩在文字上。
 *
 * 病根：Tooltip 原来直接包在文字 span 上，锚点只有「跟随」两个字那么宽 ——
 * 一是悬停到格子空白处不出提示（用户以为这列没说明）；二是 antd 默认把提示弹在
 * 锚点**正上方**，窄锚点算出来的横坐标贴着文字，提示框就往左偏、直接糊住表头，
 * 看着像「提示漂了」。
 *
 * 现在：锚点 display:block 撑满单元格宽度（minWidth:0 是必须的 —— 表格把列压窄时
 * 块级元素默认不肯收缩，没有它长文本会顶破单元格、省略号永远不出现）；
 * 方向统一交给 placement="bottomLeft"，往行下方弹，不压表头。
 *
 * 做成模块级常量而不是每行现造对象：这列一次渲染几十行，样式对象没必要逐行 new。
 */
const CELL_ANCHOR_STYLE: React.CSSProperties = { display: 'block', minWidth: 0 };

/*
 * v1.13.1：「鼠标没动就别再弹」闸。
 *
 * 只把自己的气泡受控关掉还不够 —— 排查时看到第二种现象：点了「环境」取消后这一行置顶，
 * 原来在它上面的那一行滑到了鼠标底下；Chrome 在布局变化后会按新的命中结果补发
 * mouseenter/mouseover，那一行自己的气泡就「自动」弹了出来，用户没动鼠标，看起来仍是
 * 旧气泡没消失。点亮「环境」时按钮/标签节点在鼠标底下被换掉也是同一个道理。
 * 所以切换那一刻把闸落下：期间所有站点开关的「想打开」一律不理，直到收到真实的
 * pointermove / mousemove（人真的动了鼠标）才放行。键盘操作不落闸。
 */
let siteEnvTipMuted = false;
let siteEnvTipMuteArmed = false;
function muteSiteEnvTipUntilPointerMoves() {
  siteEnvTipMuted = true;
  if (siteEnvTipMuteArmed || typeof document === 'undefined') return;
  siteEnvTipMuteArmed = true;
  const release = () => {
    siteEnvTipMuted = false;
    siteEnvTipMuteArmed = false;
    document.removeEventListener('pointermove', release, true);
    document.removeEventListener('mousemove', release, true);
  };
  document.addEventListener('pointermove', release, true);
  document.addEventListener('mousemove', release, true);
}

/** 站点显示名（标题优先，其次 data.name） */
export function siteNameOf(site: any): string {
  if (!site) return '';
  return String(site.title || (site.data && site.data.name) || '未命名');
}

/**
 * 站点行的「环境开关」格。
 *
 * 两种状态都是「环境」标签：已点亮 = 绿色（点一下取消）；没点亮 = 灰色（点一下设为环境，v1.13.2 起）。
 * 不用⭐：星标在这个界面里已经是「收藏」的意思，一个符号两种含义等于没有含义。
 *
 * 点击必须 stopPropagation —— 行本身可点（进详情），不拦就会「点了按钮顺手打开抽屉」。
 */
function SiteEnvToggle({ site, busy, onToggle }: { site: any; busy?: boolean; onToggle?: (s: any, next: boolean) => void }) {
  const on = siteIsEnv(site);
  /*
   * v1.13.1：气泡改为受控开合，点完就收，而且直到鼠标真的动了才允许再弹。
 * 点灰色/绿色「环境」后这一行会被重新排序（刚改过的置顶），弹出气泡的标签从鼠标底下
   * 移走了 —— 浏览器不会再发 mouseleave，不受控的 Tooltip 就一直挂在原地；而且点亮前后
   * 两种状态的 Tag 不同节点（绿/灰），触发节点本身被换掉了。更隐蔽的是：别的行会滑到鼠标底下，
   * Chrome 补发 mouseenter 让它自己的气泡弹出来（见上面 muteSiteEnvTipUntilPointerMoves）。
   * 所以：点击 → 自己的 open 立刻置 false → 落闸 → 真实的鼠标移动才放行。
   */
  const [tipOpen, setTipOpen] = useState(false);
  const onTipOpenChange = (next: boolean) => {
    if (next && siteEnvTipMuted) return; // 落闸期间：布局变化补发的 hover 不算数
    setTipOpen(next);
  };
  const fire = (e: React.MouseEvent) => {
    e.stopPropagation();
    setTipOpen(false);
    if (busy || !onToggle) return;
    muteSiteEnvTipUntilPointerMoves();
    onToggle(site, !on);
  };
  /* 键盘用户也要能切：Enter/Space 冒泡到行上会开详情，所以同样要拦 */
  const onKey = (e: React.KeyboardEvent) => {
    e.stopPropagation();
    if (busy || !onToggle) return;
    if (e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar') {
      e.preventDefault();
      setTipOpen(false);
      onToggle(site, !on);
    }
  };
  if (on) {
    return (
      <Tooltip open={tipOpen} onOpenChange={onTipOpenChange} title="这条站点就是可选的环境；点一下取消（取消后环境下拉里不再出现它）">
        <Tag
          color="green"
          className="site-env-tag"
          role="button"
          tabIndex={0}
          aria-pressed={true}
          onClick={fire}
          onKeyDown={onKey}
        >
          环境
        </Tag>
      </Tooltip>
    );
  }
  /* v1.13.2：未点亮也用「环境」标签，只是灰色 —— 和已点亮的绿色同一形状、同一文案，一眼对齐；仍然可点/可键盘切换 */
  return (
    <Tooltip open={tipOpen} onOpenChange={onTipOpenChange} title="把这条站点设为环境（出现在右上角「当前环境」下拉里）">
      <Tag
        color="default"
        className={'site-env-tag site-env-tag-off' + (busy ? ' site-env-tag-busy' : '')}
        role="button"
        tabIndex={0}
        aria-pressed={false}
        aria-busy={busy ? true : undefined}
        onClick={fire}
        onKeyDown={onKey}
      >
        环境
      </Tag>
    </Tooltip>
  );
}

export function useEnvColumns(confKey: string, rows: any[], opts?: EnvColOpts): EnvCol[] {
  const env = useEnv();
  const [apis, setApis] = useState<any[]>([]);
  const [apisLoaded, setApisLoaded] = useState(false);
  const needApis = confKey === 'sites';

  /*
   * 接口 → 用例引用数。
   * 走的是 case_api_links 关联表（api.linkCounts()，主进程现算的 { apiId: n }），
   * 不是「翻 cases 记录」—— 用例是磁盘上的 markdown，根本不在 records 里。
   * 和上面 sites 的引用数同一个写法：跨集合现数、rows 变了就重取、不缓存。
   */
  const needLinks = confKey === 'apis';
  const [linkCounts, setLinkCounts] = useState<Record<string, number>>({});
  const [linksLoaded, setLinksLoaded] = useState(false);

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

  useEffect(() => {
    if (!needLinks) {
      setLinkCounts({});
      setLinksLoaded(false);
      return;
    }
    let live = true;
    const call = (api as any).linkCounts;
    if (typeof call !== 'function') {
      setLinkCounts({});
      setLinksLoaded(true);
      return;
    }
    Promise.resolve(call())
      .then((res: any) => {
        if (!live) return;
        setLinkCounts(res && typeof res === 'object' ? res : {});
        setLinksLoaded(true);
      })
      .catch(() => {
        if (!live) return;
        setLinkCounts({});
        setLinksLoaded(true);
      });
    return () => {
      live = false;
    };
  }, [needLinks, rows.length]);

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

  /** id → 站点记录（接口行的「环境」列要显示绑定的那套站点） */
  const sitesById = useMemo(() => {
    const m = new Map<string, any>();
    for (const s of env.sites || []) {
      if (s && s.id != null) m.set(String(s.id), s);
    }
    return m;
  }, [env.sites]);

  const toggleEnv = opts && opts.onToggleEnv;
  const busyEnvId = (opts && opts.busyEnvId) || '';

  return useMemo<EnvCol[]>(() => {
    if (confKey === 'sites') {
      return [
        {
          /*
           * 标题叫「可切换」而不是「环境开关」（v0.82.0）：
           * 站点自己的 env 字段（测试/预发/生产）表头是「环境」，两列挨着，
           * 标题里只要还有「环境」两个字，用户就得靠猜才知道点哪个。
           * 这一列回答的是「能不能在右上角环境下拉里出现」，所以叫「可切换」。
           */
          key: 'envAsEnv',
          title: (
            <Tooltip title="会不会出现在右上角「当前环境」下拉里；灰色「环境」点一下加入，绿色「环境」点一下取消">
              <span>可切换</span>
            </Tooltip>
          ),
          // 0.9：里面最多是一个两字标签或四个字的文字按钮，不需要宽
          weight: 0.9,
          min: 76,
          /*
           * 位置后移（用户 2026-12-10 的要求）：列序从
           *   名称 / 环境 / 账号列表 / 可切换 / 根地址 / 变量 / 引用 / 更新时间 / 操作
           * 改成
           *   名称 / 环境 / 账号列表 / 根地址 / 变量 / 引用 / 更新时间 / 可切换 / 操作
           *
           * 理由：「可切换」是个开关，不是这行记录的身份信息。它夹在「账号列表」和
           * 「根地址」中间时，把要读的两列从 190px 档挤到 120px 档；挪到「更新时间」
           * 之后、操作之前，读表的顺序变成「它是什么 → 什么时候改的 → 能对它做什么」，
           * 开关正好落在操作列旁边。
           *
           * 实现走 tail 标记而不是在 CollectionPage 里按 key 特判：列自己声明自己
           * 排哪儿，页面只按标记分组，下次别的列要后移改一行就行。
           */
          tail: true,
          render: (row: any) => (
            <SiteEnvToggle site={row} busy={String(row && row.id) === busyEnvId} onToggle={toggleEnv} />
          )
        },
        {
          key: 'envBaseUrl',
          title: (
            <Tooltip title="站点根地址（拼接口地址用的那一段）；留空 = 按地址域名自动补">
              <span>根地址</span>
            </Tooltip>
          ),
          // 2.0（v0.81.1）：这列是本页最主要的识别信息，1.7 时只剩 94px，
          // 「https://t-cloud.chehaiyang…」连域名都看不全
          weight: 2.0,
          // 120 而不是 140：默认窗口下表格只有 760 左右，根地址多要的 20px 是直接从
          // 「名称」身上抢的（名称是这一行的身份列）。露到域名够认机器就行，全地址悬停看。
          min: 120,
          render: (row: any) => {
            /*
             * v0.82.0：「自动 vs 手填」要分得出来。
             *
             * 留空的根地址会自动从「地址」的域名派生（shared/envResolve.js 的
             * siteBaseUrlOf），所以列表上显示的往往是**算出来的值**。以前两种值一个样，
             * 用户改完地址发现根地址跟着变了 / 没变，都不知道是哪个字段在起作用。
             *
             * 判定只认 shared 里的 siteBaseUrlSourceOf（它内部就是 siteBaseUrlOf +
             * originOf），前端不再自己拼 origin —— 两套拼法迟早分叉。
             */
            const base = siteBaseUrl(row);
            const source = siteBaseUrlSourceOf(row);
            if (!base) {
              return (
                <Tooltip title="留空 = 按地址域名自动补；这条站点的「地址」里还没有域名，所以现在没有根地址">
                  <span className="muted">未填</span>
                </Tooltip>
              );
            }
            if (source === 'auto') {
              return (
                <Tooltip
                  title={
                    <span>
                      自动派生：{base}
                      <br />
                      留空 = 按地址域名自动补；编辑里填了根地址就以手填的为准
                    </span>
                  }
                >
                  <span className="ellipsis mono muted site-baseurl-auto">
                    {base} <span className="muted">自动</span>
                  </span>
                </Tooltip>
              );
            }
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
          /*
           * v1.2.0：0.6 → 0.25，并把 min 从默认 120 降到 60。
           *
           * 为什么光改权重没用（踩过一次）：CollectionPage 的 allocateWidths 是
           * 「先按权重分，低于下限的抬到下限」，而 env 列的 min 缺省就是 120
           * （CollectionPage.tsx 里 `c.min || 120`）。权重压到 0.25 时分到的份额
           * 远小于 120，于是被抬回 120 —— 实测 1600px 窗口下宽度一动不动，
           * 改了个寂寞。真正卡宽度的是 min，权重只决定「有多余空间时要不要多占」。
           *
           * 60 的依据：这一列内容是**一个计数**（用户口径：不会超 999），
           * 三四个字符 + 表头两个汉字 + 单元格内边距，60px 足够；原来 120
           * 有一半是空白，把同排的「根地址」挤瘦。
           */
          weight: 0.25,
          min: 60,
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
          // v1.2.0：0.7 → 0.25、min 120 → 60，理由同「变量」——内容是计数，不是名字
          weight: 0.25,
          min: 60,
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
          /*
           * 「环境」列（v0.81.3）：这一行到底用哪套站点拼地址。
           *   · 绑了 → 站点名（绑定的站点不是环境时变灰 + 写明「非环境」：
           *     地址仍按它拼，但它已经不在环境下拉里了，得让人知道这个错位）；
           *   · 没绑 → 灰字「跟随」= 跟着右上角「当前环境」走。
           * 这里**不过滤**非环境站点：绑定是「属于哪个站点」，与它算不算环境无关。
           */
          key: 'envBound',
          title: (
            <Tooltip title="这条接口绑定了哪个站点；留空=跟随右上角当前环境">
              <span>环境</span>
            </Tooltip>
          ),
          weight: 1.1,
          min: 88,
          render: (row: any) => {
            const boundId = apiSiteIdOf(row);
            if (!boundId) {
              const cur = (env.sites || []).find((s: any) => String(s && s.id) === String(env.currentId || ''));
              return (
                <Tooltip
                  placement="bottomLeft"
                  title={
                    cur
                      ? '没绑定站点，跟着右上角「当前环境」走（现在是「' + siteNameOf(cur) + '」）'
                      : '没绑定站点，跟着右上角「当前环境」走；现在还没选环境'
                  }
                >
                  <span className="muted" style={CELL_ANCHOR_STYLE}>
                    跟随
                  </span>
                </Tooltip>
              );
            }
            const bound = sitesById.get(String(boundId));
            if (!bound) {
              return (
                <Tooltip placement="bottomLeft" title="绑定的是一个已经不存在的站点，去编辑里重新选一个环境">
                  <span className="muted" style={CELL_ANCHOR_STYLE}>
                    已失效
                  </span>
                </Tooltip>
              );
            }
            const name = siteNameOf(bound);
            if (siteIsEnv(bound)) {
              return (
                <Tooltip placement="bottomLeft" title={'按「' + name + '」拼地址'}>
                  {/* 长环境名仍走 .ellipsis：锚点满宽，但文字该省略还得省略，不然会顶破列边界 */}
                  <span className="ellipsis" style={CELL_ANCHOR_STYLE}>
                    {name}
                  </span>
                </Tooltip>
              );
            }
            return (
              <Tooltip
                placement="bottomLeft"
                title={
                  '「' +
                  name +
                  '」已经取消环境了（不在右上角下拉里），但这条接口仍绑着它 —— 地址照样按它拼'
                }
              >
                <span className="muted ellipsis" style={CELL_ANCHOR_STYLE}>
                  非环境 · {name}
                </span>
              </Tooltip>
            );
          }
        },
        {
          key: 'envFullUrl',
          /*
           * 标题只留「完整地址」（v0.81.1）：原来叫「完整地址（当前环境）」，
           * 11 个字符 + 内边距要 140px 以上，窄窗口下表头自己先被截成「完整地址（当…」。
           * 「当前环境」这层意思放到列 Tooltip 里说 —— 表头首先是让人扫一眼找到列。
           *
           * v0.81.3 降权 2.4 → 1.6：左边新加了「环境」列，它已经说明这行用的是哪套站点，
           * 这列里重复的那段域名就不该再吃掉四分之一的行宽。min 从 220 降到 140：
           * 够看清域名 + 一级路径即可，全地址悬停看。
           */
          title: '完整地址',
          weight: 1.6,
          min: 140,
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
        },
        {
          /*
           * 「用例」列（v0.81.3）：几条用例引用了这条接口。
           * 数据来自 case_api_links 关联表（api.linkCounts），跨集合现数、不缓存 ——
           * 「引用数」这类数字一旦缓存，删掉用例后列表会一直显示旧值，比不显示更糟。
           */
          key: 'envCaseRefs',
          title: '用例',
          weight: 0.6,
          // 计数列，窄窗口让位（详情抽屉里能看到具体是哪些用例）
          minTableW: 1000,
          min: 56,
          render: (row: any) => {
            const id = String((row && row.id) || '');
            if (!linksLoaded) return <span className="muted">—</span>;
            const n = Number(linkCounts[id] || 0);
            const tip = n > 0 ? '有 ' + n + ' 条用例关联了这条接口（在详情里能看具体用例）' : '还没有用例关联这条接口';
            return (
              <Tooltip title={tip}>
                <span className={n ? 'mono env-count' : 'muted env-count'}>{n}</span>
              </Tooltip>
            );
          }
        }
      ];
    }

    return [];
  }, [
    confKey,
    env.sites,
    env.currentId,
    refCounts,
    apisLoaded,
    linkCounts,
    linksLoaded,
    sitesById,
    toggleEnv,
    busyEnvId
  ]);
}
