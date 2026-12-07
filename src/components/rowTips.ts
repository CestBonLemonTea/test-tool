/**
 * 列表「标题」格子的悬停摘要（v0.76.4）。
 *
 * 为什么单独做一张表，而不是全用「截断才提示」（见 OverflowTip.tsx）：
 *   SQL 片段、页面元素、流程模板这几类，列表**故意不放正文**
 *   （SQL 十几行、定位器几十条、积木步骤一大串，塞进格子就没法看了），
 *   只放名称 / 库名 / 页面名。于是「这一条到底写了什么」必须点开抽屉才知道。
 *   用户要的就是把这个动作省掉：悬停在名称上就能瞄一眼正文。
 *
 * 为什么不顺手给每个集合都写一条：
 *   网站管理的账号格、接口记录的地址格已经各自有更贴题的提示，
 *   再叠一层「摘要」等于同一个格子两个气泡，反而吵。没条目的集合退回 OverflowTip。
 *
 * 为什么放在 .ts 而不是直接写在 CollectionPage 里：
 *   这一层是纯字符串拼装，没有任何 JSX / React 状态。
 *   搬出来以后 scripts/test-list-tooltip.cjs 能直接把它转成 CommonJS 跑断言，
 *   不用为了测一句话去渲染整个集合页。
 *
 * 输出里的换行靠 Tooltip 上 whiteSpace: pre-line 生效，别在文案里塞 `<br/>`。
 * 每条都要能返回空串（字段没填），调用方据此决定要不要包 Tooltip。
 *
 * 入参是记录的 **data 对象**（`r.data`），不是整行 —— 列表里字段都挂在 data 下
 * （表格列是 `dataIndex: ['data', key]`），传整行进来会全部读成 undefined。
 */
import { parseElements } from '../features/elements/logic';
import { actionById as uiActionById } from '../../shared/uiActions';
import { actionById as apiActionById } from '../../shared/apiActions';

/** SQL 摘要里最多显示几行（再多就只报总行数） */
export const SQL_TIP_LINES = 12;
/** 元素清单里最多列几条定位器 */
export const ELEM_TIP_ITEMS = 6;
/** 流程步骤最多列几步 */
export const STEP_TIP_ITEMS = 8;
/** 单条定位器在气泡里最多显示多少字符（超了截断，避免一行横穿屏幕） */
export const ELEM_SELECTOR_MAX = 70;

/**
 * 把 actionId 翻成给人看的中文动作名。
 *
 * 两套积木各有一套 id 注册表：UI 动作在 shared/uiActions.js，
 * 接口动作在 shared/apiActions.js（call / extract-json / assert-status 属于后者），
 * 所以两个都要问一遍，先 UI 后接口。
 * 都翻不出来（动作被删、id 改过）就原样返回 id —— 不假装认识，也不丢信息。
 */
export function actionLabel(id: any): string {
  const key = id == null ? '' : String(id);
  if (!key) return '（未知动作）';
  const act = uiActionById(key) || apiActionById(key);
  return act && act.name ? act.name : key;
}

export const ROW_TIPS: Record<string, (d: any) => string> = {
  // SQL 片段：库 + 正文前 12 行
  sqls: (d) => {
    const sql = String(d.sql || '').trim();
    const lines = sql ? sql.split(/\r?\n/) : [];
    const head = lines.slice(0, SQL_TIP_LINES).join('\n');
    const more = lines.length > SQL_TIP_LINES ? `\n…（共 ${lines.length} 行，点开看全部）` : '';
    return [d.db ? `库 / 环境：${d.db}` : '', sql ? `SQL：\n${head}${more}` : 'SQL：（空）', d.note ? `备注：${d.note}` : '']
      .filter(Boolean)
      .join('\n');
  },
  // 页面元素：地址 + 项目 + 定位器清单（前 6 条）
  pages: (d) => {
    const els = parseElements(d.elements);
    const names = els.slice(0, ELEM_TIP_ITEMS).map((el: any) => {
      const sel = String(el.selector || '').trim();
      const one = sel.length > ELEM_SELECTOR_MAX ? `${sel.slice(0, ELEM_SELECTOR_MAX)}…` : sel;
      return `· ${String(el.name || '').trim() || '（未命名）'}：${one || '（空）'}`;
    });
    const more = els.length > ELEM_TIP_ITEMS ? `\n… 还有 ${els.length - ELEM_TIP_ITEMS} 条` : '';
    return [
      d.url ? `页面地址：${d.url}` : '',
      d.project ? `所属项目：${d.project}` : '',
      els.length ? `元素定位器 ${els.length} 个：\n${names.join('\n')}${more}` : '元素定位器：（没填）',
      d.note ? `备注：${d.note}` : ''
    ]
      .filter(Boolean)
      .join('\n');
  },
  // 流程模板：所属页面 + 步骤数 + 前 8 步（够认出是哪个流程）
  flows: (d) => {
    let steps: any[] = [];
    try {
      const raw = String(d.steps || '').trim();
      const parsed = raw ? JSON.parse(raw) : [];
      if (Array.isArray(parsed)) steps = parsed;
    } catch {
      // steps 不是合法 JSON（手改坏了 / 老数据）：不抛错，摘要里如实说一句
      steps = [];
    }
    const names = steps.slice(0, STEP_TIP_ITEMS).map((s: any, i: number) => `${i + 1}. ${actionLabel(s && s.actionId)}`);
    const more = steps.length > STEP_TIP_ITEMS ? `\n… 还有 ${steps.length - STEP_TIP_ITEMS} 步` : '';
    return [
      d.pageName ? `所属页面：${d.pageName}` : '',
      d.testName ? `测试类：${d.testName}` : '',
      steps.length ? `步骤 ${steps.length} 步：\n${names.join('\n')}${more}` : '步骤：（没读到，可能不是标准格式）'
    ]
      .filter(Boolean)
      .join('\n');
  }
};

/** 取某个集合的悬停摘要；没有配摘要的集合返回空串（调用方退回 OverflowTip） */
export function rowTipOf(key: string, data: any): string {
  const fn = ROW_TIPS[key];
  if (!fn) return '';
  try {
    return fn(data || {}) || '';
  } catch {
    // 摘要只是辅助信息，绝不能因为它把列表渲染搞崩
    return '';
  }
}
