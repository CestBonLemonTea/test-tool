import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Button, Empty, Input, Radio, Select, Space, Switch, Tag, Tooltip } from 'antd';
import {
  PlusOutlined,
  ArrowUpOutlined,
  ArrowDownOutlined,
  DeleteOutlined,
  CopyOutlined,
  ClearOutlined,
  SaveOutlined,
  FolderOpenOutlined
} from '@ant-design/icons';
import { UI_ACTIONS, UI_ACTION_CATEGORIES, actionById } from '../../../shared/uiActions';
import { generateSteps, pomClassNameFromPage, wrapAsFile } from '../../../shared/uiStepGen';

/**
 * 统一的代码块组件（高亮 + 行号 + 折叠）。
 *
 * 用**受保护的 require** 而不是静态 import：几个套件（test-ui-bricks / test-bricks-save）
 * 用一个白名单 require 桩现场加载本文件，桩里没登记 `../CodeBlock`（它又依赖 api / msg），
 * 静态 import 会让那些套件在**载入阶段**就崩。真打包时 esbuild 不看 try/catch，照样打进去。
 * 桩环境拿不到组件时退回裸 `<pre>` —— 只影响测试，不影响用户看到的样子。
 */
let CodeBlockLazy: any = null;
try {
  CodeBlockLazy = require('../CodeBlock').default;
} catch (e) {
  CodeBlockLazy = null;
}

/**
 * 只读 AI「意图审查」面板（第一批只读 AI）：同 CodeBlockLazy，用受保护 require ——
 * 几个套件的 require 桩里没登记它，静态 import 会让它们在载入阶段崩。
 * 真打包时 esbuild 不看 try/catch，照样打进去。
 */
let AiReviewPanelLazy: any = null;
try {
  AiReviewPanelLazy = require('../ai/AiReviewPanel').default;
} catch (e) {
  AiReviewPanelLazy = null;
}
import {
  POM_MODE_OPTIONS,
  POM_MODE_HINTS,
  defaultFlowName,
  elementOptions,
  flowPom,
  flowRecordData,
  normalizePomMode,
  parseFlowSteps,
  stepDefaults,
  summarizeStep,
  toGeneratorSteps,
  type BricksStep,
  type PomMode
} from './brickHelpers';
import ActionParamModal from './ActionParamModal';
import ElementCountTip from './ElementCountTip';
import SaveFlowModal from './SaveFlowModal';

/**
 * 「积木式动作拼装」面板（三栏：积木库 / 已选步骤 / 生成结果）。
 *
 * ============================================================
 * 定位
 * ============================================================
 * 这里不是低代码平台，产物就是一段**真实可编辑的代码**：
 *   - 左边点积木 → 小面板填参数 → 中间多一步
 *   - 中间可拖动 / 上下移 / 删除
 *   - 右边 textarea 实时出方法体，可以直接改、直接复制进 IDEA
 *
 * 生成逻辑全在 shared/uiStepGen.js（纯函数），这里只负责状态和交互，
 * 所以「预览」和「真代码」不会各写一套。
 */
