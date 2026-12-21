/**
 * 「AI 接入」设置卡片的界面纯逻辑（不碰 React、不发请求）。
 *
 * 布局改成两段（v1.12.0，参照设置页「目录配置」的 1 级 / 2 级竖线缩进）：
 *   1 级（始终可见）：标题 / 启用开关 + 状态 Tag / 当前配置摘要 / 「展开配置」入口 / 纯本地与 MCP 说明；
 *   2 级（连接项 + 能力开关）：总开关未启用时默认收起；用户可点「展开配置」把 2 级展开来看、来预先填。
 * 这一层的规则可以单独算对错，esbuild 转一下就能在 Node 里断言。
 */

export type AiSummaryInput = {
  /** 协议显示名（providers[].label），如「OpenAI 兼容」「Ollama（本机）」 */
  providerLabel?: string;
  baseUrl?: string;
  model?: string;
  hasKey?: boolean;
  /** 这个协议要不要求密钥（Ollama 本机不需要） */
  needsKey?: boolean;
};

/**
 * 2 级（连接配置 + 能力开关）现在展示不展示。
 *   · 总开关打开 → 展开（配置项需要被看见）；
 *   · 总开关关着但用户点了「展开配置」→ 展开（可编辑、只存不生效，顶部有提示）；
 *   · 关着且没点展开 → 收起。
 */
export function isLevel2Visible(enabled: boolean, expandedByUser: boolean): boolean {
  return enabled === true || expandedByUser === true;
}

/**
 * 1 级里那一行「当前配置摘要」——二级收起时也能一眼看出填了什么。
 */
export function buildAiSummary(input?: AiSummaryInput | null): string {
  const src = input && typeof input === 'object' ? input : {};
  const label = String(src.providerLabel || '').trim() || '未选协议';
  const baseUrl = String(src.baseUrl || '').trim();
  const model = String(src.model || '').trim();
  const hasKey = src.hasKey === true;
  const needsKey = src.needsKey !== false;
  if (!baseUrl && !model && !hasKey) {
    return needsKey
      ? '当前配置：' + label + ' · 还没填（展开后填服务地址、模型名和 API Key）'
      : '当前配置：' + label + ' · 还没填（展开后填服务地址、模型名；这个协议不需要密钥）';
  }
  const parts: string[] = [label];
  parts.push(model ? '模型 ' + model : '未填模型名');
  parts.push(baseUrl ? '地址 ' + baseUrl : '未填服务地址');
  parts.push(needsKey ? (hasKey ? '密钥已保存' : '未填密钥') : '不需要密钥');
  return '当前配置：' + parts.join(' · ');
}

/**
 * 2 级展开但总开关未启用时，顶部那句提示；启用时没有提示。
 */
export function level2NoticeOf(enabled: boolean): string {
  if (enabled === true) return '';
  return '总开关还没打开：这里改了只保存、不生效，也不会发任何网络请求；要用请先打开上面的「启用」开关。';
}

/** 1 级状态 Tag 的短文案（长说明由后端 state.text 那一行负责） */
export function toneLabelOf(tone: string, enabled: boolean): string {
  if (tone === 'ok') return '已启用';
  if (tone === 'warn') return enabled ? '待补齐' : '未启用';
  return '未启用';
}
