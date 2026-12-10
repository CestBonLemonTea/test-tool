import React from 'react';

/**
 * 冷启动加载态（v0.82.6）。
 *
 * 为什么要有这个组件：
 *   改造前 App 的 `!boot` 分支只有一个裸 `<Spin />`（居中一个转圈）。
 *   而 index.html 里那段启动骨架屏是「品牌图标 + 应用名 + 进度条 + 正在加载…」——
 *   于是冷启动看到的顺序是：**有品牌的骨架屏 → 白底一个转圈 → 页面**。
 *   中间那一跳最难受：骨架屏刚建立起来的「这是测试工作台」的认知，被一个
 *   通用转圈打断一次，用户会以为程序重开了一遍。
 *
 * 现在两段用同一套视觉（同尺寸图标、同标题、同进度条），`#boot` 淡出、
 * 这个组件接着画，视觉上是同一个东西在继续转 —— 只有进度条动画重新起跑，
 * 因为它本来就该是「还在加载」的连续指示。
 *
 * 为什么不在这个组件里 import 独立 css：build.mjs 只 copy src/styles.css，
 * 另出的 css 不会被 index.html 引用（等于样式静默丢失）。样式见
 * styles.css 第 09 节 .boot-loading。
 *
 * 为什么颜色走令牌而不是像 index.html 那样写死：index.html 的内联样式在
 * styles.css 之前就要生效，那时还不一定拿得到变量；这个组件渲染时
 * :root 的令牌已经在了，写死就会在换主题后变成一块不跟着变的紫。
 */
export default function BootLoading({ tip = '正在加载…' }: { tip?: string }) {
  return (
    <div className="boot-loading" role="status" aria-live="polite" aria-label={tip}>
      <div className="boot-loading-icon">
        <svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
          <path d="M13 2L4.5 13.5H11L10 22L19.5 10H13L13 2Z" fill="currentColor" />
        </svg>
      </div>
      <div className="boot-loading-title">测试工作台</div>
      <div className="boot-loading-bar">
        <span />
      </div>
      <div className="boot-loading-tip">{tip}</div>
    </div>
  );
}
