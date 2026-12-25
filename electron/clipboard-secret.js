'use strict';
/**
 * 敏感剪贴板：复制密码后按设置延时清空，并且只清掉「我们自己写进去、之后没人动过」的那一份。
 *
 * 不直接依赖 Electron，定时器/剪贴板都从外面注入，方便在 Node 里用普通对象验证到期行为。
 *
 * Electron 45 起 clipboard.readText() / writeText() 是异步的（返回 Promise）：
 * 读回必须 await 拿到字符串再比对，否则拿到的是一个 Promise，跟密码永远不相等，
 * 到期判断就成了「不是我们写的」→ 永远不清（v1.15.3 修复的真实线上问题）。
 * 注入的剪贴板仍允许是同步实现（返回普通值），await 对两者都兼容。
 */

/** Windows 剪贴板可能把换行归一成 CRLF；比较归属时只抹平这一种差异，不动正文其它字符。 */
function normalizeClipboardText(text) {
  return String(text === undefined || text === null ? '' : text).replace(/\r\n?/g, '\n');
}

/**
 * @param {{ clipboard:{writeText:(s:string)=>any, readText:()=>any, clear:()=>any }, getSettings:()=>any, setTimer?:Function, clearTimer?:Function }} opts
 */
function createSecretClipboard(opts) {
  const { clipboard, getSettings } = opts;
  const setTimer = opts.setTimer || setTimeout;
  const clearTimer = opts.clearTimer || clearTimeout;
  let timer = null;
  let generation = 0;

  function cancelTimer() {
    if (timer) {
      try { clearTimer(timer); } catch (e) { /* ignore */ }
      timer = null;
    }
  }

  /**
   * 先写入空文本，再调用 clear()。
   * 前者会留下一条新的空剪贴板记录，后者清掉其它格式；任何一步失败都继续尝试另一步。
   */
  async function wipe() {
    try { await clipboard.writeText(''); } catch (e) { /* ignore */ }
    try { await clipboard.clear(); } catch (e) { /* ignore */ }
  }

  /**
   * 到期任务。读回是异步的：await 期间如果用户又复制了别的内容（generation 变了），
   * 这次到期立即作废，绝不能拿旧密码的期限去清新内容。
   */
  async function expire(mine, value) {
    if (mine !== generation) return;
    timer = null;
    let stillOurs = true;
    try {
      const current = await clipboard.readText();
      stillOurs = normalizeClipboardText(current) === normalizeClipboardText(value);
    } catch (e) {
      // 读回失败时无法确认归属，按敏感内容处理：宁可清掉，也不让密码继续躺在剪贴板里
      stillOurs = true;
    }
    if (mine !== generation) return;
    if (stillOurs) await wipe();
  }

  /**
   * @returns {Promise<{ ok: true, clearAfterSeconds: number }>} 实际生效的自动清空秒数；
   *   0 表示这次不会定时清空（普通内容，或敏感内容但设置里关了自动清空）。
   *   界面只按这张回执说人话，不自行猜设置值。
   */
  async function copy(text, secret) {
    const value = String(text === undefined || text === null ? '' : text);
    // 任何一次新复制都让上一份的到期任务失效：不能把后来复制的内容当成旧密码清掉
    const mine = ++generation;
    cancelTimer();
    await clipboard.writeText(value);
    if (!secret) return { ok: true, clearAfterSeconds: 0 };

    let secs = 30;
    try {
      const settings = getSettings();
      if (settings && settings.clipboardClearSeconds !== undefined && settings.clipboardClearSeconds !== null) secs = Number(settings.clipboardClearSeconds);
    } catch (e) { /* 读不到设置也按默认 30 秒保护 */ }
    if (!(secs > 0)) return { ok: true, clearAfterSeconds: 0 };

    const delayMs = Math.round(secs * 1000);
    // 等写入完成期间如果已被更新的复制顶替：期限归新的那次管，这里不再挂任务
    if (mine === generation) {
      timer = setTimer(() => expire(mine, value), delayMs);
    }
    return { ok: true, clearAfterSeconds: delayMs / 1000 };
  }

  function cancel() {
    generation++;
    cancelTimer();
  }

  return { copy, cancel, isPending: () => !!timer };
}

module.exports = { createSecretClipboard, normalizeClipboardText };