type Props = {
  /** 「页面元素」集合里的全部页面 */
  pages: any[];
  /** 当前选中的页面 id（和左侧页面对象类视图共用同一份状态） */
  pageId: string;
  onSelectPage: (id: string) => void;
  pageName: string;
  pageUrl: string;
  /** 工具条上的「类名」：填了就优先拿它推 POM 类名（和 POM 类生成的取名规则一致） */
  className?: string;
  /** 当前页面的元素（只有填了名字的行有效） */
  elements: any[];
  lang: 'java' | 'python';
  /** 复制走调用方的剪贴板（渲染进程的 api.copy），组件自己不做副作用 */
  onCopy?: (text: string) => void;
  /**
   * 保存到文件（v0.60）：传出去的是带 import 的完整文本，
   * 调用方负责弹目录选择 / 写盘 / toast —— 组件自己不碰 api。
   */
  onSave?: (text: string) => void;
  /** 「流程模板」集合的记录：工具条「载入流程」下拉从这里出 */
  flows?: any[];
  /**
   * v0.63：从「流程模板」编辑页点「去生成代码」跳过来时带的流程 id。
   * 面板挂载后自动载入这条流程（不用再去下拉里找一遍）。
   */
  openFlowId?: string;
  /**
   * v0.63：「选择已有类」的「选文件」动作。
   * 返回 { ok, className, source, message }；不传就不渲染那个按钮（测试里也不传）。
   */
  onPickClass?: () => Promise<any>;
  /**
   * 保存为流程：调用方负责写 flows 记录（组件不碰 api / toast，测试才好跑）。
   * 返回 false = 没存上，面板据此不关弹窗。
   */
  onSaveFlow?: (data: any, id?: string) => Promise<boolean> | boolean;
  /** 保存 / 载入的结果提示（调用方接 toast）；组件自己不做副作用 */
  onNotify?: (message: string, level?: 'success' | 'warning' | 'error') => void;
  /**
   * 「用本页生成的」：这个页面的 POM 类在**本次会话**里是否已经生成过。
   * 平台不存生成的代码，所以只能靠调用方记住「点过页面对象类的生成预览」。
   */
  pomReady?: boolean;
  /**
   * v0.76.4：把整条「设置条」（页面 / POM / 变量 / 流程保存）藏起来。
   *
   * 代码生成页把它做成「收起设置」：不折叠时设置条占掉小半屏，
   * 而选项定下来之后大部分时间只是在拼积木、看生成结果。
   *
   * 只跳过**渲染**，pomMode / pomClass / 失败截图这些 state 全在组件内部，
   * 重新展开时原样还在 —— 折叠不是「重置」。
   * 不传 = 保持老行为（设置条始终在），别的调用方一个字都不用改。
   */
  hideSettings?: boolean;
  /** 点「去生成页面对象类」：调用方切到 POM 视图并顺手生成 */
  onGoGeneratePom?: () => void;
  /**
   * M5：包名（**受控**）。
   *
   * 传了 = 以这个值为准：面板不再维护自己的包名 state、也不再渲染自己的输入框，
   *        由调用方（CodegenPage 的工具条）统一填 —— 否则同一个页面上会有两个包名框，
   *        用户在整份骨架那边填了 com.acme，切到积木还得再填一遍，漏填就回到
   *        「积木 import com.acme.pages.LoginPage、页面对象 package com.test.pages」。
   * 不传 = 保持老行为（内部 state + 自己的输入框），别的调用方一个字都不用改。
   *
   * 传的是**基包**（com.acme 这种）：子包 .pages 由 uiStepGen 的 pomPackageOf 叠，
   * 和页面对象文件里 `package …` 用的是同一个函数。
   */
  packageName?: string;
  /** 切走再切回来时恢复上次的步骤 / POM 配置（切换视图会卸载本面板） */
  initialState?: any;
  /** 每次步骤或 POM 配置变化都回报给调用方（配合 initialState 做跨视图保留） */
  onStateChange?: (state: {
    steps: BricksStep[];
    pomMode: PomMode;
    pomClass: string;
    pomVar: string;
  }) => void;
};

type Draft = {
  actionId: string;
  params: Record<string, any>;
  editingIndex: number;
  elementMode?: string;
  elementSelector?: string;
  key?: string;
};

/** 三栏里「结果」那一栏的头部样式 */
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

