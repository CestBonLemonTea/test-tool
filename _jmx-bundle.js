var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

// _jmx-entry.ts
var jmx_entry_exports = {};
__export(jmx_entry_exports, {
  jmxClusterInputs: () => jmxClusterInputs
});
module.exports = __toCommonJS(jmx_entry_exports);
function jmxClusterInputs(labels) {
  if (!Array.isArray(labels) || !labels.length) return [];
  return labels.filter((r) => (Number(r && r.errRate) || 0) > 0).map((r) => {
    const name = String(r && r.name || r && r.label || "");
    const rate = Number(r && r.errRate) || 0;
    const fails = Number(r && r.fails) || 0;
    const samples = Number(r && r.samples) || 0;
    const head = "\u91C7\u6837\u5668 " + name + "\uFF1A" + samples + " \u4E2A\u6837\u672C\uFF0C\u5931\u8D25 " + fails + " \u4E2A\uFF0C\u9519\u8BEF\u7387 " + rate.toFixed(2) + "%" + (Number(r && r.p95) ? "\uFF0CP95 " + r.p95 + "ms" : "");
    return { key: name, count: fails || Math.round(samples * rate / 100), samples: [head] };
  }).filter((c) => !!c.key);
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  jmxClusterInputs
});
