/**
 * 接口积木的「拖动排序」纯函数（v0.80.1）。
 *
 * 单独拎出来是因为下标修正这块最容易写错、又最难在界面上复测：
 * 拖动只在浏览器里手试的话，「往下拖差一位」这种 bug 要试很久才看得出来。
 * 放成纯函数就能在 scripts/test-api-bricks.cjs 里用真数据把每个方向钉住。
 */

export type BrickPhase = 'before' | 'main' | 'after';

/** 把下标夹到 [0, max]：拖到列表外面时落在头部 / 尾部，而不是丢弃这次移动 */
function clampIndex(index: number, max: number): number {
  if (!Number.isFinite(index)) return max;
  return Math.min(Math.max(Math.trunc(index), 0), max);
}

/** 在 index 处插入一条，返回新数组（不改入参） */
export function insertAt<T>(list: T[], item: T, index: number): T[] {
  const at = clampIndex(index, list.length);
  const next = list.slice();
  next.splice(at, 0, item);
  return next;
}

/**
 * 把 key 对应的一条从 src 挪到 dst 的 insertIndex 处。
 *
 * 同段移动（src 与 dst 是同一段，调用方传同一个数组）时有个坑：
 * insertIndex 是**还没删除时**的下标。先删掉自己会让它后面的元素整体前移一位，
 * 所以「原位置 < 插入位置」时插入下标要 -1 —— 不修正的话，往下拖永远差一位。
 *
 * 例：[a,b,c] 把 a 拖到 c 下面，insertIndex=3；删掉 a 后是 [b,c]，
 *     原下标 0 < 3 → 插入下标 3-1=2 → [b,c,a]。不减就是 [b,c] 里插在 3（越界）→ 夹到 2，
 *     这个例子里碰巧一样，但 [a,b,c] 把 a 拖到 b 下面（insertIndex=2）不减就成了 [b,c,a]，
 *     实际期望是 [b,a,c] —— 差一位就是这么来的。
 *
 * @param src         拖动来源那一段
 * @param dst         落点那一段（同段时就是 src 本身）
 * @param insertIndex 落点下标，允许 0..dst.length，越界夹到边界
 * @param key         被拖动的步骤 key（三段里唯一）
 * @returns 同段时 src === dst 且是同一个新数组；跨段时各自是新数组
 */
export function moveAcross<T extends { key: string }>(
  src: T[],
  dst: T[],
  insertIndex: number,
  key: string
): { src: T[]; dst: T[] } {
  const from = src.findIndex((it) => it.key === key);
  if (from < 0) return { src, dst };

  // 同段判定不靠引用：调用方可能传进来两个内容相同的副本，
  // 但 key 在三段里唯一，dst 里已经有它就说明是同一段。
  const sameList = src === dst || dst.some((it) => it.key === key);
  const item = src[from];

  if (sameList) {
    const rest = src.filter((it) => it.key !== key);
    const at = clampIndex(insertIndex, src.length) - (from < insertIndex ? 1 : 0);
    const next = insertAt(rest, item, at);
    return { src: next, dst: next };
  }

  const restOfSrc = src.filter((it) => it.key !== key);
  const nextDst = insertAt(dst, item, insertIndex);
  return { src: restOfSrc, dst: nextDst };
}
