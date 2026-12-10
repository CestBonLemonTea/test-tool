/**
 * 集合页「⋯」菜单的说明文案（v0.81.3）。
 *
 * 规则：菜单项只讲「做什么」，**一句话、不超过 12 个字**。
 * 实现细节（别名跨环境复用 / 档名带集合名和日期 / 只认 json …）以前全塞在菜单里，
 * 结果一个下拉宽到能当侧边栏；那些话现在放在**点击之后**的弹窗第一屏
 * （用户已经在动手了，这时候讲才用得上）。
 *
 * 抽成纯模块是为了能被测试直接断言长度上限，而不是靠人眼看。
 */

/** 菜单项说明的一句话（上限见 MENU_DESC_MAX） */
export const HEADER_ACTION_DESC: Record<string, string> = {
  importData: '用 JSON 备份合并记录',
  importTemplate: '下载一条示例记录',
  exportData: '导出为 JSON 备份',
  importReport: '从报告目录填压测记录',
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
