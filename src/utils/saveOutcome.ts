/**
 * 把 api.saveRecord 的回包翻译成界面能直接用的结论。
 *
 * 为什么需要它（v1.22.1 真机踩坑）：
 *   主进程 records:save 回的 `persisted` 定义是「这次改动已经在磁盘上，且最近一次写盘没失败」。
 *   而 store.save 之后走的是 400ms 防抖落盘：刚存完的那一刻 persistState.pending 一定是 true，
 *   所以真机上每一条刚保存成功的记录都会带 `persisted: false` —— 这是「还在等写盘」，不是失败。
 *   真正写盘失败的口径是 `persistState.ok === false`（配合 lastError 看原因，主进程会自动重试）。
 *
 * 结论：
 *   · 不能拿 persisted === false 当失败、更不能因此把已入库的记录当没存上（重试会建出重复记录）；
 *   · 记录有没有入库看回包里有没有记录本体（null / conflict 才是没入库）；
 *   · 写盘有没有出问题看 persistState.ok === false（这时记录已在库里，但要提醒用户并等自动重试）。
 */
export type SaveOutcome = {
  /** 记录是否已经写进库（回包是记录本体） */
  saved: boolean;
  /** 乐观锁冲突：没写库，回包里带的是 current */
  conflict: boolean;
  /** 记录已入库，但最近一次写盘失败（主进程会自动重试）——要提醒用户，但别再重复保存 */
  diskFailed: boolean;
  /** 给用户看的原因 / 错误文本；正常时为空串 */
  message: string;
};

/**
 * @param res api.saveRecord 的原样回包：{...记录, persisted, persistState} | {conflict:true, current} | null
 */
export function classifySaveResult(res: any): SaveOutcome {
  if (!res || typeof res !== 'object') {
    return { saved: false, conflict: false, diskFailed: false, message: '主进程没有返回记录' };
  }
  if (res.conflict) {
    return { saved: false, conflict: true, diskFailed: false, message: '记录刚被别处改过' };
  }
  const st = res.persistState;
  if (st && st.ok === false) {
    return {
      saved: true,
      conflict: false,
      diskFailed: true,
      message: String(st.lastError || '写入本地磁盘失败')
    };
  }
  return { saved: true, conflict: false, diskFailed: false, message: '' };
}
