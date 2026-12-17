import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Button, Empty, Input, Select, Space, Tag } from 'antd';
import {
  PlusOutlined,
  ArrowUpOutlined,
  ArrowDownOutlined,
  DeleteOutlined,
  CopyOutlined,
  ClearOutlined,
  SaveOutlined
} from '@ant-design/icons';
import { API_ACTIONS, API_ACTION_CATEGORIES, actionById } from '../../../shared/apiActions';
import { generateApiFlow, wrapAsFlowFile } from '../../../shared/apiFlowGen';
import {
  apiFlowRecordData,
  apiFlowsOnly,
  collectVariables,
  defaultApiFlowName,
  parseApiFlowSteps,
  stepDefaults,
  summarizeStep,
  toGeneratorSteps,
  type ApiBricksStep
} from './apiBrickHelpers';
import ApiActionParamModal from './ApiActionParamModal';
import SaveApiFlowModal from './SaveApiFlowModal';
import { moveAcross, type BrickPhase } from '../../features/api-bricks/moveStep';
import { useAssertionBricksHandoff } from '../ai/AiAssertionPanel';
import { useEnv, currentSiteOf } from '../../features/env/store';
import { siteBaseUrl } from '../../features/env/resolve';
// 环境变量：变量表归一化 + 注入给流程生成器的替换函数（都是纯函数，可进渲染层）
import { siteVariables, substituteEnvVars } from '../../../shared/envResolve';

/**
 * 统一的代码块（高亮 + 行号），同 BricksPanel 的做法：
 * 用受保护的 require，测试的 require 桩里没有它，静态 import 会在载入阶段崩。
 */
let CodeBlockLazy: any = null;
try {
  CodeBlockLazy = require('../CodeBlock').default;
} catch (e) {
  CodeBlockLazy = null;
}

/**
 * 只读 AI「意图审查」面板：同 CodeBlockLazy，受保护 require，理由一样。
 */
let AiReviewPanelLazy: any = null;
try {
  AiReviewPanelLazy = require('../ai/AiReviewPanel').default;
} catch (e) {
  AiReviewPanelLazy = null;
}

/**
 * 「接口流程（积木）」面板（三栏：积木库 / 已选步骤 / 生成结果）。
 *
 * ============================================================
 * 定位
 * ============================================================
 * 和 ui-bricks/BricksPanel.tsx 是**同构**的两块面板，但原子完全不同：
 *   UI 积木的原子是「页面元素 + 动作」，接口积木的原子是
 *   「接口快照 + 响应变量」—— 所以这里是另一套动作库（apiActions.js）、
 *   另一套生成器（apiFlowGen.js），只共用「三栏 + 状态提升 + flows 存档」的模式。
 *
 * 产物同样是一段**真实可编辑的代码**：右边 textarea 实时出方法体，可以直接改、直接复制。
 * 生成逻辑全在 shared/apiFlowGen.js（纯函数），这里只负责状态和交互，
 * 所以「预览」和「真代码」不会各写一套。
 */
type Props = {
  /** apis 集合：`apiRecord` 参数的下拉从这里出 */
  apis: any[];
  /** 当前生成目标的语言（java-restassured → java，python-pytest → python） */
  lang: 'java' | 'python';
  /** flows 集合的记录：面板自己按 kind === 'api' 过滤 */
  flows?: any[];
  /** v0.63：从「流程模板」跳过来时带的流程 id，挂载后自动载入 */
  openFlowId?: string;
  /** 复制走调用方的剪贴板（组件自己不做副作用） */
  onCopy?: (text: string) => void;
  /** 保存到文件（v0.60）：传出去的是带 import 的完整文本，调用方负责选目录 / 写盘 / toast */
  onSave?: (text: string) => void;
  /** 保存为流程：调用方负责写 flows 记录；返回 false = 没存上 */
  onSaveFlow?: (data: any, id?: string) => Promise<boolean> | boolean;
  /** 保存 / 载入的结果提示（调用方接 toast） */
  onNotify?: (message: string, level?: 'success' | 'warning' | 'error') => void;
  /** 切走再切回来时恢复上次的步骤（切换视图会卸载本面板） */
  initialState?: any;
  /**
   * M5：包名（**受控**），和 ui-bricks 的 BricksPanel 同一个约定。
   *
   * 传了 = 以这个值为准：面板不再维护自己的包名 state、也不再渲染自己的输入框，
   *        由调用方（CodegenPage 的工具条）统一填 —— 同屏两个包名框只会让人不知道哪个生效。
   * 不传 = 保持老行为（内部 state + 自己的输入框），向后兼容。
   *
   * 这里是**字面**包名（接口流程产物直接写 `package <值>;`），不叠子包：
   * 接口流程测试类是一个独立文件，和 api 类的 .api 子包没有依赖关系。
   */
  packageName?: string;
  /** 每次变化都回报给调用方（配合 initialState 做跨视图保留） */
  onStateChange?: (state: {
    steps: ApiBricksStep[];
    before: ApiBricksStep[];
    after: ApiBricksStep[];
    baseUrl: string;
    testName: string;
  }) => void;
};

type Draft = {
  actionId: string;
  params: Record<string, any>;
  editingIndex: number;
  key?: string;
  /**
   * 这一步属于哪一段（v0.76.0）。
   *
   * 新增时由「当前聚焦的段」决定；编辑时跟着原步骤走（不能改段，
   * 否则「把前置改成主体」这种操作会让人以为拖错了）。
   */
  phase?: 'before' | 'main' | 'after';
};

