/**
 * 「接口环境管理」的前端类型（v0.81.0）。
 *
 * 一句话说清模型：一条「网站管理」记录 = 一套环境（测试 / 预发 / 生产），
 * 记录里的 baseUrl 就是这套环境的根地址；接口记录只存路径，
 * 完整地址 = 当前环境根地址 + 路径。
 *
 * 这些类型只描述**界面上要读的字段**，不是数据层的真相源
 * （真相源在 shared/collections.js + electron 的数据层）。
 * 数据层还没补字段时，这里所有取值都要能容忍 undefined —— 见 resolve.ts 的兜底。
 */

/** 环境变量一条：secret = true 时不显示明文（密码、token 这类） */
export type EnvVar = {
  key: string;
  value: string;
  secret?: boolean;
};

/** 页面上用到的「环境」形状（从 sites 记录里取出来的那部分） */
export type SiteEnv = {
  id: string;
  name: string;
  baseUrl: string;
  variables: EnvVar[];
  /** 环境标签（test / staging / prod / other），用于判定是不是生产 */
  env: string[];
};
