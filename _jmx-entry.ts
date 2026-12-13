
export function jmxClusterInputs(labels: any[]): any[] {
  if (!Array.isArray(labels) || !labels.length) return [];
  return labels
    .filter((r) => (Number(r && r.errRate) || 0) > 0)
    .map((r) => {
      const name = String((r && r.name) || (r && r.label) || '');
      const rate = Number(r && r.errRate) || 0;
      const fails = Number(r && r.fails) || 0;
      const samples = Number(r && r.samples) || 0;
      const head =
        '采样器 ' + name +
        '：' + samples + ' 个样本，失败 ' + fails + ' 个，错误率 ' + rate.toFixed(2) + '%' +
        (Number(r && r.p95) ? '，P95 ' + r.p95 + 'ms' : '');
      return { key: name, count: fails || Math.round((samples * rate) / 100), samples: [head] };
    })
    .filter((c) => !!c.key);
}
