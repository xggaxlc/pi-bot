// 浏览器扩展的纯逻辑·交互部分（无 DOM / chrome.* 依赖）：滚动判定、等待收敛、批量步骤
// （browser_act）校验与摘要、错误分类。由原 lib/logic.js 拆出（行为零变化），合并进同一份
// globalThis.BrowserExtLogic；加载顺序见 sw.js / manifest.json。
(function (global) {
  'use strict';

  // 目标矩形是否已完整落在视口内（容忍 1px 误差）；零尺寸/非法入参视为无需滚动。
  function needsScrollIntoView(rect, viewport) {
    if (!rect || !viewport) return false;
    const width = Number(viewport.width) || 0;
    const height = Number(viewport.height) || 0;
    if (!(width > 0 && height > 0)) return false;
    const left = Number(rect.left);
    const top = Number(rect.top);
    const right = rect.right != null ? Number(rect.right) : left + Number(rect.width);
    const bottom = rect.bottom != null ? Number(rect.bottom) : top + Number(rect.height);
    if (![left, top, right, bottom].every(Number.isFinite)) return false;
    if (!(right > left && bottom > top)) return false;
    const EPS = 1;
    return left < -EPS || top < -EPS || right > width + EPS || bottom > height + EPS;
  }

  // 文件控件是否被藏起来（display:none / visibility 隐藏 / opacity 0 / 零尺寸，任一命中即隐藏）。
  function fileInputHiddenState(raw) {
    const r = raw || {};
    const w = Number(r.width);
    const h = Number(r.height);
    return (
      r.display === 'none' ||
      r.visibility === 'hidden' ||
      r.visibility === 'collapse' ||
      Number(r.opacity) === 0 ||
      !(w > 0) ||
      !(h > 0)
    );
  }

  // ------------------------------------------------------------------ 等待收敛（browser_wait）

  // 四种等待条件；判定全部在这里做（纯函数），页面侧只负责「采样」事实，SW 只负责切片轮询。
  const WAIT_CONDITIONS = ['load', 'networkIdle', 'domSettled', 'elementReady'];
  const WAIT_TIMEOUT_DEFAULT_MS = 5000;
  const WAIT_TIMEOUT_MAX_MS = 30000;
  // 静默窗口默认值：网络空闲 500ms（够挡住「请求 A 结束、请求 B 才开始」的间隙），DOM 稳定 150ms。
  const WAIT_QUIET_DEFAULT_MS = { networkIdle: 500, domSettled: 150 };

  function normalizeWaitCondition(value) {
    const raw = String(value == null ? '' : value).trim();
    return WAIT_CONDITIONS.includes(raw) ? raw : null;
  }

  function clampWaitTimeout(ms) {
    if (typeof ms !== 'number' || !Number.isFinite(ms)) return WAIT_TIMEOUT_DEFAULT_MS;
    return Math.min(WAIT_TIMEOUT_MAX_MS, Math.max(200, Math.floor(ms)));
  }

  // idleMs 只对 networkIdle / domSettled 有意义；没给或非法时用该条件的默认静默窗口。
  function waitQuietMs(condition, ms) {
    // load / elementReady 没有「静默窗口」这个概念：给 0，别把 idleMs 混进去。
    const fallback = WAIT_QUIET_DEFAULT_MS[condition] || 0;
    if (!fallback) return 0;
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return fallback;
    return Math.min(10000, Math.floor(ms));
  }

  function normalizeNameForMatch(value) {
    return String(value == null ? '' : value).replace(/\s+/g, ' ').trim().toLowerCase();
  }

  // 元素就绪判定（纯函数）：页面侧只报事实（存在/可见/禁用/中心点被谁挡住），这里给结论和原因。
  function elementReadyVerdict(facts) {
    const f = facts && typeof facts === 'object' ? facts : {};
    const reasons = [];
    if (f.found !== true) reasons.push('missing');
    else {
      if (f.visible !== true) reasons.push('hidden');
      if (f.disabled === true) reasons.push('disabled');
      if (f.centerInViewport !== true) reasons.push('out_of_view');
      if (f.covered === true) reasons.push('covered');
    }
    return { ready: reasons.length === 0, reasons, coveredBy: String(f.coveredBy || '') };
  }

  const ELEMENT_BLOCK_TEXT = {
    missing: '元素已不在页面上',
    hidden: '元素不可见（尺寸为 0 或被样式隐藏）',
    disabled: '元素处于禁用状态',
    out_of_view: '元素中心点不在可视区域内',
    covered: '元素中心点被其他元素盖住',
  };

  // 把「哪一项不满足」翻成一句人话；给 browser_wait 的超时回执与 browser_act 的失败原因共用。
  function describeElementBlock(verdict) {
    const v = verdict && typeof verdict === 'object' ? verdict : {};
    const parts = (Array.isArray(v.reasons) ? v.reasons : []).map((r) => ELEMENT_BLOCK_TEXT[r] || String(r));
    if (v.coveredBy) parts.push(`挡住它的是 ${v.coveredBy}`);
    return parts.join('；');
  }

  function shortUrlForNote(url) {
    const raw = String(url == null ? '' : url);
    if (!raw) return '';
    try {
      const u = new URL(raw);
      const path = `${u.pathname || '/'}${u.search || ''}`;
      return path.length > 60 ? `${path.slice(0, 60)}…` : path;
    } catch {
      return raw.length > 60 ? `${raw.slice(0, 60)}…` : raw;
    }
  }

  // 超时时必须说清「现在是什么状态」，不能只说超时（这是这条 wait 的核心要求）。
  function describeWaitState(condition, sample) {
    const s = sample && typeof sample === 'object' ? sample : {};
    if (condition === 'load') {
      return `页面还没加载完（当前 readyState=${String(s.readyState || 'unknown')}）`;
    }
    if (condition === 'networkIdle') {
      const inflight = Number(s.inflight) || 0;
      const pending = Array.isArray(s.pending) ? s.pending : [];
      if (inflight > 0) {
        const list = pending
          .slice(0, 3)
          .map((p) => {
            const url = shortUrlForNote(p && p.url);
            const age = Math.round(Number(p && p.ageMs) || 0);
            return `${url || '请求'}（已 ${age}ms）`;
          })
          .join('、');
        return `还有 ${inflight} 个请求没结束${list ? `：${list}${inflight > 3 ? ' 等' : ''}` : ''}`;
      }
      return `没有在飞请求，但静默时间只有 ${Math.round(Number(s.quietMs) || 0)}ms（阈值 ${Number(s.idleMs) || 0}ms）`;
    }
    if (condition === 'domSettled') {
      return `页面还在变：最后一次 DOM 变更在 ${Math.round(Number(s.quietMs) || 0)}ms 前（静默阈值 ${Number(s.idleMs) || 0}ms）`;
    }
    if (condition === 'elementReady') {
      const facts = s.facts && typeof s.facts === 'object' ? s.facts : s;
      const verdict = elementReadyVerdict(facts);
      const name = facts.name ? `「${String(facts.name).slice(0, 40)}」` : '';
      return `元素${name}还不能用：${describeElementBlock(verdict) || '未知原因'}`;
    }
    return '未知条件';
  }

  // 单次采样的判定：done=true 表示这次等待可以带着 reason 返回了。
  function waitVerdict(condition, sample, opts) {
    const s = sample && typeof sample === 'object' ? sample : {};
    const idleMs = Number(opts && opts.idleMs) || 0;
    if (condition === 'load') {
      if (s.readyState === 'complete') return { done: true, reason: 'load', detail: '' };
      return { done: false, reason: 'pending', detail: describeWaitState('load', s) };
    }
    if (condition === 'networkIdle') {
      // 页面没有请求计数（扩展装好前的旧页面 / 注入失败）时不假装精确：如实带回 available=false。
      if (s.available === false) {
        return { done: true, reason: 'idle', detail: '该页面没有请求计数，按「没有在飞请求」处理' };
      }
      const inflight = Number(s.inflight) || 0;
      const quietMs = Number(s.quietMs) || 0;
      if (inflight === 0 && quietMs >= idleMs) return { done: true, reason: 'idle', detail: '' };
      return { done: false, reason: 'pending', detail: describeWaitState('networkIdle', { ...s, idleMs }) };
    }
    if (condition === 'domSettled') {
      const quietMs = Number(s.quietMs) || 0;
      if (quietMs >= idleMs) return { done: true, reason: 'settled', detail: '' };
      return { done: false, reason: 'pending', detail: describeWaitState('domSettled', { ...s, idleMs }) };
    }
    if (condition === 'elementReady') {
      // 兼容两种形状：页面侧直接回事实（SW 传 sample），单测/旧调用用 { facts } 包一层。
      const verdict = elementReadyVerdict(s.facts && typeof s.facts === 'object' ? s.facts : s);
      if (verdict.ready) return { done: true, reason: 'ready', detail: '' };
      return { done: false, reason: 'pending', detail: describeWaitState('elementReady', { ...s, verdict }) };
    }
    return { done: false, reason: 'pending', detail: '未知条件' };
  }

  // ------------------------------------------------------------------ 批量操作（browser_act）

  const ACT_ACTIONS = ['click', 'fill', 'select', 'press', 'hover', 'scroll', 'wait'];
  const ACT_MAX_STEPS = 20;

  // 批量步骤校验（纯函数）：错误信息要能直接念给模型听——第几步、什么动作、缺什么。
  function normalizeActSteps(steps) {
    if (!Array.isArray(steps) || steps.length === 0) {
      return { ok: false, code: 'missing_steps', message: 'steps 不能为空：至少 1 步（最多 20 步）。' };
    }
    if (steps.length > ACT_MAX_STEPS) {
      return {
        ok: false,
        code: 'too_many_steps',
        message: `一次最多 ${ACT_MAX_STEPS} 步，收到 ${steps.length} 步：请拆成多次 browser_act。`,
      };
    }
    const out = [];
    for (let i = 0; i < steps.length; i += 1) {
      const raw = steps[i];
      const step = raw && typeof raw === 'object' ? raw : {};
      const action = String(step.action || '').trim();
      const at = `第 ${i + 1} 步`;
      if (!ACT_ACTIONS.includes(action)) {
        return {
          ok: false,
          code: 'bad_step',
          index: i + 1,
          message: `${at} action 不支持「${action || '空'}」：只能是 ${ACT_ACTIONS.join(' / ')}。`,
        };
      }
      const uid = typeof step.uid === 'string' ? step.uid.trim() : '';
      if ((action === 'click' || action === 'fill' || action === 'hover') && !uid) {
        return { ok: false, code: 'bad_step', index: i + 1, message: `${at}（${action}）缺 uid：先取快照拿 uid 再操作。` };
      }
      if (action === 'fill' && typeof step.text !== 'string') {
        return { ok: false, code: 'bad_step', index: i + 1, message: `${at}（fill）缺 text：要填的文本必须是字符串。` };
      }
      if (action === 'select') {
        if (!uid) return { ok: false, code: 'bad_step', index: i + 1, message: `${at}（select）缺 uid：先取快照拿 uid 再选。` };
        const hasLabel = typeof step.label === 'string' && step.label.trim() !== '';
        const hasValue = typeof step.value === 'string' && step.value.trim() !== '';
        const hasIndex = Number.isInteger(step.index) && step.index >= 0;
        if (!hasLabel && !hasValue && !hasIndex) {
          return { ok: false, code: 'bad_step', index: i + 1, message: `${at}（select）需要 label / value / index 之一。` };
        }
      }
      if (action === 'press' && !String(step.key || '').trim()) {
        return { ok: false, code: 'bad_step', index: i + 1, message: `${at}（press）缺 key：例如 Enter / Tab / Escape。` };
      }
      if (action === 'scroll' && !uid && !String(step.direction || '').trim()) {
        return { ok: false, code: 'bad_step', index: i + 1, message: `${at}（scroll）需要 uid 或 direction（up/down）。` };
      }
      if (action === 'wait') {
        const condition = normalizeWaitCondition(step.condition);
        if (!condition) {
          return {
            ok: false,
            code: 'bad_step',
            index: i + 1,
            message: `${at}（wait）condition 只能是 load / networkIdle / domSettled / elementReady。`,
          };
        }
        if (condition === 'elementReady' && !uid) {
          return { ok: false, code: 'bad_step', index: i + 1, message: `${at}（wait/elementReady）需要 uid。` };
        }
      }
      out.push({ ...step, action, uid });
    }
    return { ok: true, steps: out };
  }

  // 每一步的一行回执（纯函数）：成功给「做了什么 + 关键回读」，失败由调用方拼。
  function actStepSummary(action, result) {
    const r = result && typeof result === 'object' ? result : {};
    const notes = [];
    if (r.reanchored === true) notes.push('已按名称重新定位');
    const withNotes = (base) => `${base}${notes.length ? `（${notes.join('；')}）` : ''}`;
    if (action === 'click') {
      if (r.blocked === true) {
        const uid = String(r.uid || '');
        const uploadUid = r.capturedInput === true && typeof r.uploadUid === 'string' && r.uploadUid ? r.uploadUid : '';
        return uploadUid
          ? `未点击 ${uid}：是文件选择口（已捕获控件 uid=${uploadUid}），改用 browser_upload`
          : `未点击 ${uid}：是文件选择口，改用 browser_upload`;
      }
      const changed = r.changed && typeof r.changed === 'object' ? r.changed : {};
      // 一条括号里说清：重锚 + 结果（导航 / 文本变化 / 没变化），不要堆两对括号。
      const parts = [];
      if (r.reanchored === true) parts.push('已按名称重新定位');
      if (changed.urlChanged === true) parts.push(`页面已导航到 ${shortUrlForNote(changed.urlAfter) || '新地址'}`);
      else parts.push(changed.textChanged === true ? '可见文本有变化' : '未检测到变化');
      return `已点击 ${String(r.uid || '')}（${parts.join('；')}）`;
    }
    if (action === 'fill') {
      if (r.skipped === true) return withNotes(`已跳过 ${String(r.uid || '')}（敏感字段，未填写，提交时该字段会为空）`);
      const uid = String(r.uid || '');
      const name = String(r.name || '');
      return withNotes(`已填写 ${uid}${name ? `「${name}」` : ''}（${Number(r.valueLength) || 0} 字符）`);
    }
    if (action === 'select') {
      const label = r.selected && typeof r.selected === 'object' ? String(r.selected.label || r.selected.value || '') : '';
      if (r.committed !== true) return withNotes(`已高亮「${label}」但未提交`);
      return withNotes(`已选中「${label}」`);
    }
    if (action === 'press') return withNotes(`已按下 ${String(r.key || '')}`);
    if (action === 'hover') return withNotes(`已悬停 ${String(r.uid || '')}`);
    if (action === 'scroll') return withNotes(String(r.message || '已滚动'));
    if (action === 'wait') {
      return withNotes(`等待结束：${String(r.condition || '')}（${Number(r.elapsedMs) || 0}ms，${String(r.reason || '')}）`);
    }
    return withNotes('已完成');
  }

  // ------------------------------------------------------------------ 错误分类（click/fill/select/act 统一）

  const BROWSER_ERROR_CLASSES = ['covered', 'not_committed', 'timeout', 'navigated', 'stale_uid', 'fill_mismatch'];
  const BROWSER_ERROR_ADVICE = {
    covered: '先关掉浮层/弹窗，或把元素滚到可见位置再试。',
    not_committed: '下拉只高亮没提交：改用键盘方向键/回车确认，或先 browser_click 展开再点选项。',
    timeout: '可以调大 timeoutMs，或先用 browser_snapshot 看看页面卡在哪一步。',
    navigated: '页面已经换掉，重新取快照后再继续。',
    stale_uid: '元素已不在页面上，重新取快照后再试。',
    fill_mismatch: '填入的值没落到页面上：核对格式（日期/时间要固定写法）或字段长度限制（maxlength）后再试。',
  };

  // 错误分类（纯函数）：code 来自扩展，navigated 表示「这一步期间页面换了地址」。
  function classifyBrowserError(input) {
    const i = input && typeof input === 'object' ? input : {};
    const code = String(i.code || '');
    const navigated = i.navigated === true;
    let errorClass = 'failed';
    if (code === 'covered') errorClass = 'covered';
    else if (code === 'not_committed' || code === 'select_not_applied' || code === 'option_disabled' || code === 'option_not_found') {
      errorClass = code === 'not_committed' || code === 'select_not_applied' ? 'not_committed' : 'failed';
    } else if (code === 'timeout' || code === 'wait_timeout') errorClass = 'timeout';
    else if (code === 'fill_mismatch') errorClass = 'fill_mismatch';
    else if (code === 'stale_uid' || code === 'stale_generation' || code === 'missing_uid') {
      errorClass = navigated ? 'navigated' : 'stale_uid';
    }
    if (navigated && errorClass === 'failed') errorClass = 'navigated';
    return { errorClass, advice: BROWSER_ERROR_ADVICE[errorClass] || '可以先用 browser_snapshot 看看页面当前状态。' };
  }

  global.BrowserExtLogic = Object.assign(global.BrowserExtLogic || {}, {
    needsScrollIntoView,
    fileInputHiddenState,
    WAIT_CONDITIONS,
    WAIT_TIMEOUT_DEFAULT_MS,
    WAIT_TIMEOUT_MAX_MS,
    WAIT_QUIET_DEFAULT_MS,
    normalizeWaitCondition,
    clampWaitTimeout,
    waitQuietMs,
    elementReadyVerdict,
    describeElementBlock,
    describeWaitState,
    waitVerdict,
    normalizeNameForMatch,
    ACT_ACTIONS,
    ACT_MAX_STEPS,
    normalizeActSteps,
    actStepSummary,
    BROWSER_ERROR_CLASSES,
    BROWSER_ERROR_ADVICE,
    classifyBrowserError,
  });
})(globalThis);
