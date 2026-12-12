import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Select, Switch, Tooltip } from 'antd';
import { BellOutlined, BgColorsOutlined, CheckOutlined, CloudOutlined } from '@ant-design/icons';
import { THEMES, getTheme } from '../../shared/themes';
import { KIND_OPTIONS, DENSITY, countFor, isDense, normalizeDensity, resolveKind } from '../../shared/weatherFx';
import { TIP_DURATION_MAX_MS, TIP_DURATION_MIN_MS } from '../tip';

type Props = {
  /** 第二个参数 silent=true 时静默保存（不弹「已保存」）——滑杆这种连续输入要的 */
  saveSettings: (patch: any, silent?: boolean) => void;
  settings: any;
};

/* ============================================================
 * 提示停留时长（v0.90.0）：设置页存的是**秒**，tip.ts 用的是**毫秒**。
 *   界面按秒（3~20，滑杆一格 1 秒）——「8 秒」比「8000 毫秒」好读；
 *   存库也存秒（tipDurationSeconds），换算只在喂给 tip.ts 那一处做。
 * ============================================================ */
const TIP_SECONDS_MIN = TIP_DURATION_MIN_MS / 1000;
const TIP_SECONDS_MAX = TIP_DURATION_MAX_MS / 1000;
const TIP_SECONDS_DEFAULT = 8;

/** 脏值（没存过 / 手改过的 state / 老版本没有这个键）一律回落 8 秒，并夹进 3~20 */
function normalizeTipSeconds(raw: any): number {
  const n = Math.round(Number(raw));
  if (!isFinite(n) || n <= 0) return TIP_SECONDS_DEFAULT;
  return Math.max(TIP_SECONDS_MIN, Math.min(TIP_SECONDS_MAX, n));
}

/**
 * 滑杆的「本地草稿 + 防抖静默落库」（v0.88.1 起用于特效密度，v0.90.0 起提示时长也用它）。
 *
 * 为什么不能把 onChange 直接接到 saveSettings：
 *   拖一下会连发十几次保存，每次都弹一条「已保存」——用户截图里那一列四个 toast 就是这么来的。
 * 现在的规则：
 *   拖动只改草稿（界面立刻跟手），停手 400ms 才静默写一次；
 *   松手（pointerUp）/ 失焦 / 卸载都会立即 flush，保证最后那个值不会丢。
 *
 * 为什么抽成 hook 而不是各写一遍：两个滑杆要的是同一套行为，
 * 抄一份的结果一定是「一个改了 flush、另一个忘了」。
 * 防抖延迟是写死的 400ms（不开放参数）：两个滑杆必须同时落库才有「一起静默保存」的手感。
 */
function useRangeDraft(value: number, commit: (draft: number) => void) {
  const [draft, setDraft] = useState(value);
  const savedRef = useRef(value);
  const timerRef = useRef<any>(null);
  /*
   * commit 是父组件每次渲染新建的函数。直接挂进 useEffect 依赖，
   * 父组件一重渲染就把防抖定时器重置一次——拖滑杆时会永远存不下去。
   * 所以用 ref 接住它，副作用只依赖 draft。
   */
  const commitRef = useRef(commit);
  useEffect(() => {
    commitRef.current = commit;
  });

  // 外部值变了（换配置 / 恢复默认）就跟上；和自己刚存的值相同则跳过，避免打断拖动
  useEffect(() => {
    if (value !== savedRef.current) {
      savedRef.current = value;
      setDraft(value);
    }
  }, [value]);

  /** 立即把草稿落库（静默：滑杆不该刷 toast，它没有「保存成功」这种需要确认的动作） */
  const flush = useCallback(() => {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (draft !== savedRef.current) {
      savedRef.current = draft;
      commitRef.current(draft);
    }
  }, [draft]);

  // 停手 400ms 自动落库
  useEffect(() => {
    if (draft === savedRef.current) return undefined;
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      savedRef.current = draft;
      commitRef.current(draft);
    }, 400);
    return () => {
      // 只清定时器；真正的「补存」在下面卸载那个 effect 里做
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, [draft]);

  /*
   * 卸载时把没落库的值补上：拖到一半切页面，定时器会随组件一起消失，
   * 光清定时器是不够的（那正是「拖完切页就丢」的老毛病）。
   */
  const flushRef = useRef(flush);
  useEffect(() => {
    flushRef.current = flush;
  });
  useEffect(
    () => () => {
      flushRef.current();
    },
    []
  );

  return { draft, setDraft, flush };
}