/** 「结果」栏的头部样式（和 ui-bricks 面板保持一致） */
const PANE_HEAD: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  padding: '6px 10px',
  background: 'var(--bg-subtle)',
  borderBottom: '1px solid var(--line-soft)',
  fontSize: 12.5,
  fontWeight: 600,
  color: '#4a5165'
};

export default function ApiBricksPanel(props: Props) {
  const {
    apis,
    lang,
    flows,
    openFlowId,
    onCopy,
    onSave,
    onSaveFlow,
    onNotify,
    packageName: packageNameProp,
    initialState,
    onStateChange
  } = props;

  /**
   * 初始状态：默认空，但支持从 initialState 恢复 ——
   * 切到「接口测试类骨架」再切回来会卸载本面板，拼好的 5 步不能当场消失。
   */
  const boot = initialState || {};

  const [steps, setSteps] = useState<ApiBricksStep[]>(() =>
    Array.isArray(boot.steps) ? boot.steps : []
  );
  /**
   * 前置 / 后置（v0.76.0）。
   *
   * 为什么是**两个独立数组**而不是给 steps 加 phase 字段：
   *   生成器那边就是三段（before / steps / after），界面结构跟着数据走最省心；
   *   加 phase 字段的话，每次增删改都要判断「这个操作该作用在哪一段」，
   *   而拖拽排序跨段时语义又很模糊（把前置拖到主体里算不算？）。
   *
   * 代价：三套增删改。所以下面把「增删改移」抽成了带 target 参数的函数。
   */
  const [beforeSteps, setBeforeSteps] = useState<ApiBricksStep[]>(() =>
    Array.isArray(boot.before) ? boot.before : []
  );
  const [afterSteps, setAfterSteps] = useState<ApiBricksStep[]>(() =>
    Array.isArray(boot.after) ? boot.after : []
  );

  /*
   * 阶段 3：断言建议的**取用端**。
   *
   * 详情页那边勾选候选、调 assertionToBrick 转成 {actionId, params}，写进交接槽后
   * 用户切到这一页；这里一次把交接取走（take 只生效一次）并**并到主体段最前面**。
   *
   * 为什么放主体段最前、而不是末尾：断言是「这条接口要被测住什么」，
   * 用户刚在详情页看过响应、挑完候选，心里想的是「这些先测住」；
   * 排到最后面还得自己拖上来。真不想要，拖走或删掉都比拖过来省事。
   */
  useAssertionBricksHandoff((h) => {
    setSteps((prev) => h.steps.concat(prev));
  });
  const [baseUrl, setBaseUrl] = useState(() => String(boot.baseUrl || ''));
  /**
   * 用户有没有自己动过 BaseUrl（v0.81.0）。
   *
   * 只有没动过才用「当前环境根地址」预填：他清空想自己写的时候，
   * 每次环境一刷新又被塞回去，是很烦的那种「输入框自己长字」。
   */
  const [baseUrlTouched, setBaseUrlTouched] = useState(!!boot.baseUrl);
  /**
   * 当前环境的根地址（v0.81.0）。
   *
   * 接口记录只存 /api/refund，生成代码里的 BASE 必须由环境补上 —— 页头切了环境，
   * 这个值跟着变；面板自己带了 BaseUrl（从接口记录/已存流程继承）就一律以它为准，
   * 所以这里只做「空着才填」，绝不去覆盖已经填好或手改过的值。
   */
  const envState = useEnv();
  const envBaseUrl = siteBaseUrl(currentSiteOf(envState));
  /** 上一次自动填进输入框的值（=「这串不是你写的」）；手填后它就作废 */
  const autoBaseRef = useRef('');
  /** 上一次看到的当前环境根地址（用来识别「换环境了」） */
  const prevEnvRef = useRef(envBaseUrl);
  /** 用户刚手动清空过输入框：这一次不自动填回去 */
  const clearedRef = useRef(false);
  const [testName, setTestName] = useState(() => String(boot.testName || ''));
  const [draft, setDraft] = useState<Draft | null>(null);
  /**
   * 当前「往哪一段加」（v0.76.0）。
   *
   * 为什么需要它：点积木时得知道加到前置还是主体。
   * 默认 main —— 老用户的操作路径完全不变（点积木 → 加到主体）。
   * 想加前置就点前置区的「+ 加一步」，那个按钮会把这里切成 before。
   */
  const [addPhase, setAddPhase] = useState<'before' | 'main' | 'after'>('main');
  const [error, setError] = useState('');
  /**
   * 拖动排序（v0.80.1）只维护两份状态：
   *   dragFrom   —— 从哪一段的哪一条开始拖（还带 key，跨段后靠它保住同一条）
   *   dropTarget —— 现在要插到哪一段的哪个下标（0..list.length，等于 length 就是段尾）
   *
   * 为什么不给「正在拖的那一行」单独存高亮：它完全能由 dragFrom.key 推出来，
   * 多存一份迟早和 dropTarget 不同步。
   */
  const [dragFrom, setDragFrom] = useState<{ phase: BrickPhase; index: number; key: string } | null>(
    null
  );
  const [dropTarget, setDropTarget] = useState<{ phase: BrickPhase; index: number } | null>(null);
  /** null = 跟着生成器走；字符串 = 用户手改过（步骤一变就重置） */
  const [manual, setManual] = useState<string | null>(null);
  /** v0.62：默认高亮块，点「编辑」切 textarea（和 UI 积木面板保持一致） */
  const [editing, setEditing] = useState(false);
  /**
   * v0.65：可选包名（空 = 不写 package 行）。
   *
   * M5 追加：调用方传了 `packageName` prop 就进**受控模式** —— 以 prop 为准，
   * 内部这个 state 不参与计算，下面那个输入框也不渲染（改成一行说明）。
   */
  const [packageNameState, setPackageNameState] = useState('');
  /** 传了 prop（哪怕是空串）= 受控 */
  const pkgControlled = packageNameProp !== undefined;
  /** 真正参与生成的包名：受控取 prop，否则取内部 state（老行为逐字不变） */
  const packageName = pkgControlled ? String(packageNameProp || '') : packageNameState;
  const [saveOpen, setSaveOpen] = useState(false);
  const [flowName, setFlowName] = useState('');
  const [flowNote, setFlowNote] = useState('');
  const [flowError, setFlowError] = useState('');
  const [flowHint, setFlowHint] = useState('');
  const [flowWarn, setFlowWarn] = useState(false);
  /** v1.8.0：当前内容来自哪条接口流程模板；有值 = 保存会更新那一条 */
  const [loadedFlowId, setLoadedFlowId] = useState('');
  const [saveTargetId, setSaveTargetId] = useState('');

  /** 全部可用变量（提取 / 断言 / 插入变量的下拉都从这里出） */
  /*
   * 变量下拉要包含**前置**里定义的（v0.76.0）。
   * 漏了的话，前置提取的 token 在主体步骤的下拉里根本选不到 ——
   * 用户只能手打变量名，打错就是运行时才炸。
   * 后置放最后：它读得到前面所有变量，但不该给前面提供变量。
   */
  const allVars = useMemo(
    () => collectVariables(beforeSteps.concat(steps, afterSteps)),
    [beforeSteps, steps, afterSteps]
  );

  /**
   * 环境变量接线（v0.81.1）。
   *
   * 流程生成跑在渲染层，买不到主进程那套「按记录绑定的站点取变量」，
   * 所以这里只取**当前环境**的变量表：
   *   - 取不到（没选环境 / 环境没填变量）就是空表，`{{name}}` 会被当成老式流程变量翻成 `${name}`，
   *     跟 v0.76 之前的行为一致，不会凭空多出警告；
   *   - 变量表里有、但值是密钥的，`keepSecrets` 让它原样留着 + 明确告警（明文绝不进代码）。
   * 替换函数是**注入**的：shared/apiFlowGen.js 不许 require envResolve（那条零依赖有结构测试盯着）。
   */
  const envSt = useEnv();
  const envSite = currentSiteOf(envSt);
  const envVars = useMemo(() => siteVariables(envSite), [envSite]);

  /** 实时预览：步骤 / 语言 / BaseUrl / 方法名任意一项变了立刻重算 */
  const gen = useMemo(
    () =>
      generateApiFlow({
        steps: toGeneratorSteps(steps),
        before: toGeneratorSteps(beforeSteps),
        after: toGeneratorSteps(afterSteps),
        lang,
        baseUrl,
        testName,
        packageName,
        envVars,
        envSub: substituteEnvVars
      }),
    [steps, beforeSteps, afterSteps, lang, baseUrl, testName, packageName, envVars]
  );

  /**
   * BaseUrl 跟随当前环境（v0.81.0 加，v0.81.2 修）。
   *
   * 老版只「空着填一次」，于是页头切了环境、这里的地址还停在上一台机器上 ——
   * 生成出来的代码打到旧环境，测试结论直接是假的（用户实测踩到）。
   *
   * 现在的规则，靠 `autoBaseRef` 记住「上一次是自动填的值」来区分：
   *   - 输入框是空的，或内容正好等于上次自动填的 → 跟着当前环境走；
   *   - 内容是他自己敲的（或从流程/记录继承来的）→ 一律不动，绝不覆盖手填；
   *   - 他手动清空 → 这一次不自动填回去（要的就是空白），
   *     但**换环境时恢复跟随**，否则「跟随」这个语义就永久失效了。
   */
  useEffect(() => {
    if (envBaseUrl !== prevEnvRef.current) {
      prevEnvRef.current = envBaseUrl;
      clearedRef.current = false;
    }
    if (!envBaseUrl || envBaseUrl === baseUrl) return;
    if (clearedRef.current) return;
    const auto = autoBaseRef.current;
    if (baseUrl && baseUrl !== auto) return;
    autoBaseRef.current = envBaseUrl;
    setBaseUrl(envBaseUrl);
  }, [baseUrl, envBaseUrl]);

  // 代码变了就把手改的内容交还给生成器（否则用户改一次，后面所有步骤都停在旧文本上）
  useEffect(() => {
    setManual(null);
  }, [gen.code]);

  const shown = manual === null ? gen.code : manual;
  /**
   * 交给 IDE 的文本（复制 / 保存到文件）—— v0.65 起是完整文件。
   *
   * 以前是 `gen.imports.join('\n') + '\n\n' + shown`：imports 是裸全限定名、
   * shown 是孤立方法，粘进 IDE 编译不过（和 UI 积木同一个病）。
   * 手改过就用手改内容重新包一次。
   */
  const copyText =
    manual === null
      ? gen.fileCode || shown
      : wrapAsFlowFile({
          code: shown,
          imports: gen.imports,
          className: gen.testClassName,
          packageName,
          lang
        });


  /* ---------------- 流程模板：保存 / 载入 ---------------- */

  const flowList = apiFlowsOnly(flows);
  const flowOptions = flowList.map((f: any) => {
    const d = (f && f.data) || {};
    const label = String(d.name || (f && f.title) || '').trim() || '(未命名流程)';
    return { value: f.id, label: d.baseUrl ? label + ' · ' + d.baseUrl : label };
  });
  const saveTargetRec = saveTargetId ? flowList.find((f: any) => f && String(f.id) === saveTargetId) : null;
  const apiSaveTargetName = saveTargetRec
    ? String((saveTargetRec.data && saveTargetRec.data.name) || saveTargetRec.title || '').trim()
    : '';

  const notify = (message: string, level?: 'success' | 'warning' | 'error') => {
    if (onNotify) onNotify(message, level);
  };

  const openSave = () => {
    const target = loadedFlowId ? flowList.find((f: any) => f && String(f.id) === loadedFlowId) : null;
    if (target) {
      const d = target.data || {};
      setFlowName(String(d.name || target.title || '').trim());
      setFlowNote(String(d.note || ''));
      setSaveTargetId(loadedFlowId);
    } else {
      setFlowName(defaultApiFlowName());
      setFlowNote('');
      setSaveTargetId('');
    }
    setFlowError('');
    setSaveOpen(true);
  };

  const doSaveFlow = async () => {
    const name = String(flowName || '').trim();
    if (!name) {
      setFlowError('流程名不能为空');
      return;
    }
    if (!steps.length) {
      setFlowError('还没有步骤，先拼两步再存');
      return;
    }
    const data = apiFlowRecordData({ name, note: flowNote, baseUrl, testName, steps });
    let ok = false;
    const targetId = saveTargetId || undefined;
    if (onSaveFlow) {
      try {
        ok = (await onSaveFlow(data, targetId)) !== false;
      } catch (e) {
        ok = false;
      }
    }
    if (!ok) {
      setFlowError('没存上：详见上方提示');
      return;
    }
    setSaveOpen(false);
    setFlowName('');
    setFlowNote('');
    setFlowError('');
    setFlowWarn(false);
    if (targetId) {
      setFlowHint('已更新流程「' + name + '」');
      notify('已更新流程「' + name + '」', 'success');
    } else {
      setLoadedFlowId('');
      setFlowHint('已保存流程「' + name + '」');
      notify('已保存，去侧栏「流程模板」查看', 'success');
    }
  };

  /** 载入流程：恢复步骤 + BaseUrl + 方法名（接口快照跟着 steps 一起回来的） */
  const loadFlow = (id: string) => {
    const rec = flowList.find((f: any) => f && f.id === id);
    if (!rec) return;
    const data = rec.data || {};
    const restored = parseApiFlowSteps(data.steps);
    if (!restored.length) {
      setFlowWarn(true);
      setFlowHint('这条流程里没有能用的步骤（可能已被删干净）');
      return;
    }
    const name = String(data.name || (rec && rec.title) || '').trim();
    setLoadedFlowId(String(rec.id));
    setSteps(restored);
    setManual(null);
    setDraft(null);
    setBaseUrl(String(data.baseUrl || ''));
    // 载入流程等于「换成另一份内容」：存的那份没有 BaseUrl 时，应该重新跟随当前环境
    setBaseUrlTouched(!!data.baseUrl);
    // 跟随状态也要重置：否则上一条流程手填的地址会让 effect 认为「这串是人写的」
    autoBaseRef.current = '';
    clearedRef.current = false;
    setTestName(String(data.testName || ''));
    setFlowWarn(false);
    setFlowHint('已载入「' + name + '」：' + restored.length + ' 步');
    notify('已载入流程「' + name + '」（' + restored.length + ' 步）', 'success');
  };

  // 步骤 / BaseUrl / 方法名变了就回报（调用方用它做跨视图保留）
  useEffect(() => {
    if (onStateChange) onStateChange({ steps, before: beforeSteps, after: afterSteps, baseUrl, testName });
  }, [steps, beforeSteps, afterSteps, baseUrl, testName]);

  /** v0.63：从「流程模板」跳过来时自动载入那一条（只生效一次，见 UI 侧同一段注释） */
  const appliedOpenFlow = useRef(false);
  useEffect(() => {
    if (appliedOpenFlow.current || !openFlowId) return;
    const rec = flowList.find((f: any) => f && String(f.id) === String(openFlowId));
    if (!rec) return;
    appliedOpenFlow.current = true;
    loadFlow(String(openFlowId));
  }, [openFlowId, flowList]);

  /* ---------------- 步骤增删改移 ---------------- */

  const openNew = (action: any) => {
    setDraft({
      actionId: action.id,
      params: stepDefaults(action),
      editingIndex: -1,
      /* 加到当前聚焦的那一段（默认 main，老行为不变） */
      phase: addPhase
    });
    setError('');
  };

  const openEdit = (step: ApiBricksStep, index: number, phase?: 'before' | 'main' | 'after') => {
    setDraft({
      actionId: step.actionId,
      params: Object.assign({}, step.params),
      editingIndex: index,
      key: step.key,
      /* 编辑时跟着原步骤走：不能靠 addPhase，否则「点前置里的步骤」会改到主体去 */
      phase: phase || 'main'
    });
    setError('');
  };

  /** snapshot 只在 apiRecord 参数上给（选接口时把 method/path/headers/body 一起写进来） */
  const patchDraft = (key: string, value: any, snapshot?: Record<string, any>) => {
    setDraft((d) => {
      if (!d) return d;
      const params = Object.assign({}, d.params, { [key]: value });
      if (snapshot) {
        for (const k of Object.keys(snapshot)) params[k] = snapshot[k];
        /*
         * 选了新接口 → 响应变量名顺手起一个不重名的（resp2、resp3…）。
         * 只在「还没填 / 撞名」时动它：用户自己起过名字就不该被改掉。
         */
        const used = new Set(
          collectVariables(steps, d.editingIndex >= 0 ? d.editingIndex : steps.length).map((v) => v.name)
        );
        const cur = String(params.as === undefined || params.as === null ? '' : params.as).trim();
        if (!cur || used.has(cur)) {
          let n = 1;
          while (used.has('resp' + n)) n += 1;
          params.as = 'resp' + n;
        }
      }
      return Object.assign({}, d, { params });
    });
  };

  const confirmDraft = () => {
    if (!draft) return;
    const action = actionById(draft.actionId);
    if (!action) return;
    const missing = (action.params || []).filter(
      (p: any) =>
        p.required &&
        (draft.params[p.key] === undefined ||
          draft.params[p.key] === null ||
          String(draft.params[p.key]).trim() === '')
    );
    if (missing.length) {
      setError('还差：' + missing.map((p: any) => p.label || p.key).join('、'));
      return;
    }
    const step: ApiBricksStep = {
      key:
        draft.key ||
        's' + new Date().getTime().toString(36) + Math.random().toString(36).slice(2, 6),
      actionId: draft.actionId,
      params: Object.assign({}, draft.params)
    };
    /*
     * 按 phase 写进对应的数组（v0.76.0）。
     *
     * 编辑（editingIndex >= 0）只改**本段**里的那一条 —— 因为 openEdit 传进来的
     * phase 就是这条步骤原来所在的段，不会串到别的段去。
     */
    const phase = draft.phase || 'main';
    const setter = phase === 'before' ? setBeforeSteps : phase === 'after' ? setAfterSteps : setSteps;
    setter((prev) =>
      draft.editingIndex >= 0
        ? prev.map((s, i) => (i === draft.editingIndex ? step : s))
        : prev.concat([step])
    );
    setDraft(null);
    setError('');
  };

  const removeStep = (index: number) => setSteps((prev) => prev.filter((_, i) => i !== index));

  /* ---------- 拖动排序（v0.80.1） ---------- */

  /** 按段取数组 / 按段取 setter：三段同构，拖动逻辑只写一份 */
  const listOf = (phase: BrickPhase): ApiBricksStep[] =>
    phase === 'before' ? beforeSteps : phase === 'after' ? afterSteps : steps;
  const setterOf = (
    phase: BrickPhase
  ): React.Dispatch<React.SetStateAction<ApiBricksStep[]>> =>
    phase === 'before' ? setBeforeSteps : phase === 'after' ? setAfterSteps : setSteps;

  /**
   * 落点 → 真移动。同段时 moveAcross 返回的 src/dst 是同一个数组，只 set 一次；
   * 跨段时是两份新数组，分别写回各自的段。
   */
  const applyMove = (
    from: { phase: BrickPhase; index: number; key: string },
    target: { phase: BrickPhase; index: number }
  ) => {
    const srcList = listOf(from.phase);
    const dstList = listOf(target.phase);
    const out = moveAcross(srcList, dstList, target.index, from.key);
    if (out.src === out.dst) {
      setterOf(from.phase)(out.dst);
      return;
    }
    setterOf(from.phase)(out.src);
    setterOf(target.phase)(out.dst);
  };

  const beginDrag = (e: React.DragEvent, phase: BrickPhase, index: number) => {
    const key = listOf(phase)[index].key;
    setDragFrom({ phase, index, key });
    // 不设 dataTransfer 的话，部分平台会把拖动当成「没数据」直接取消
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', key);
  };

  /**
   * 行上的 dragover：按鼠标在行的上半 / 下半决定插到它前面还是后面。
   *
   * 这里必须 stopPropagation —— 段容器也挂了 dragover（负责空白处落点），
   * 不拦住的话冒泡上去会把行内算好的 index 覆盖成段尾，整行都变成「插到最后」。
   */
  const overRow = (e: React.DragEvent, phase: BrickPhase, index: number) => {
    if (!dragFrom) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = 'move';
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const after = e.clientY - rect.top > rect.height / 2;
    const next = { phase, index: index + (after ? 1 : 0) };
    // 同一个落点不重复 setState：dragover 每秒能来几十次，白重渲染会拖住拖动本身
    setDropTarget((prev) =>
      prev && prev.phase === next.phase && prev.index === next.index ? prev : next
    );
  };

  /** 段容器上的 dragover：接住段内空白 / 空段，落点算段尾 */
  const overSection = (e: React.DragEvent, phase: BrickPhase, count: number) => {
    if (!dragFrom) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    setDropTarget((prev) =>
      prev && prev.phase === phase && prev.index === count ? prev : { phase, index: count }
    );
  };

  /** 只有段容器接 drop：行上的 drop 会冒泡到这里，落点已经由 dragover 算好了 */
  const dropOnSection = (e: React.DragEvent) => {
    e.preventDefault();
    if (!dragFrom || !dropTarget) return;
    applyMove(dragFrom, dropTarget);
    setDragFrom(null);
    setDropTarget(null);
  };

  const endDrag = () => {
    setDragFrom(null);
    setDropTarget(null);
  };

  const clearAll = () => {
    setSteps([]);
    setBeforeSteps([]);
    setAfterSteps([]);
    setManual(null);
    setDraft(null);
    setError('');
    setLoadedFlowId('');
  };

  const doCopy = () => {
    if (!copyText) return;
    if (onCopy) onCopy(copyText);
  };

  /** v0.60：保存到文件（带 import 的完整文本交给调用方写盘） */
  const doSave = () => {
    if (!copyText) return;
    if (onSave) onSave(copyText);
  };

  const draftAction = draft ? actionById(draft.actionId) : null;
  /** 「从哪个响应」/「插入变量」只列**这一步之前**产生的变量 */
  const draftVars = draft
    ? collectVariables(steps, draft.editingIndex >= 0 ? draft.editingIndex : steps.length)
    : allVars;

  /**
   * 渲染一段步骤列表（v0.76.0）。
   *
   * 三段（前置 / 主体 / 后置）共用这一份渲染 —— 复制三遍的话，
   * 以后改一个按钮就要改三处，迟早漏一处。
   *
   * @param list   这一段自己的步骤数组
   * @param setter 对应的 setState
   * @param label  段标题
   * @param hint   段说明（空 = 不显示）
   */
  const renderStepList = (
    list: ApiBricksStep[],
    setter: React.Dispatch<React.SetStateAction<ApiBricksStep[]>>,
    label: string,
    hint: string,
    phaseOf: 'before' | 'main' | 'after'
  ) => {
    const move = (i: number, delta: number) => {
      const to = i + delta;
      if (to < 0 || to >= list.length) return;
      const next = list.slice();
      const [x] = next.splice(i, 1);
      next.splice(to, 0, x);
      setter(next);
    };
    const remove = (i: number) => {
      setter(list.filter((_, k) => k !== i));
    };
    /**
     * 插入指示线：画在第 i 行**前面**；i === list.length 时就是列表末尾的那条。
     * 线本身只有 2px 高 + 1px 外边距，塞进行之间不会把下面的内容挤得跳一下。
     */
    const lineAt = (i: number) =>
      dragFrom && dropTarget && dropTarget.phase === phaseOf && dropTarget.index === i ? (
        <div className="brick-drop-line" />
      ) : null;

    return (
      <div
        className={
          'codegen-source' + (dropTarget && dropTarget.phase === phaseOf ? ' brick-drop-zone' : '')
        }
        style={{ gap: 4 }}
        /*
         * 段容器只接 drop，不接 dragover：dragover 挂在「列表区」和「空态区」上。
         * 因为段标题那一行也在段容器里，如果 dragover 挂在这一层，
         * 光标从行上飘到标题（拖到一半手抖）就会把落点算成「段尾」，指示线跳到最后一条下面。
         * drop 留在这一层是为了「松手时落在段内任意位置都算数」，落点沿用上一次 dragover 算出来的。
         */
        onDrop={dropOnSection}
      >
        <div className="codegen-label" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <span>
            {label + '（' + list.length + '）'}
            {hint ? (
              <span className="muted" style={{ fontSize: 11, marginLeft: 6, fontWeight: 400 }}>
                {hint}
              </span>
            ) : null}
          </span>
          {/*
            点这里 = 把「往哪一段加」切到本段（v0.76.0）。
            为什么不做成「点积木时弹窗问加到哪」：那每次加步骤都要多一次点击，
            而绝大多数步骤是加到主体的。用「先选段、再点积木」更顺。
          */}
          <Button
            size="small"
            type={addPhase === phaseOf ? 'primary' : 'default'}
            onClick={() => setAddPhase(phaseOf)}
            title={addPhase === phaseOf ? '当前往这一段加步骤' : '点这里，之后点的积木会加到这一段'}
            style={{ fontSize: 11, height: 20, padding: '0 6px' }}
          >
            {addPhase === phaseOf ? '✓ 添加到这一段' : '+ 添加到此段'}
          </Button>
        </div>
        {list.length ? (
          <div
            style={{ flex: 1, overflowY: 'auto', minHeight: 0 }}
            onDragOver={(e) => overSection(e, phaseOf, list.length)}
          >
            {list.map((st, i) => (
              <React.Fragment key={st.key}>
                {lineAt(i)}
                <div
                  draggable
                  onDragStart={(e) => beginDrag(e, phaseOf, i)}
                  onDragOver={(e) => overRow(e, phaseOf, i)}
                  onDragEnd={endDrag}
                  onClick={() => openEdit(st, i, phaseOf)}
                  title="点击修改参数；按住可拖动排序"
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 4,
                    padding: '3px 4px',
                    borderRadius: 6,
                    cursor: 'grab',
                    opacity: dragFrom && dragFrom.key === st.key ? 0.45 : 1,
                    border: '1px solid transparent'
                  }}
                >
                  <span className="muted" style={{ fontSize: 11, width: 16 }}>
                    {i + 1}.
                  </span>
                  <span
                    style={{
                      flex: 1,
                      minWidth: 0,
                      fontSize: 12,
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap'
                    }}
                  >
                    {summarizeStep(st)}
                  </span>
                  <Button
                    size="small"
                    type="text"
                    icon={<ArrowUpOutlined />}
                    disabled={i === 0}
                    aria-label={'上移第 ' + (i + 1) + ' 步'}
                    title="上移"
                    onClick={(e) => {
                      e.stopPropagation();
                      move(i, -1);
                    }}
                  />
                  <Button
                    size="small"
                    type="text"
                    icon={<ArrowDownOutlined />}
                    disabled={i === list.length - 1}
                    aria-label={'下移第 ' + (i + 1) + ' 步'}
                    title="下移"
                    onClick={(e) => {
                      e.stopPropagation();
                      move(i, 1);
                    }}
                  />
                  <Button
                    size="small"
                    type="text"
                    danger
                    icon={<DeleteOutlined />}
                    aria-label={'删除第 ' + (i + 1) + ' 步'}
                    title="删除"
                    onClick={(e) => {
                      e.stopPropagation();
                      remove(i);
                    }}
                  />
                </div>
              </React.Fragment>
            ))}
            {lineAt(list.length)}
          </div>
        ) : (
          /* 空段也要能接住拖动（新用户第一次拖多半拖进一个空段） */
          <div style={{ flex: 1, minHeight: 0 }} onDragOver={(e) => overSection(e, phaseOf, 0)}>
            <Empty
              description="点左边积木加一步"
              image={Empty.PRESENTED_IMAGE_SIMPLE}
              style={{ marginTop: 12 }}
            />
          </div>
        )}
      </div>
    );
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8, flex: 1, minHeight: 0 }}>
      {/* ---------- 设置条：BaseUrl / 方法名 / 保存载入 ---------- */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <span className="muted">BaseUrl</span>
        <Input
          size="small"
          style={{ width: 260 }}
          value={baseUrl}
          placeholder={
            envBaseUrl
              ? '留空就跟随当前环境：' + envBaseUrl
              : 'http://localhost:8080（留空就写相对路径）'
          }
          allowClear
          onChange={(e) => {
            const v = e.target.value;
            /*
             * 清空 ≠ 手填一个地址（v0.81.2）：
             * 清空的人想要的是空白，这里立刻弹回环境地址就是在跟他抢输入框；
             * 但也不能因此永久停止跟随 —— 换环境时自动恢复（见上面的 effect）。
             */
            clearedRef.current = v === '';
            setBaseUrlTouched(true);
            setBaseUrl(v);
          }}
        />
        {/*
          当前环境（v0.81.0）：接口记录只存路径，代码里的 BASE 得靠环境拼出来。
          一键填进来 —— 但只在用户还没自己写过的时候才自动填，不覆盖手填。
        */}
        {envBaseUrl && baseUrl !== envBaseUrl ? (
          <Button
            size="small"
            type="link"
            onClick={() => {
              // 点它就是「重新接受环境地址」，把跟随状态也一并恢复
              clearedRef.current = false;
              autoBaseRef.current = envBaseUrl;
              setBaseUrl(envBaseUrl);
            }}
          >
            用当前环境
          </Button>
        ) : null}
        <span className="muted">方法名</span>
        <Input
          size="small"
          style={{ width: 180 }}
          value={testName}
          placeholder={lang === 'python' ? 'test_flow' : 'testFlow'}
          allowClear
          onChange={(e) => setTestName(e.target.value)}
        />
        {/*
          v0.65：可选包名（只有 Java 用得上；Python 是模块级函数，没有包的概念）。
          M5：受控模式下不出输入框，只留一行说明 —— 包名在上方工具条里统一填，
          两个框同屏的话用户没法知道哪个生效。
        */}
        {lang === 'java' ? (
          pkgControlled ? (
            <span className="muted" title="包名在上方的工具条里统一填写，这里只跟着它走">
              包名在上方统一填{packageName ? '：' + packageName : '（留空 = 不写 package 行）'}
            </span>
          ) : (
            <>
              <span className="muted">包名</span>
              <Input
                size="small"
                style={{ width: 150 }}
                value={packageNameState}
                placeholder="可选，如 com.test.api"
                allowClear
                onChange={(e) => setPackageNameState(e.target.value)}
              />
            </>
          )
        ) : null}
        {allVars.length ? (
          <Tag color="blue">
            {'可用变量 ' + allVars.length + ' 个：' + allVars.map((v) => v.name).join('、')}
          </Tag>
        ) : null}

        <Space size={6} style={{ marginLeft: 'auto' }}>
          <Button
            size="small"
            icon={<SaveOutlined />}
            disabled={!steps.length}
            title={steps.length ? '把当前步骤存成接口流程，下次直接载入' : '先拼两步再保存'}
            onClick={openSave}
          >
            保存为流程
          </Button>
          <Select
            size="small"
            style={{ width: 200 }}
            // 不设 value：这是「动作」下拉不是「状态」下拉，选完仍显示 placeholder
            value={undefined}
            disabled={!flowOptions.length}
            showSearch
            optionFilterProp="label"
            placeholder={flowOptions.length ? '载入流程' : '载入流程（还没有）'}
            options={flowOptions}
            onChange={(v) => (v ? loadFlow(String(v)) : undefined)}
          />
        </Space>
      </div>

      {/* ---------- 流程模板的结果一行（保存 / 载入之后） ---------- */}
      {flowHint ? (
        <div style={{ fontSize: 12 }}>
          <Tag color={flowWarn ? 'orange' : 'green'}>{flowHint}</Tag>
        </div>
      ) : null}

      {/* ---------- 三栏 ---------- */}
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: '200px minmax(220px, 340px) minmax(0, 1fr)',
          gap: 10,
          flex: 1,
          minHeight: 0
        }}
      >
        {/* 积木库 */}
        <div className="codegen-source" style={{ gap: 2 }}>
          <div className="codegen-label">积木库</div>
          {API_ACTION_CATEGORIES.map((cat) => {
            // 分类顺序由 API_ACTION_CATEGORIES 决定，动作只按 category 过滤
            const list = API_ACTIONS.filter((a) => a.category === cat.key);
            return (
              <div key={cat.key} style={{ marginBottom: 6 }}>
                <div style={{ fontSize: 12, fontWeight: 600, color: '#4a515f', margin: '4px 0' }}>
                  {cat.label}
                </div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                  {list.map((a: any) => (
                    <Button
                      key={a.id}
                      size="small"
                      icon={<PlusOutlined />}
                      title={a.desc}
                      onClick={() => openNew(a)}
                    >
                      {a.name}
                    </Button>
                  ))}
                </div>
              </div>
            );
          })}
        </div>

        {/*
          三段（v0.76.0）：前置 / 主体 / 后置。

          为什么分成三块而不是一个列表加标签：
            用户要一眼看出「哪些是准备工作、哪些是真正的用例、哪些是收尾」。
            混在一个列表里，前置和主体长得一模一样，很容易把断言写进前置里。

          ⚠️ 布局：这三段都在**第二栏内部**纵向排列，所以外面要包一层 flex column。
             直接平铺会让它们变成 grid 的三个格子（跑到第三栏去），
             实测就是「后置被挤到左下角、和积木库重叠」。
        */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, minHeight: 0, overflowY: 'auto' }}>
          {renderStepList(beforeSteps, setBeforeSteps, '前置（准备）', '登录 / 取 token / 造数据', 'before')}

          {renderStepList(steps, setSteps, '主体步骤', '', 'main')}

          {renderStepList(afterSteps, setAfterSteps, '后置（清理）', '删数据 / 登出', 'after')}

          <div style={{ display: 'flex', gap: 6 }}>
            <Button
              size="small"
              onClick={() => {
                setSteps([]);
                setBeforeSteps([]);
                setAfterSteps([]);
                setLoadedFlowId('');
              }}
              disabled={!steps.length && !beforeSteps.length && !afterSteps.length}
            >
              清空全部
            </Button>
          </div>
        </div>

        {/* 生成结果 */}
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            minHeight: 0,
            border: '1px solid var(--line-soft)',
            borderRadius: 8,
            overflow: 'hidden'
          }}
        >
          <div style={PANE_HEAD}>
            <span>{'生成结果（' + (lang === 'python' ? 'Python · pytest + requests' : 'Java · REST Assured') + '）'}</span>
            <span className="muted" style={{ fontSize: 11.5, fontWeight: 400 }}>
              {gen.variables.length + ' 个变量'}
            </span>
          </div>

          {gen.imports.length ? (
            <div
              style={{
                padding: '6px 10px',
                background: '#fbfcff',
                borderBottom: '1px solid var(--line-soft)'
              }}
            >
              <div style={{ fontSize: 11, color: '#8a90a2', marginBottom: 2 }}>
                {'需要的 import（' + gen.imports.length + '）：'}
              </div>
              <div className="mono" style={{ fontSize: 11.5, wordBreak: 'break-all', lineHeight: 1.6 }}>
                {gen.imports.join('\n')}
              </div>
            </div>
          ) : null}

          {gen.warnings.length ? (
            <div
              style={{
                padding: '6px 10px',
                background: '#fff8e6',
                borderBottom: '1px solid #ffe7ba'
              }}
            >
              {gen.warnings.map((w, i) => (
                <div key={i} style={{ fontSize: 12, color: 'var(--warning)', lineHeight: 1.6 }}>
                  {'⚠ ' + w}
                </div>
              ))}
            </div>
          ) : null}

          {editing || !CodeBlockLazy ? (
            <textarea
              className="mono"
              value={shown}
              spellCheck={false}
              onChange={(e) => setManual(e.target.value)}
              placeholder="拼好步骤后，方法体会实时出现在这里；也可以直接手改"
              style={{
                flex: 1,
                minHeight: 120,
                border: 'none',
                outline: 'none',
                resize: 'none',
                padding: '10px 12px',
                fontSize: 12.5,
                lineHeight: 1.7,
                background: 'var(--surface)',
                whiteSpace: 'pre'
              }}
            />
          ) : shown ? (
            <div style={{ flex: 1, minHeight: 120, overflow: 'auto', background: 'var(--surface)' }}>
              <CodeBlockLazy
                code={shown}
                lang={lang === 'python' ? 'python' : 'java'}
                copyable={false}
                maxHeight="none"
              />
            </div>
          ) : (
            <div className="muted" style={{ padding: '16px 12px', fontSize: 12.5 }}>
              拼好步骤后，方法体会实时出现在这里
            </div>
          )}

          {AiReviewPanelLazy && shown ? (
            <AiReviewPanelLazy
              variant="intent"
              code={shown}
              steps={steps.map(summarizeStep)}
              lang={lang}
              pageName=""
            />
          ) : null}

          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              padding: '6px 10px',
              borderTop: '1px solid var(--line-soft)',
              background: '#fafbfe'
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span className="muted" style={{ fontSize: 11.5 }}>
                {shown ? shown.split('\n').length + ' 行' : '还没有代码'}
              </span>
              {CodeBlockLazy && shown ? (
                <Button size="small" type="link" style={{ fontSize: 11.5 }} onClick={() => setEditing(!editing)}>
                  {editing ? '看高亮' : '编辑'}
                </Button>
              ) : null}
            </div>
            <Space size={6}>
              <Button size="small" type="primary" ghost icon={<SaveOutlined />} disabled={!copyText} onClick={doSave}>
                保存到文件
              </Button>
              <Button size="small" icon={<CopyOutlined />} disabled={!copyText} onClick={doCopy}>
                复制
              </Button>
              <Button
                size="small"
                icon={<ClearOutlined />}
                disabled={!steps.length && !shown}
                onClick={clearAll}
              >
                清空
              </Button>
            </Space>
          </div>
        </div>
      </div>

      {draft ? (
        <ApiActionParamModal
          open
          action={draftAction}
          params={draft.params}
          apis={apis}
          vars={draftVars}
          editing={draft.editingIndex >= 0}
          error={error}
          onChange={patchDraft}
          onCancel={() => {
            setDraft(null);
            setError('');
          }}
          onOk={confirmDraft}
        />
      ) : null}

      {saveOpen ? (
        <SaveApiFlowModal
          open
          name={flowName}
          note={flowNote}
          stepCount={steps.length}
          baseUrl={baseUrl}
          error={flowError}
          mode={saveTargetId ? 'update' : 'create'}
          targetName={apiSaveTargetName}
          onNameChange={setFlowName}
          onNoteChange={setFlowNote}
          onSaveAsNew={() => setSaveTargetId('')}
          onCancel={() => {
            setSaveOpen(false);
            setFlowError('');
          }}
          onOk={doSaveFlow}
        />
      ) : null}
    </div>
  );
}
