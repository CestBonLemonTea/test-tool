/**
 * 「AI 能力开关」实时生效的最小事件通道。
 *
 * 为什么要它：各 AI 面板只在挂载 / 换对象时读一次 `ai:config`。
 * 用户在设置页关掉某条能力后，已经打开的面板不会自己知道 ——
 * 后端虽然已经会回 `capability-off`，但界面上那块得立刻收起来，别让人对着死按钮再点一次。
 *
 * 做法：设置卡片保存成功后（或任何地方改了 AI 配置），广播一次
 * `ai-config:changed`；面板监听它、重读一次开关，关了就收起。
 * 不引第三方库，也不依赖 window.api 是否存在（测试环境里没 window 也能跑）。
 */

export const AI_CONFIG_CHANGED_EVENT = 'ai-config:changed';

/** 配置版本号：每次广播自增，监听方拿它当依赖，保证「关了再开」也能重算 */
let version = 0;
export function aiConfigVersion(): number {
  return version;
}

/** 通知所有还活着的 AI 面板：AI 配置变了，请重新判一次开关 */
export function broadcastAiConfigChanged(): void {
  version += 1;
  try {
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
      window.dispatchEvent(new Event(AI_CONFIG_CHANGED_EVENT));
    }
  } catch {
    /* 广播失败不影响保存本身 */
  }
}

/** 订阅配置变化（返回取消订阅函数）。在 effect 里调，卸载时自动解绑 */
export function subscribeAiConfigChanged(cb: () => void): () => void {
  try {
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener(AI_CONFIG_CHANGED_EVENT, cb);
      return () => {
        try {
          window.removeEventListener(AI_CONFIG_CHANGED_EVENT, cb);
        } catch {
          /* 忽略 */
        }
      };
    }
  } catch {
    /* 没有 window：不订阅 */
  }
  return () => {};
}
