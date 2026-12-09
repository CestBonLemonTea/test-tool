/*
 * columnWidths.js —— 列表列宽分配（v0.81.1）
 *
 * 背景：列表列宽原来是「按权重把一个百分比分完」，谁先谁后全看权重，
 * 窗口一窄就出现「变量数被压成变…」「四个图标挤成一团」这类问题 ——
 * 因为不同列的内容长度差别很大，按同一个比例缩，短内容列白占、长内容列不够。
 *
 * 现在的口径：
 *   · 列分两种 —— 定额列（时间/操作/勾选，单位像素，呼叫方自己扣掉）和权重列
 *   · 权重列先按权重分剩余空间，然后**低于下限的列抬到下限**，
 *     抬出来的亏空由其余列按权重让出来（迭代到稳定）
 *
 * 这样「根地址」「账号列表」这种要读的列有下限兜底，窄窗口不会先死；
 * 而「变量」「引用」这种一两个数字的列也不会白占三十几像素还显示不全。
 *
 * 纯函数、零依赖：同一个函数既能给组件用，也能被 scripts/test-column-widths.cjs 直接测。
 */

/**
 * @param {number} availPx 可分配给「权重列」的总像素（已经扣掉定额列）
 * @param {Array<{key:string, weight:number, min?:number}>} specs
 * @param {number} [floorPx] 没写 min 的列用的默认下限
 * @returns {Record<string, number>} key → 像素宽度（整数）
 */
function allocateWidths(availPx, specs, floorPx) {
  const floor = Number.isFinite(floorPx) && floorPx > 0 ? floorPx : 56;
  const list = (specs || []).filter((s) => s && typeof s.key === 'string');
  const out = {};
  if (!list.length) return out;

  const avail = Math.max(0, Math.round(Number(availPx) || 0));
  const minOf = (s) => {
    const m = Number(s.min);
    return Number.isFinite(m) && m > 0 ? m : floor;
  };

  /*
   * 冻结集：已经确定「只能给下限」的列。
   * 为什么迭代而不是一次算完：抬高一列的下限会挤掉别人的空间，
   * 而别人可能因此也掉到下限以下 —— 一轮抬不完，最多 8 轮也该收敛了
   * （每轮至少冻结一列，列数一般不超过 10）。
   */
  const pinned = {};
  const widths = {};

  for (let round = 0; round < 8; round++) {
    let freePx = avail;
    let freeWeight = 0;
    for (const s of list) {
      if (pinned[s.key]) freePx -= minOf(s);
      else freeWeight += Number(s.weight) > 0 ? Number(s.weight) : 0;
    }
    freePx = Math.max(0, freePx);

    let changed = false;
    for (const s of list) {
      if (pinned[s.key]) {
        widths[s.key] = minOf(s);
        continue;
      }
      const w = Number(s.weight) > 0 ? Number(s.weight) : 0;
      const px = freeWeight > 0 ? (freePx * w) / freeWeight : 0;
      if (w <= 0 || px < minOf(s)) {
        // 权重 0 或算出来还不如下限 → 冻结在这一列的下限
        pinned[s.key] = true;
        widths[s.key] = minOf(s);
        changed = true;
      } else {
        widths[s.key] = px;
      }
    }
    if (!changed) break;
  }

  for (const k of Object.keys(widths)) widths[k] = Math.max(0, Math.round(widths[k]));
  return widths;
}

module.exports = { allocateWidths };
