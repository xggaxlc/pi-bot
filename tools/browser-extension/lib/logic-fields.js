// 浏览器扩展的纯逻辑·字段/表单部分（无 DOM / chrome.* 依赖）：敏感字段判断、元素命名与序列化、
// select 选项匹配、fill 回读比对。由原 lib/logic.js 拆出（行为零变化），合并进同一份
// globalThis.BrowserExtLogic；须在 lib/logic.js 之前加载（见 sw.js / manifest.json 装配顺序）。
(function (global) {
  'use strict';

  function isPasswordField(field) {
    return !!field && String(field.tag || '').toLowerCase() === 'input' && String(field.type || '').toLowerCase() === 'password';
  }

  // 敏感字段（纯函数，快照隐藏与填写/读取跳过共用）：
  // 1) type=password；
  // 2) autocomplete 精确命中支付/验证码语义（current-password/new-password/cc-number/cc-csc/cc-exp/one-time-code）；
  // 3) name/id/placeholder 的整词或连写命中（otp/mfa/2fa/captcha/cvv/cvc/ssn/passport/verification-code/
  //    verify-code/security-code/id-card/idcard/card-number，以及常见的 cc-number/cc-csc/cc-exp 写法）。
  // `code` 不单独算敏感：只有 name/id 里同时出现 otp/verify/sms 等语义时才算（避免优惠码 discount-code、
  // 邮编 postal-code 这类正常业务字段被误伤）；placeholder 不参与 `code` 规则。
  const SENSITIVE_AUTOCOMPLETE = new Set([
    'current-password',
    'new-password',
    'cc-number',
    'cc-csc',
    'cc-exp',
    'one-time-code',
  ]);
  const SENSITIVE_WORDS = new Set(['otp', 'mfa', '2fa', 'captcha', 'cvv', 'cvc', 'ssn', 'passport']);
  const SENSITIVE_PHRASES = new Set([
    'verification-code',
    'verify-code',
    'security-code',
    'card-number',
    'cardnumber',
    'cc-number',
    'cc-csc',
    'cc-exp',
    'id-card',
    'idcard',
  ]);
  const CODE_CONTEXT_WORDS = new Set(['otp', 'verify', 'verification', 'sms', 'mfa', '2fa', 'onetime', 'one-time']);
  const SENSITIVE_VALUE_MASK = '[已隐藏]';

  function splitFieldWords(value) {
    return String(value == null ? '' : value)
      .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter(Boolean);
  }

  function containsWordPhrase(words, phrase) {
    const parts = phrase.split('-');
    for (let i = 0; i + parts.length <= words.length; i += 1) {
      let matched = true;
      for (let j = 0; j < parts.length; j += 1) {
        if (words[i + j] !== parts[j]) {
          matched = false;
          break;
        }
      }
      if (matched) return true;
    }
    return false;
  }

  function looksLikeVerificationCode(words) {
    return words.includes('code') && words.some((word) => CODE_CONTEXT_WORDS.has(word));
  }

  function isSensitiveField(field) {
    if (!field || typeof field !== 'object') return false;
    const tag = String(field.tag || '').toLowerCase();
    if (tag === 'input' && String(field.type || '').toLowerCase() === 'password') return true;

    const autocomplete = String(field.autocomplete || '').toLowerCase();
    if (
      autocomplete &&
      autocomplete
        .split(/\s+/)
        .some((token) => SENSITIVE_AUTOCOMPLETE.has(token) || token.startsWith('cc-exp-'))
    ) {
      return true;
    }

    for (const source of [field.nameAttr, field.domId, field.placeholder]) {
      const words = splitFieldWords(source);
      if (!words.length) continue;
      if (words.some((word) => SENSITIVE_WORDS.has(word))) return true;
      for (const phrase of SENSITIVE_PHRASES) {
        if (containsWordPhrase(words, phrase)) return true;
      }
    }
    return looksLikeVerificationCode([...splitFieldWords(field.nameAttr), ...splitFieldWords(field.domId)]);
  }

  // 元素可见名称：aria-label > 关联 label > 自身文本 > placeholder > value（密码框永不取 value，也不取任何文本；
  // 其它敏感字段保留标签/占位符，但不把当前值当作名称回显）。
  function elementName(field) {
    if (isPasswordField(field)) return '';
    const pick = (v) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '');
    return (
      pick(field.ariaLabel) ||
      pick(field.labelText) ||
      pick(field.text) ||
      pick(field.placeholder) ||
      (!isSensitiveField(field) &&
      (String(field.tag || '').toLowerCase() === 'input' || String(field.tag || '').toLowerCase() === 'textarea')
        ? pick(field.value)
        : '')
    );
  }

  // 可填写判定（纯函数）：文本类输入框/textarea/select/contenteditable 且未禁用、未只读。
  // 密码框、文件框、勾选/按钮类不算可填（密码有单独拒绝、文件走上传路径）。
  const TEXTUAL_INPUT_TYPES = new Set([
    '',
    'text',
    'search',
    'email',
    'tel',
    'url',
    'number',
    'date',
    'month',
    'week',
    'time',
    'datetime-local',
  ]);
  function isValueSettableField(raw) {
    if (!raw || typeof raw !== 'object') return false;
    if (raw.disabled === true || raw.readOnly === true) return false;
    const ce = raw.contentEditable === true || ['true', 'plaintext-only'].includes(String(raw.contentEditable || '').toLowerCase());
    if (ce) return true;
    const tag = String(raw.tag || '').toLowerCase();
    if (tag === 'textarea' || tag === 'select') return true;
    if (tag === 'input') return TEXTUAL_INPUT_TYPES.has(String(raw.type || '').toLowerCase());
    return false;
  }

  // 稳定 identity（纯函数）：role|type|name|结构路径——快照数值 uid 之外，给 Bot 一个跨快照可对照的稳定组合。
  function stableIdentityForElement(raw) {
    const r = raw && typeof raw === 'object' ? raw : {};
    const role = String(r.role || '').toLowerCase() || String(r.tag || '').toLowerCase();
    const type = String(r.type || '').toLowerCase();
    const name = elementName(r).replace(/[|\n]/g, '/').slice(0, 60);
    let structure = '';
    if (Array.isArray(r.segments) && r.segments.length) {
      structure = r.segments
        .map((seg) => {
          const tag = String((seg && seg.tag) || '').toLowerCase();
          if (!tag) return '';
          if (seg.id) return `${tag}#${seg.id}`;
          return typeof seg.nth === 'number' && seg.nth > 1 ? `${tag}:nth-of-type(${seg.nth})` : tag;
        })
        .filter(Boolean)
        .join('>');
    } else if (typeof r.locatorPath === 'string' && r.locatorPath) {
      const parts = r.locatorPath.split(' >>> ');
      structure = parts[parts.length - 1] || '';
    }
    return `${role}|${type}|${name}|${structure.slice(0, 160)}`;
  }

  // 定位路径（纯函数）：页面侧给的 locatorPath（含影子穿透的 >>> 分隔）优先，否则由祖先链段拼 CSS 路径。
  function locatorCssPathForElement(spec) {
    if (spec && typeof spec.locatorPath === 'string' && spec.locatorPath) return spec.locatorPath;
    return cssPathFromSegments(spec && spec.segments);
  }

  // 快照行序列化：只留 Bot 需要的字段，定位信息（locator 字符串本身不外泄，稳定 identity 供跨快照对照）。
  // 敏感字段的值统一打码成 [已隐藏]；普通字段沿用名称回退（值可读）。
  function serializeSnapshotElement(raw, uid) {
    const sensitive = isSensitiveField(raw);
    const base = {
      uid,
      tag: String(raw.tag || '').toLowerCase(),
      role: String(raw.role || ''),
      name: elementName(raw),
      ariaLabel: String(raw.ariaLabel || '').replace(/\s+/g, ' ').trim().slice(0, 200),
      type: String(raw.type || ''),
      disabled: raw.disabled === true,
      readOnly: raw.readOnly === true,
      isValueSettable: isValueSettableField(raw),
      identity: stableIdentityForElement(raw),
      inViewport: raw.inViewport === true,
      // find 匹配与摘要要用的可见文本/属性（快照正文不打印这些字段，只随行带出）。
      text: String(raw.text || '').replace(/\s+/g, ' ').trim().slice(0, 200),
      // 同名控件（列表每行的「编辑」）靠附近行文本区分是哪一行；只在 find 正文里打印，快照正文不打印。
      rowText: global.BrowserExtLogic.nearbyRowText(raw.rowText),
      labelText: String(raw.labelText || '').replace(/\s+/g, ' ').trim().slice(0, 200),
      placeholder: String(raw.placeholder || '').slice(0, 120),
      testId: String(raw.testId || '').slice(0, 120),
      inScope: raw.inScope !== false,
    };
    if (sensitive) {
      base.sensitive = true;
      base.value = SENSITIVE_VALUE_MASK;
    }
    if (base.type === 'file') {
      base.kind = 'file';
      base.accept = String(raw.accept || '').slice(0, 120);
      if (raw.fileHidden === true) base.fileHidden = true;
    }
    if (raw.via === 'text-fallback') {
      base.via = 'text-fallback';
      if (typeof raw.fallbackMatch === 'string' && raw.fallbackMatch) {
        base.fallbackMatch = raw.fallbackMatch;
      }
    }
    return base;
  }

  // 页面侧返回的祖先链段 [{tag, id, nth}]（从当前元素往上）拼成 CSS 路径；带 id 的段用 #id 捷径。
  function cssPathFromSegments(segments) {
    const parts = [];
    for (const seg of segments || []) {
      const tag = String(seg.tag || '').toLowerCase();
      if (!tag) continue;
      if (seg.id) parts.push(`${tag}#${CSS.escapeId(seg.id)}`);
      else if (typeof seg.nth === 'number' && seg.nth > 1) parts.push(`${tag}:nth-of-type(${seg.nth})`);
      else parts.push(tag);
    }
    return parts.join(' > ');
  }

  const CSS = {
    escapeId(id) {
      return String(id).replace(/[^a-zA-Z0-9_-]/g, (c) => `\\${c}`);
    },
  };

  // ------------------------------------------------------------------ 下拉选值

  function normalizeOptionText(value) {
    return String(value == null ? '' : value)
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
  }

  function normalizeSelectOption(option, index) {
    const o = option && typeof option === 'object' ? option : {};
    return {
      index: typeof index === 'number' ? index : o.index,
      label: String(o.label == null ? '' : o.label).replace(/\s+/g, ' ').trim(),
      value: String(o.value == null ? '' : o.value),
      disabled: o.disabled === true,
    };
  }

  // 选项匹配（纯函数）：index 最直接；label 优先于 value；每类先原样精确、再归一化、最后包含。
  // 命中的选项 disabled 时立刻拒绝，不继续往后找「长得像」的可选项。
  function resolveSelectOption(options, query) {
    const list = Array.isArray(options) ? options : [];
    const q = query && typeof query === 'object' ? query : {};
    if (Number.isInteger(q.index)) {
      if (q.index < 0 || q.index >= list.length) {
        return { ok: false, code: 'option_out_of_range', index: q.index };
      }
      const option = normalizeSelectOption(list[q.index], q.index);
      if (option.disabled) return { ok: false, code: 'option_disabled', option };
      return { ok: true, option, matchedBy: 'index' };
    }
    const hasLabel = typeof q.label === 'string' && q.label.trim() !== '';
    const hasValue = typeof q.value === 'string' && q.value.trim() !== '';
    if (!hasLabel && !hasValue) return { ok: false, code: 'missing_selector' };
    const field = hasLabel ? 'label' : 'value';
    const wanted = String(hasLabel ? q.label : q.value);
    const wantedNorm = normalizeOptionText(wanted);
    const stages = [
      {
        name: 'exact',
        hit: (option) => String(field === 'label' ? option.label : option.value) === wanted,
      },
      {
        name: 'normalized',
        hit: (option) => normalizeOptionText(field === 'label' ? option.label : option.value) === wantedNorm,
      },
      {
        name: 'contains',
        hit: (option) => normalizeOptionText(field === 'label' ? option.label : option.value).includes(wantedNorm),
      },
    ];
    for (const stage of stages) {
      for (let i = 0; i < list.length; i += 1) {
        const option = normalizeSelectOption(list[i], i);
        if (!stage.hit(option)) continue;
        if (option.disabled) return { ok: false, code: 'option_disabled', option };
        return { ok: true, option, matchedBy: `${field}_${stage.name}` };
      }
    }
    return { ok: false, code: 'option_not_found', field, wanted };
  }

  // 选项清单文案（找不到选项/自定义下拉打开后列候选）：最多列 max 个 + 总数。
  function formatSelectOptions(options, max) {
    const list = Array.isArray(options) ? options : [];
    const limit = typeof max === 'number' && max > 0 ? Math.floor(max) : 20;
    const shown = list.slice(0, limit).map((raw, i) => {
      const option = normalizeSelectOption(raw, i);
      return `「${option.label || '（空）'}」${option.value ? `(value=${option.value})` : ''}${option.disabled ? '[禁用]' : ''}`;
    });
    const head = shown.length ? shown.join('、') : '（没有可见选项）';
    return {
      total: list.length,
      shown: shown.length,
      text: list.length > shown.length ? `${head}…等共 ${list.length} 个` : `${head}（共 ${list.length} 个）`,
    };
  }

  // 自定义下拉提交判定（纯函数）：触发器显示值没变 = 只高亮没提交；变了且包含目标文本 = 已提交。
  function dropdownCommitVerdict(input) {
    const s = input && typeof input === 'object' ? input : {};
    const before = normalizeOptionText(s.before);
    const after = normalizeOptionText(s.after);
    const label = normalizeOptionText(s.label);
    if (!after) return { committed: false, reason: 'no_display' };
    if (after === before) return { committed: false, reason: 'unchanged' };
    if (label && after.includes(label)) return { committed: true, reason: 'label_visible' };
    return { committed: true, reason: 'changed' };
  }

  // ------------------------------------------------------------------ 填写回读比对（fill）

  // 日期/时间输入框只认固定格式：参数说明与回读校验共用这张表。
  const FILL_VALUE_FORMATS = {
    date: 'YYYY-MM-DD',
    time: 'HH:mm',
    'datetime-local': 'YYYY-MM-DDTHH:mm',
    month: 'YYYY-MM',
    week: 'YYYY-Www',
  };

  function fillValueFormatHint(type) {
    return FILL_VALUE_FORMATS[String(type || '').toLowerCase()] || '';
  }

  // 填写回读比对（纯函数）：`insertText` 自己不会报错，日期格式不对 / 被 maxlength 截断 / 整段没进去
  // 都只能靠回读值发现；否则「已填写 N 字符」就是假成功。
  function compareFillValue(input) {
    const i = input && typeof input === 'object' ? input : {};
    const expected = String(i.expected == null ? '' : i.expected);
    const actual = String(i.actual == null ? '' : i.actual);
    // 比对用完整值（actual），回执里回显用预览（preview，截断）：长文本不该把整段刷进上下文，
    // 但长度判定必须按完整值来，否则「240 字正常填入」会被预览的 200 字符判成没填够（#849）。
    const preview = String(i.preview == null ? actual : i.preview);
    const type = String(i.type || '').toLowerCase();
    const hint = fillValueFormatHint(type);
    // contenteditable 会带回行尾换行：只抹掉尾部空白，不做别的归一化（免得把真差异抹掉）。
    const want = expected.replace(/\s+$/, '');
    const got = actual.replace(/\s+$/, '');
    if (got === want) return { ok: true, code: '', message: '' };
    if (hint) {
      return {
        ok: false,
        code: 'fill_mismatch',
        message: `页面值是「${preview}」，与期望「${want}」不同：${type} 只认 ${hint} 格式，控件不接受其它写法`,
      };
    }
    if (!got) {
      return {
        ok: false,
        code: 'fill_mismatch',
        message: `页面回读是空的：期望 ${want.length} 字符，实际一个字也没进去`,
      };
    }
    if (got.length < want.length) {
      return {
        ok: false,
        code: 'fill_mismatch',
        message: `期望 ${want.length} 字符，页面实际只有 ${got.length} 字符（多半被 maxlength 截断）：实际值「${preview}」`,
      };
    }
    return { ok: false, code: 'fill_mismatch', message: `页面值是「${preview}」，与期望「${want}」不同` };
  }

  global.BrowserExtLogic = Object.assign(global.BrowserExtLogic || {}, {
    isPasswordField,
    isSensitiveField,
    SENSITIVE_VALUE_MASK,
    elementName,
    serializeSnapshotElement,
    isValueSettableField,
    stableIdentityForElement,
    locatorCssPathForElement,
    normalizeOptionText,
    resolveSelectOption,
    formatSelectOptions,
    dropdownCommitVerdict,
    FILL_VALUE_FORMATS,
    fillValueFormatHint,
    compareFillValue,
    cssPathFromSegments,
  });
})(globalThis);