/**
 * 外观设置卡片：主题色 5 选 1 + 背景特效 + 提示（v0.90.0）。
 *
 * 背景图 / 面板透明度 / 背景蒙版 / 文字深浅三档都已下线：
 * 那四件东西合起来只是为了「让一张背景图能用」——半透明面板、毛玻璃、
 * 白色文字阴影、按透明度自动加深文字，全站 CSS 要为这套东西让路，
 * 结果是对比度预算全花在补救上，正文反而看不清。
 * 现在背景固定为纯色底，文字对比度回到 4.5:1 以上，皮肤只负责主色。
 *
 * 背景特效为什么不违反上面那条：
 *   它不是背景图。粒子是画在 canvas 上的、半透明、稀疏，压在界面上但
 *   **不吃鼠标事件**，也不要求任何面板改成半透明 ——
 *   底色和卡片一律不动，对比度预算一点没花。
 *   所以它能回来，而「背景图 + 半透明面板」那套不能。
 *
 * 「提示」这一节（停留时长 / 显示倒计时条）为什么放在外观里：
 *   它调的是观感（右下角提示条停多久、画不画那条绿条），不是数据或安全行为，
 *   跟「背景特效」是同一类东西 —— 用户找不到它时第一反应就是来外观页翻。
 */
export default function SkinCard({ saveSettings, settings }: Props) {
  /**
   * 用 getTheme 反查「当前生效的主题键」，而不是直接比 settings.themeColor。
   * 老配置里可能存着已下线的 cyan / orange，此时实际生效的是 blue / red，
   * 直接比原值会出现「配色是蓝的，但一个勾都没亮」。
   */
  const activeKey = getTheme(settings.themeColor).key;
  // 脏值（手改过的、老版本删掉的档位）按关闭显示，和 WeatherLayer 的判断同一份逻辑
  const fx = resolveKind(settings.weatherFx);
  /** 密度：脏值一律回落 100（= 老观感），滑杆上永远是个 30~200 的整数 */
  const density = normalizeDensity(settings.weatherFxDensity);
  /** 提示停留时长（秒）：脏值回落 8，夹在 3~20 */
  const tipSeconds = normalizeTipSeconds(settings.tipDurationSeconds);
  /** 倒计时条开关：只有明确的 false 才算关（老配置没这个键 = 保持老观感） */
  const showBar = settings.tipShowBar !== false;

  /*
   * saveSettings 是父组件每次渲染新建的函数。直接挂进 useEffect 依赖，
   * 父组件一重渲染就把防抖定时器重置一次——拖滑杆时会永远存不下去。
   * 所以用 ref 接住它，副作用只依赖 draft（见 useRangeDraft 里的说明）。
   */
  const saveRef = useRef(saveSettings);
  useEffect(() => {
    saveRef.current = saveSettings;
  }, [saveSettings]);

  /** 特效密度草稿：拖动只改界面，停手 / 松手 / 失焦才静默落库 */
  const densitySaver = useRangeDraft(density, (draft) => saveRef.current({ weatherFxDensity: draft }, true));
  /** 提示停留时长草稿：同一套防抖规则（两条都静默，避免拖一下刷一列 toast） */
  const tipSaver = useRangeDraft(tipSeconds, (draft) => saveRef.current({ tipDurationSeconds: draft }, true));
  /*
   * 密度这一组解构回原来的名字（draft / setDraft / flush）：
   * 这段 JSX 从 v0.88.0 就是这个形状，行为没变，别为了「用了 hook」改一堆调用点。
   */
  const { draft, setDraft, flush } = densitySaver;

  /** 是否已过性能提醒阈值（只用于文案，不禁用滑杆） */
  const dense = isDense(draft);
  /**
   * 给用户一个「大概多少粒子」的量感。
   * 用 1600×900 作参照算（和 PRESETS 的基准一致），**不按当前窗口算**——
   * 那会随窗口大小跳，用户会觉得这个数字在乱动。
   */
  const particleHint = countFor(fx, 1600, 900, draft);

  return (
    <div className="tool-card" style={{ marginBottom: 14 }}>
      <div className="tool-card-title">
        <BgColorsOutlined /> 外观
      </div>

      <div className="skin-row">
        <div className="skin-row-label">主题色</div>
        <div className="skin-themes">
          {THEMES.map((t) => (
            <Tooltip key={t.key} title={t.name}>
              <button
                className={`skin-swatch ${activeKey === t.key ? 'active' : ''}`}
                style={{ background: t.primary }}
                onClick={() => saveSettings({ themeColor: t.key })}
              >
                {activeKey === t.key ? <CheckOutlined /> : null}
              </button>
            </Tooltip>
          ))}
        </div>
      </div>

      <div className="skin-row">
        <div className="skin-row-label">
          <CloudOutlined style={{ marginRight: 6 }} />
          背景特效
        </div>
        <Select
          style={{ width: 140 }}
          value={fx}
          onChange={(v) => saveSettings({ weatherFx: v })}
          options={KIND_OPTIONS}
          aria-label="背景特效"
        />
      </div>

      {/*
        密度滑杆（v0.88.0）。
        特效是纯装饰，但粒子多了真会掉帧（4K + 高缩放最明显）。与其一刀切，
        不如让用户自己拉：想要氛围就往右，机器吃力就往左。
        阈值以上**只提醒、不拦** —— 别人的机器比你快，没资格替他决定。
      */}
      <div className={'skin-row' + (fx === 'none' ? ' is-disabled' : '')}>
        <div className="skin-row-label">
          <span style={{ marginRight: 6 }}>特效密度</span>
          <span className="muted" style={{ fontSize: 12 }}>
            {draft}%
          </span>
        </div>
        {/*
          为什么用原生 <input type="range"> 而不是 antd 的 Slider（v0.88.0）：
          antd Slider 会把 rc-slider 整套拖进主包，实测 +30.7 KB ——
          而全项目只有这一个滑杆。这个项目的体积预算只剩几万字节，
          为一个设置项花 30 KB 不划算。原生 range + accent-color 同样跟主题色走。
        */}
        <input
          type="range"
          className="skin-density-range"
          min={DENSITY.min}
          max={DENSITY.max}
          step={5}
          value={draft}
          disabled={fx === 'none'}
          onChange={(e) => setDraft(normalizeDensity(e.target.value))}
          onPointerUp={flush}
          onBlur={flush}
          aria-label="特效密度"
          title={draft + '%'}
        />
      </div>

      <div className={'skin-hint' + (dense ? ' is-warn' : ' muted')}>
        {fx === 'none' ? (
          <>先把上面的「背景特效」打开，密度才有意义。</>
        ) : dense ? (
          <>
            <b>当前 {draft}%（约 {particleHint} 个粒子/帧）：偏高，低配机器或 4K 屏可能掉帧。</b>
            <br />
            觉得卡就往左拉；只是想要氛围，100% 一般就够。
          </>
        ) : (
          <>
            当前 {draft}%（约 {particleHint} 个粒子/帧）。拉到 150% 以上会提醒性能风险——只提醒，不拦。
          </>
        )}
      </div>

      {/*
        ===== 提示（v0.90.0）：全局 toast 统一到右下角提示条之后，这里给两个旋钮 =====
        「停留时长」是**上限**：短提示（已保存 / 已复制）按字数只该停 1.8 秒，
        拉到 20 秒不会把它们也拖到 20 秒；只有本来要停更久的长提示才会被这个值卡住。
        「显示倒计时条」只管画不画底部那条绿条 —— **关掉它，提示该几秒消失还是几秒**，
        这一条在界面上必须说清楚，否则用户会以为关掉之后提示就常驻了。
      */}
      <div className="skin-row">
        <div className="skin-row-label">
          <BellOutlined style={{ marginRight: 6 }} />
          <span>提示时长</span>
        </div>
        {/* 同样是原生 range：理由和上面的特效密度一样（不为一根滑杆 +30 KB） */}
        <input
          type="range"
          className="skin-density-range"
          min={TIP_SECONDS_MIN}
          max={TIP_SECONDS_MAX}
          step={1}
          value={tipSaver.draft}
          onChange={(e) => tipSaver.setDraft(normalizeTipSeconds(e.target.value))}
          onPointerUp={tipSaver.flush}
          onBlur={tipSaver.flush}
          aria-label="提示停留时长"
          title={tipSaver.draft + ' 秒'}
        />
        {/* 右侧显示当前秒数：滑杆只有位置感，具体几秒要能一眼读出来 */}
        <span className="muted" style={{ fontSize: 12 }}>
          {tipSaver.draft} 秒
        </span>
      </div>

      <div className="skin-row">
        <div className="skin-row-label">
          <span style={{ marginRight: 6 }}>显示倒计时条</span>
        </div>
        <Tooltip title="只影响右下角卡片底部那条绿条；关掉它，提示该几秒消失还是几秒">
          <Switch
            checked={showBar}
            onChange={(v) => saveRef.current({ tipShowBar: v }, true)}
            aria-label="显示倒计时条"
          />
        </Tooltip>
      </div>

      <div className="skin-hint muted">
        提示越短越不挡事。「显示倒计时条」只是不画那条绿条 —— 关掉之后提示照样会自己消失，别误会成「关了就常驻」。
      </div>
    </div>
  );
}