export default function BricksPanel(props: Props) {
  const {
    pages,
    pageId,
    onSelectPage,
    pageName,
    pageUrl,
    className,
    elements,
    lang,
    onCopy,
    onSave,
    flows,
    openFlowId,
    onPickClass,
    onSaveFlow,
    onNotify,
    pomReady,
    onGoGeneratePom,
    packageName: packageNameProp,
    initialState,
    onStateChange,
    hideSettings
  } = props;

  /**
   * 初始状态：默认空，但支持从 initialState 恢复。
   * 为什么要这个 —— 切到「页面对象类」再切回来会卸载本面板，
   * 用户辛苦拼的 5 步会当场消失（「去生成页面对象类」按钮正好会触发切换）。
   */
  const boot = initialState || {};

  const [steps, setSteps] = useState<BricksStep[]>(() =>
    Array.isArray(boot.steps) ? boot.steps : []
  );
  const [pomMode, setPomMode] = useState<PomMode>(() => normalizePomMode(boot.pomMode));
  /**
   * v0.76.2：失败自动截图。
   *
   * 默认关 —— 打开后方法体会被整段包进 try/catch，
   * 先前的产物是「一句一步」的平铺结构，默认改掉会让老流程的 diff 全线重排。
   */
  const [shotOnFail, setShotOnFail] = useState(false);
  /** 「用已有类」时用户填的类名（generated 模式的类名自动推，不落这里） */
  const [pomClass, setPomClass] = useState(() => String(boot.pomClass || ''));
  const [pomVar, setPomVar] = useState(() => String(boot.pomVar || ''));
  const [draft, setDraft] = useState<Draft | null>(null);
  const [error, setError] = useState('');
  const [dragIdx, setDragIdx] = useState(-1);
  /** null = 跟着生成器走；字符串 = 用户手改过（步骤一变就重置） */
  const [manual, setManual] = useState<string | null>(null);
  /**
   * v0.62：默认高亮块，点「编辑」切 textarea（和 POJO / 接口那些代码块保持一致）。
   * textarea 没有行号也没有高亮，同样是生成出来的代码，别处好看这里白底黑字。
   */
  const [editing, setEditing] = useState(false);
  /**
   * v0.65：可选包名。空 = 不写 package 行（用户自己粘进项目时补）。
   * 填了就会写在完整文件的第一行，粘进 IDE 直接能放对应目录。
   *
   * M5 追加：调用方传了 `packageName` prop 就进**受控模式** —— 这个内部 state 不参与
   * 计算（以 prop 为准），下面那个输入框也不再渲染，避免同屏两个框互相打架。
   */
  const [packageNameState, setPackageNameState] = useState('');
  /** 传了 prop（哪怕是空串）= 受控：值来自调用方 */
  const pkgControlled = packageNameProp !== undefined;
  /** 真正参与生成的包名：受控取 prop，否则取内部 state（老行为逐字不变） */
  const packageName = pkgControlled ? String(packageNameProp || '') : packageNameState;
  /**
   * v0.63：「选择已有类」点「选文件」后的结果提示。
   * ok = 从文件里读到了 class 声明；warn = 只用文件名推的（可能不准）；error = 读不了。
   */
  const [pickHint, setPickHint] = useState<{ tone: 'ok' | 'warn' | 'error'; text: string } | null>(null);
  /** 「保存为流程」弹窗 */
  const [saveOpen, setSaveOpen] = useState(false);
  const [flowName, setFlowName] = useState('');
  const [flowNote, setFlowNote] = useState('');
  const [flowError, setFlowError] = useState('');
  /** 保存 / 载入之后的一行结果（「已载入 5 步」/「关联页面已删除…」） */
  const [flowHint, setFlowHint] = useState('');
  /** hint 是警告还是成功（决定 Tag 颜色） */
  const [flowWarn, setFlowWarn] = useState(false);
  /**
   * v1.8.0：当前拼装内容来自哪条流程模板（载入 / 从流程模板页跳过来时记下）。
   * 有值 = 「保存」会更新这一条；空 = 新建。另存为新流程会清掉 saveTargetId。
   */
  const [loadedFlowId, setLoadedFlowId] = useState('');
  const [saveTargetId, setSaveTargetId] = useState('');

  /** 只认填了名字的元素：空行给出去会变成 `loginPage.()` */
  const elList = useMemo(
    () => (elements || []).filter((e) => e && String(e.name || '').trim()),
    [elements]
  );

  /** 「用本页生成的」自动类名：和 POM 类生成 / 生成器里用的是同一个函数 */
  const autoClass = pomClassNameFromPage(pageName, pageUrl, className);
  const effectiveClass = pomMode === 'existing' ? pomClass : autoClass;

  /**
   * 实时预览：步骤 / POM 模式 / 语言任意一项变了立刻重算。
   * 元素定位用「当前页面元素」的最新值（toGeneratorSteps 会覆盖步骤里的快照）。
   */
  const gen = useMemo(
    () =>
      generateSteps({
        steps: toGeneratorSteps(steps, elList),
        lang,
        pomMode,
        pomClass: effectiveClass,
        pomVar,
        pageName,
        pageUrl,
        className,
        packageName,
        shotOnFail
      } as any),
    [steps, elList, lang, pomMode, effectiveClass, pomVar, pageName, pageUrl, className, packageName, shotOnFail]
  );

  // 代码变了就把手改的内容交还给生成器（否则用户改一次，后面所有步骤都停在旧文本上）
  useEffect(() => {
    setManual(null);
  }, [gen.code]);

  const shown = manual === null ? gen.code : manual;
  /**
   * 交给 IDE 的文本（复制 / 保存到文件）—— v0.65 起是**完整文件**。
   *
   * 以前这里是 `gen.imports.join('\n') + '\n\n' + shown`：
   * imports 是裸全限定名（没有 import 关键字），shown 是一个孤立方法（没有 class），
   * 粘进 IDE 编译不过。用户就是这么撞上的。
   *
   * 手改过（manual !== null）就用手改的内容重新包一次，
   * 否则直接用生成器算好的 fileCode。
   */
  const copyText =
    manual === null
      ? gen.fileCode || shown
      : wrapAsFile({
          code: shown,
          imports: gen.imports,
          className: gen.testClassName,
          packageName,
          lang
        });


  /* ---------------- 流程模板：保存 / 载入 ---------------- */

  /** 「流程模板」集合里的记录（没传给就当空表，下拉显示「还没有」） */
  const flowList = Array.isArray(flows) ? flows : [];
  /**
   * v0.82.5：没有步骤的模板标「空」。
   *
   * 流程模板页可以「新建」一条只有名字的记录 —— 步骤和 POM 配置是积木区写的快照，
   * 手动建出来的那条载入后什么也不会发生（loadFlow 里会提示「没有能用的步骤」）。
   * 与其让人点一下才知道，不如在下拉里就写清楚。
   */
  const flowOptions = flowList.map((f: any) => {
    const d = (f && f.data) || {};
    const label = String(d.name || (f && f.title) || '').trim() || '(未命名流程)';
    const steps = parseFlowSteps(d.steps).length;
    const tail = !steps ? ' · 空（无步骤）' : d.pageName ? ' · ' + d.pageName : '';
    return { value: f.id, label: label + tail };
  });

  /** 弹窗里要说明「会更新哪一条」用的名字 */
  const saveTargetRec = saveTargetId ? flowList.find((f: any) => f && String(f.id) === saveTargetId) : null;
  const saveTargetName = saveTargetRec
    ? String((saveTargetRec.data && saveTargetRec.data.name) || saveTargetRec.title || '').trim()
    : '';

  const notify = (message: string, level?: 'success' | 'warning' | 'error') => {
    if (onNotify) onNotify(message, level);
  };

  /** 打开保存弹窗：名字先按「页面名 + 月日」填好，用户回车就能存 */
  const openSave = () => {
    const target = loadedFlowId ? flowList.find((f: any) => f && String(f.id) === loadedFlowId) : null;
    if (target) {
      const d = target.data || {};
      setFlowName(String(d.name || target.title || '').trim());
      setFlowNote(String(d.note || ''));
      setSaveTargetId(loadedFlowId);
    } else {
      setFlowName(defaultFlowName(pageName));
      setFlowNote('');
      setSaveTargetId('');
    }
    setFlowError('');
    setSaveOpen(true);
  };

  /** 保存：把当前步骤 + POM 配置交给调用方写 flows 记录 */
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
    const data = flowRecordData({
      name,
      note: flowNote,
      pageId,
      pageName,
      steps,
      pomMode,
      // 自动类名也存下来：流程模板列表 / 详情里能直接看到这套流程用的是哪个类
      pomClass: pomMode === 'existing' ? pomClass : pomMode === 'generated' ? autoClass : '',
      pomVar
    });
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

  /**
   * 载入流程：恢复步骤 + POM 配置 + 页面选择。
   *
   * 页面还在就自动选中（元素从页面来）；页面被删了只提示、不清空步骤 ——
   * 步骤里带着选元素时的定位快照，换个页面重选元素仍能接着用。
   */
  const loadFlow = (id: string) => {    const rec = flowList.find((f: any) => f && f.id === id);
    if (!rec) return;
    const data = rec.data || {};
    const restored = parseFlowSteps(data.steps);
    if (!restored.length) {
      setFlowWarn(true);
      setFlowHint('这条流程里没有能用的步骤（可能已被删干净）');
      return;
    }
    setLoadedFlowId(String(rec.id));
    setSteps(restored);
    setManual(null);
    setDraft(null);
    const pom = flowPom(data);
    setPomMode(pom.pomMode);
    setPomClass(pom.pomClass);
    setPomVar(pom.pomVar);

    const pid = String(data.pageId || '').trim();
    const hit = pid ? pages.find((p: any) => p && p.id === pid) : null;
    const name = String(data.name || (rec && rec.title) || '').trim();
    if (hit) {
      if (pid !== pageId) onSelectPage(pid);
      setFlowWarn(false);
      setFlowHint('已载入「' + name + '」：' + restored.length + ' 步');
      notify('已载入流程「' + name + '」（' + restored.length + ' 步）', 'success');
    } else {
      setFlowWarn(true);
      setFlowHint('已载入「' + name + '」，但关联页面已删除，元素需要重选');
      notify('关联页面已删除，元素需要重选', 'warning');
    }
  };

  // 步骤 / POM 配置变了就回报（调用方用它做跨视图保留）
  useEffect(() => {
    if (onStateChange) onStateChange({ steps, pomMode, pomClass, pomVar });
  }, [steps, pomMode, pomClass, pomVar]);

  /**
   * v0.63：从「流程模板」跳过来时自动载入那一条。
   *
   * 只在第一次成功载入后停止（appliedRef）：用户随后手动载入别的流程、
   * 或者自己改步骤，都不该被这个 effect 又拉回原来那条。
   * flows 是异步来的，所以依赖里带上它 —— 第一次渲染时可能还没数据。
   */
  const appliedOpenFlow = useRef(false);
  useEffect(() => {
    if (appliedOpenFlow.current || !openFlowId) return;
    const rec = flowList.find((f: any) => f && String(f.id) === String(openFlowId));
    if (!rec) return; // 流程列表还没加载完，等下一次
    appliedOpenFlow.current = true;
    loadFlow(String(openFlowId));
  }, [openFlowId, flowList]);

  /* ---------------- 步骤增删改移 ---------------- */
  const openNew = (action: any) => {
    setDraft({
      actionId: action.id,
      params: stepDefaults(action),
      editingIndex: -1
    });
    setError('');
  };

  const openEdit = (step: BricksStep, index: number) => {
    setDraft({
      actionId: step.actionId,
      params: Object.assign({}, step.params),
      editingIndex: index,
      elementMode: step.elementMode,
      elementSelector: step.elementSelector,
      key: step.key
    });
    setError('');
  };

  const patchDraft = (key: string, value: any, element?: any) => {
    setDraft((d) => {
      if (!d) return d;
      const next: Draft = Object.assign({}, d, {
        params: Object.assign({}, d.params, { [key]: value })
      });
      if (element) {
        next.elementMode = element.mode || 'css';
        next.elementSelector = element.selector || '';
      }
      return next;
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
    const step: BricksStep = {
      key:
        draft.key ||
        's' + new Date().getTime().toString(36) + Math.random().toString(36).slice(2, 6),
      actionId: draft.actionId,
      params: Object.assign({}, draft.params),
      elementMode: draft.elementMode,
      elementSelector: draft.elementSelector
    };
    setSteps((prev) =>
      draft.editingIndex >= 0
        ? prev.map((s, i) => (i === draft.editingIndex ? step : s))
        : prev.concat([step])
    );
    setDraft(null);
    setError('');
  };

  const removeStep = (index: number) => {
    setSteps((prev) => prev.filter((_, i) => i !== index));
  };

  const moveStep = (index: number, delta: number) => {
    setSteps((prev) => {
      const j = index + delta;
      if (j < 0 || j >= prev.length) return prev;
      const next = prev.slice();
      const tmp = next[index];
      next[index] = next[j];
      next[j] = tmp;
      return next;
    });
  };

  /** 拖拽换位：从 from 挪到 to（HTML5 原生拖放，不引第三方库） */
  const dropAt = (from: number, to: number) => {
    if (from === to || from < 0 || to < 0) return;
    setSteps((prev) => {
      if (from >= prev.length || to >= prev.length) return prev;
      const next = prev.slice();
      const moved = next.splice(from, 1)[0];
      next.splice(to, 0, moved);
      return next;
    });
  };

  const clearAll = () => {
    setSteps([]);
    setManual(null);
    setDraft(null);
    setError('');
    setLoadedFlowId('');
  };

  const doCopy = () => {
    if (!copyText) return;
    if (onCopy) onCopy(copyText);
  };

  /**
   * v0.60：「保存到文件」。
   * 以前积木视图只有「复制」——用户拼完还要自己新建文件粘进去，等于白拼。
   * 传出去的是**带 import 的完整文本**（和复制一样），落盘后就是一个能编译的文件。
   */
  const doSave = () => {
    if (!copyText) return;
    if (onSave) onSave(copyText);
  };

  const draftAction = draft ? actionById(draft.actionId) : null;
  const pomModeLabel =
    (POM_MODE_OPTIONS.find((m) => m.value === pomMode) || { label: '不使用' }).label;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8, flex: 1, minHeight: 0 }}>
      {/* ---------- 设置条：页面 / POM / 变量 ----------
          v0.76.4：调用方可以要求把整条藏起来（代码生成页的「收起设置」）。 */}
      {hideSettings ? null : (
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <span className="muted">页面</span>
        <Select
          size="small"
          style={{ width: 240 }}
          value={pageId || undefined}
          onChange={(v) => onSelectPage(v ? String(v) : '')}
          allowClear
          showSearch
          optionFilterProp="label"
          placeholder={pages.length ? '选一个页面（元素从这来）' : '还没有页面（去「页面元素」新增）'}
          options={pages.map((p) => ({
            value: p.id,
            label: `${(p.data && p.data.name) || ''} · ${(p.data && p.data.url) || ''}`
          }))}
        />
        {pageId ? (
          /*
           * 「（N 个元素）」上给 hover 提示：每行一个元素（名称 · 定位方式）。
           * 光看数字不知道是哪几个，得回头翻「页面元素」页 —— 用户明确提过这个痛点。
           * 元素为空时 ElementCountTip 不包 Tooltip（空提示框更让人困惑）。
           */
          <ElementCountTip elements={elList}>
            <Tag color="blue">{elList.length + ' 个元素'}</Tag>
          </ElementCountTip>
        ) : (
          <span className="muted" style={{ fontSize: 12 }}>
            先选页面，元素下拉才有内容
          </span>
        )}

        <span className="muted" style={{ marginLeft: 6 }}>
          POM
        </span>
        <Tooltip title={POM_MODE_HINTS[pomMode] || ''}>
          <Radio.Group
            size="small"
            optionType="button"
            buttonStyle="solid"
            value={pomMode}
            options={POM_MODE_OPTIONS}
            onChange={(e) => setPomMode(e.target.value)}
          />
        </Tooltip>
        {/*
          v0.76.2：失败自动截图。
          为什么放工具栏而不是「更多设置」里 —— 它是产物形态的开关（平铺 vs try/catch 包裹），
          勾没勾决定整段代码长什么样，藏在二级弹窗里会让人对着两种结构疑惑。
        */}
        <Tooltip title="方法体包 try/catch：用例失败时先截图到 target/screenshots/ 再往上抛">
          <span style={{ marginLeft: 2, display: 'inline-flex', alignItems: 'center', gap: 4 }}>
            <Switch size="small" checked={shotOnFail} onChange={setShotOnFail} />
            <span className="muted" style={{ fontSize: 12 }}>
              失败截图
            </span>
          </span>
        </Tooltip>
        {pomMode === 'generated' ? (
          <Tag color="geekblue">{'自动类名：' + autoClass}</Tag>
        ) : null}
        {pomMode === 'existing' ? (
          <>
            <Input
              size="small"
              style={{ width: 200 }}
              value={pomClass}
              onChange={(e) => setPomClass(e.target.value)}
              placeholder="已有页面对象类名，如 MyLoginPage"
              allowClear
            />
            {/*
              v0.63：光靠手打类名，打错了要等生成出来才发现（生成器不知道你项目里有什么类）。
              选文件 → 从文件里读出真实的 `class X` 填进来，顺手确认「这个类真的存在」。
            */}
            {onPickClass ? (
              <Button
                size="small"
                icon={<FolderOpenOutlined />}
                onClick={async () => {
                  try {
                    const res = await onPickClass();
                    if (!res || !res.ok) {
                      if (res && res.canceled) return;
                      setPickHint({ tone: 'error', text: String((res && res.message) || '没读到类名') });
                      return;
                    }
                    if (res.className) setPomClass(res.className);
                    setPickHint({
                      tone: res.source === 'declared' ? 'ok' : 'warn',
                      text: String(res.message || '')
                    });
                  } catch (e: any) {
                    setPickHint({ tone: 'error', text: String((e && e.message) || e) });
                  }
                }}
              >
                选文件
              </Button>
            ) : null}
            {pickHint ? (
              <span
                style={{
                  fontSize: 11.5,
                  color: pickHint.tone === 'ok' ? 'var(--success-text)' : pickHint.tone === 'warn' ? 'var(--warning)' : 'var(--danger)'
                }}
              >
                {pickHint.text}
              </span>
            ) : null}
          </>
        ) : null}
        {pomMode !== 'none' ? (
          <>
            <span className="muted">变量</span>
            <Input
              size="small"
              style={{ width: 130 }}
              value={pomVar}
              onChange={(e) => setPomVar(e.target.value)}
              placeholder={lang === 'python' ? 'login_page' : 'loginPage'}
              allowClear
            />
          </>
        ) : null}

        {/*
          v0.65：可选包名。
          空着 = 生成的文件不写 package 行（用户自己粘进项目时补）；
          填了 = 写在文件第一行，复制/保存出去就是能直接放到对应目录的完整文件。
          Java 用点分包名，Python 不用（所以 Python 下不显示）。

          M5：受控模式下**不出输入框**，只留一行「在上方统一填」的说明 ——
          调用方（CodegenPage）那侧有一个同名的框，两个框同时出现用户就没法知道哪个生效。
          非受控（别的调用方、老用法）仍然是这个框，行为一点没变。
        */}
        {lang === 'java' ? (
          pkgControlled ? (
            <span className="muted" title="包名在上方的工具条里统一填写，这里只跟着它走">
              包名在上方统一填{packageName ? '：' + packageName : '（留空 = 用默认包）'}
            </span>
          ) : (
            <>
              <span className="muted">包名</span>
              <Input
                size="small"
                style={{ width: 150 }}
                value={packageNameState}
                onChange={(e) => setPackageNameState(e.target.value)}
                placeholder="可选，如 com.test.test"
                allowClear
              />
            </>
          )
        ) : null}

        {/* 「流程模板」：保存 / 载入。放在工具条最右边，拼完随手存 */}
        <Space size={6} style={{ marginLeft: 'auto' }}>
          <Button
            size="small"
            icon={<SaveOutlined />}
            disabled={!steps.length}
            title={steps.length ? '把当前步骤存成流程模板，下次直接载入' : '先拼两步再保存'}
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
      )}

      {/* ---------- 「用本页生成的」：产物在哪 / 先做什么 ---------- */}
      {pomMode === 'generated' ? (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            flexWrap: 'wrap',
            padding: '6px 10px',
            borderRadius: 8,
            background: pomReady ? '#f6ffed' : 'var(--warning-soft)',
            border: '1px solid ' + (pomReady ? '#b7eb8f' : '#ffe58f')
          }}
        >
          <span style={{ fontSize: 12.5, color: pomReady ? '#237804' : '#ad6800' }}>
            {(pomReady ? '✅ 类名 ' : '⚠ 类名 ') +
              autoClass +
              (pomReady ? ' 已生成过（存到你的项目里了）' : ' 还没生成')}
          </span>
          {pomReady ? (
            <Button
              size="small"
              type="link"
              style={{ padding: 0 }}
              onClick={() => (onGoGeneratePom ? onGoGeneratePom() : undefined)}
            >
              先看页面对象类 →
            </Button>
          ) : (
            <Button
              size="small"
              type="primary"
              ghost
              onClick={() => (onGoGeneratePom ? onGoGeneratePom() : undefined)}
            >
              去生成页面对象类 →
            </Button>
          )}
          <span className="muted" style={{ fontSize: 11.5, width: '100%', lineHeight: 1.7 }}>
            {'① 先在「页面对象类」生成 POM 类（存到你的项目里）　② 再回来用积木拼方法体 —— 方法体里只调用这个类，不会自动建文件'}
          </span>
        </div>
      ) : null}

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
          gridTemplateColumns: '200px minmax(220px, 320px) minmax(0, 1fr)',
          gap: 10,
          flex: 1,
          minHeight: 0
        }}
      >
        {/* 积木库 */}
        <div className="codegen-source" style={{ gap: 2 }}>
          <div className="codegen-label">积木库</div>
          {UI_ACTION_CATEGORIES.map((cat) => {
            // 分类顺序由 UI_ACTION_CATEGORIES 决定，动作只按 category 过滤
            const list = UI_ACTIONS.filter((a) => a.category === cat.key);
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

        {/* 已选步骤 */}
        <div className="codegen-source" style={{ gap: 4 }}>
          <div className="codegen-label">{'已选步骤（' + steps.length + '）'}</div>
          {steps.length ? (
            <div style={{ flex: 1, overflowY: 'auto', minHeight: 0 }}>
              {steps.map((s, i) => (
                <div
                  key={s.key}
                  draggable
                  onDragStart={() => setDragIdx(i)}
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={() => {
                    dropAt(dragIdx, i);
                    setDragIdx(-1);
                  }}
                  onClick={() => openEdit(s, i)}
                  title="点击修改参数；按住可拖动排序"
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 4,
                    padding: '3px 4px',
                    borderRadius: 6,
                    cursor: 'pointer',
                    background: dragIdx === i ? '#eef4ff' : 'transparent',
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
                    {summarizeStep(s)}
                  </span>
                  {/*
                    整行是「点开修改 / 拖动排序」的容器，里面的三个图标按钮必须各自有名字：
                    读屏只念「按钮」的话，一二三步的上下移完全分不出来。
                    title 只是鼠标悬停提示，键盘和触屏看不到，所以两个都给，名字里带上第几步。
                  */}
                  <Button
                    size="small"
                    type="text"
                    icon={<ArrowUpOutlined />}
                    disabled={i === 0}
                    aria-label={'上移第 ' + (i + 1) + ' 步'}
                    title="上移"
                    onClick={(e) => {
                      e.stopPropagation();
                      moveStep(i, -1);
                    }}
                  />
                  <Button
                    size="small"
                    type="text"
                    icon={<ArrowDownOutlined />}
                    disabled={i === steps.length - 1}
                    aria-label={'下移第 ' + (i + 1) + ' 步'}
                    title="下移"
                    onClick={(e) => {
                      e.stopPropagation();
                      moveStep(i, 1);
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
                      removeStep(i);
                    }}
                  />
                </div>
              ))}
            </div>
          ) : (
            <Empty
              description="点左边积木加一步"
              image={Empty.PRESENTED_IMAGE_SIMPLE}
              style={{ marginTop: 24 }}
            />
          )}
          <Button size="small" onClick={clearAll} disabled={!steps.length}>
            清空
          </Button>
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
            <span>{'生成结果（' + (lang === 'python' ? 'Python' : 'Java') + '）'}</span>
            <span className="muted" style={{ fontSize: 11.5, fontWeight: 400 }}>
              {pomModeLabel}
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
                /* 体检：这里才是真正有 steps 的生成路径 —— 「步数对不上」那条规则靠它 */
                lint
                lintCtx={{ steps, pomMode, pageName }}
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
              pageName={pageName}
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
              {/* 高亮块是只读的：想手改就切到 textarea，改完再切回来 */}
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
        <ActionParamModal
          open
          action={draftAction}
          params={draft.params}
          elements={elList}
          pageId={pageId}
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
        <SaveFlowModal
          open
          name={flowName}
          note={flowNote}
          stepCount={steps.length}
          error={flowError}
          mode={saveTargetId ? 'update' : 'create'}
          targetName={saveTargetName}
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
