/**
 * 集合页「⋯」菜单的说明文案（v0.81.3；v0.81.x 再收一轮）。
 *
 * 规则：菜单项只讲「做什么」，**一句话、不超过 12 个字**（见 MENU_DESC_MAX）。
 * 这比「≤ 2 行 / 40 字」还紧一档：菜单只有一行的宽度，40 字在那里会折成两行再被截断。
 * 实现细节（别名跨环境复用 / 档名带集合名和日期 / 只认 json …）以前全塞在菜单里，
 * 结果一个下拉宽到能当侧边栏；那些话现在放在**点击之后**的弹窗第一屏
 * （用户已经在动手了，这时候讲才用得上）。
 *
 * 唯一必须留在菜单里的是「会不会动数据」：用户点之前就想知道这一步会不会改库、
 * 会不会覆盖已有记录（导入 = 同 id 合并、导出 = 只读不改记录）。
 * 「不影响其它页面」这类从行为能推出来的话不写 —— 多一个字都是噪音。
 *
 * 抽成纯模块是为了能被测试直接断言长度上限，而不是靠人眼看。
 */

/** 菜单项说明的一句话（上限见 MENU_DESC_MAX） */
export const HEADER_ACTION_DESC: Record<string, string> = {
  importData: '导入备份：同 id 合并',
  importTemplate: '下载一条示例记录',
  exportData: '导出 JSON，不改记录',
  importReport: '从报告目录生成压测记录',
  importCurl: '粘贴 cURL 预填表单',
  syncOpenApi: '同步 Apifox 接口镜像',
  impact: '看上次同步改了什么',
  refresh: '重新读取列表'
};

/** 「管理模块 / 管理项目」两项的说明，同样受 12 字上限约束 */
export const OPTION_MANAGE_DESC: Record<string, string> = {
  module: '维护模块候选',
  project: '维护项目候选'
};

/** 菜单说明的字数上限（去掉空白后按字符数算） */
export const MENU_DESC_MAX = 12;

export function menuDescLen(text: string): number {
  const s = String(text == null ? '' : text).replace(/\s+/g, '');
  // 按码点数：中文一个算一个，别用 .length 把 emoji/生僻字算成两个
  return Array.from(s).length;
}

export function menuDescOf(action: string): string {
  return HEADER_ACTION_DESC[action] || '重新读取列表';
}

export function manageDescOf(kind: string): string {
  return OPTION_MANAGE_DESC[kind] || '';
}

/** 超长就是 bug：测试和界面上都用同一口径 */
export function menuDescTooLong(text: string): boolean {
  return menuDescLen(text) > MENU_DESC_MAX;
}
