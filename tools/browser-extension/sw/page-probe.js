// // 页面内探测原语：定位（点击坐标系）、滚入视口、聚焦、读取、滚动、摘要。
// 每个 pibext* 函数经 scripting.executeScript 的 func 序列化进页面执行，必须自包含：
// 禁止调用彼此、禁止引用本文件外任何变量（测试有守卫）。依赖：无（纯函数声明）。

// ------------------------------------------------------------------ page functions
// 以下函数会被序列化进页面执行，禁止引用外层变量。

function pibextLocatePage(locator) {
  function resolvePierced(cssPath) {
    const parts = String(cssPath || '').split(' >>> ');
    let root = document;
    let el = null;
    for (let i = 0; i < parts.length; i += 1) {
      el = root.querySelector(parts[i]);
      if (!el) return null;
      if (i < parts.length - 1) {
        root = el.shadowRoot;
        if (!root) return null;
      }
    }
    return el;
  }
  function detectFileTrigger(node) {
    let cur = node;
    let depth = 0;
    while (cur && cur.nodeType === 1 && depth < 16) {
      const t = String(cur.tagName || '').toLowerCase();
      if (t === 'input' && String(cur.getAttribute('type') || 'text').toLowerCase() === 'file') {
        return {
          blocked: true,
          trigger: cur === node ? 'file_input' : 'file_input_descendant',
          accept: cur.getAttribute('accept') || '',
          inputId: cur.id || '',
          disabled: cur.disabled === true,
        };
      }
      if (
        t === 'button' ||
        t === 'select' ||
        t === 'textarea' ||
        t === 'summary' ||
        (t === 'a' && cur.hasAttribute('href')) ||
        (t === 'input' && String(cur.getAttribute('type') || 'text').toLowerCase() !== 'file')
      ) {
        break;
      }
      if (t === 'label') {
        let ctrl = null;
        try {
          ctrl = cur.control || null;
        } catch {
          ctrl = null;
        }
        if (!ctrl && cur.htmlFor) {
          try {
            const root = typeof cur.getRootNode === 'function' ? cur.getRootNode() : document;
            if (root && typeof root.getElementById === 'function') ctrl = root.getElementById(cur.htmlFor);
          } catch {
            ctrl = null;
          }
        }
        if (!ctrl && !cur.getAttribute('for')) {
          try {
            ctrl = cur.querySelector('input[type="file"]');
          } catch {
            ctrl = null;
          }
        }
        if (ctrl && ctrl.nodeType === 1 && String(ctrl.tagName || '').toLowerCase() === 'input') {
          const ct = String(ctrl.getAttribute('type') || 'text').toLowerCase();
          if (ct === 'file') {
            return {
              blocked: true,
              trigger: 'label_for_file',
              accept: ctrl.getAttribute('accept') || '',
              inputId: ctrl.id || '',
              disabled: ctrl.disabled === true,
            };
          }
        }
      }
      const root = !cur.parentElement && typeof cur.getRootNode === 'function' ? cur.getRootNode() : null;
      cur = cur.parentElement || (root && root.host) || null;
      depth += 1;
    }
    return null;
  }
  function deepElementFromPoint(x, y) {
    let root = document;
    let hit = null;
    for (let d = 0; d < 8 && root && typeof root.elementFromPoint === 'function'; d += 1) {
      const cand = root.elementFromPoint(x, y);
      if (!cand || cand === hit) break;
      hit = cand;
      if (!cand.shadowRoot) break;
      root = cand.shadowRoot;
    }
    return hit;
  }
  // 敏感字段判定所需的 DOM 元信息；判定本身在 SW 侧用 lib/logic.js 的同一份纯函数做。
  function fieldMetaOf(node) {
    return {
      tag: node.tagName.toLowerCase(),
      type: node.tagName === 'INPUT' ? (node.getAttribute('type') || 'text').toLowerCase() : '',
      nameAttr: node.getAttribute('name') || '',
      domId: node.id || '',
      placeholder: node.getAttribute('placeholder') || '',
      autocomplete: node.getAttribute('autocomplete') || '',
    };
  }
  // 覆盖判定用的人话描述：标签 + id/class + 可见名称，够 Bot 认出「挡路的是谁」。
  function describeNode(node) {
    if (!node || node.nodeType !== 1) return '';
    const tag = String(node.tagName || '').toLowerCase();
    const id = node.id ? '#' + String(node.id).slice(0, 40) : '';
    let cls = '';
    const raw = node.getAttribute ? String(node.getAttribute('class') || '') : '';
    if (raw) cls = '.' + raw.trim().split(/\s+/).slice(0, 2).join('.');
    const label =
      (node.getAttribute && (node.getAttribute('aria-label') || node.getAttribute('title'))) ||
      (node.innerText || node.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 30);
    return '<' + tag + id + cls + '>' + (label ? '「' + label + '」' : '');
  }
  // 可访问名称的近似：aria-label > aria-labelledby > label > 文本 > placeholder > value。
  function nameOf(node) {
    if (!node || node.nodeType !== 1) return '';
    const pick = (v) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim();
    const aria = pick(node.getAttribute && node.getAttribute('aria-label'));
    if (aria) return aria.slice(0, 200);
    const labelledby = pick(node.getAttribute && node.getAttribute('aria-labelledby'));
    if (labelledby) {
      let text = '';
      labelledby.split(/\s+/).forEach((id) => {
        const n = document.getElementById(id);
        if (n) text += ' ' + pick(n.innerText || n.textContent);
      });
      if (text.trim()) return text.trim().slice(0, 200);
    }
    try {
      if (node.labels && node.labels[0]) {
        const t = pick(node.labels[0].innerText || node.labels[0].textContent);
        if (t) return t.slice(0, 200);
      }
    } catch {
      // ignore
    }
    const tag = String(node.tagName || '').toLowerCase();
    const text = pick(tag === 'input' || tag === 'textarea' ? '' : node.innerText || node.textContent);
    if (text) return text.slice(0, 200);
    const placeholder = pick(node.getAttribute && node.getAttribute('placeholder'));
    if (placeholder) return placeholder.slice(0, 200);
    const value = pick(tag === 'input' || tag === 'textarea' ? node.value : '');
    return value.slice(0, 200);
  }
  let el = null;
  try {
    el = resolvePierced(locator.cssPath);
  } catch (e) {
    return { found: false, error: String(e) };
  }
  if (!el) return { found: false };
  // 等待类探测（noScroll）不该挪动页面：只读地看元素在哪儿。
  if (!locator || locator.noScroll !== true) el.scrollIntoView({ block: 'center', inline: 'center' });
  const r = el.getBoundingClientRect();
  const type = el.tagName === 'INPUT' ? (el.getAttribute('type') || 'text').toLowerCase() : '';
  // 父框架偏移：定位跑在本元素所属框架里，debugger 的 Input 事件却按顶层框架坐标投递；
  // 逐层累加 frameElement 的位置得到顶层坐标（x/y），框架内坐标另存 frameX/frameY 供光标动画用。
  // 跨域父框架访问 frameElement 会被拒，偏移停在已累加部分（点击可能落偏，填写/读取不受影响）。
  let parentOffsetX = 0;
  let parentOffsetY = 0;
  try {
    let cur = window;
    while (cur !== cur.top && cur.frameElement) {
      const fr = cur.frameElement.getBoundingClientRect();
      parentOffsetX += fr.left;
      parentOffsetY += fr.top;
      cur = cur.parent;
    }
  } catch {
    // ignore
  }
  const frameX = r.left + r.width / 2;
  const frameY = r.top + r.height / 2;
  let fileChooserTrigger = detectFileTrigger(el);
  if (
    !fileChooserTrigger &&
    r.width > 0 &&
    r.height > 0 &&
    frameX >= 0 &&
    frameY >= 0 &&
    frameX <= window.innerWidth &&
    frameY <= window.innerHeight
  ) {
    try {
      const hit = deepElementFromPoint(frameX, frameY);
      if (hit && hit !== el) fileChooserTrigger = detectFileTrigger(hit);
    } catch {
      // ignore
    }
  }
  // 就绪事实（存在/可见/可用/中心点被谁挡住）与点击前的遮挡判定共用同一次命中测试。
  const cs = getComputedStyle(el);
  const visible =
    !!r &&
    r.width > 0 &&
    r.height > 0 &&
    cs.display !== 'none' &&
    cs.visibility !== 'hidden' &&
    cs.visibility !== 'collapse' &&
    Number(cs.opacity) !== 0;
  const disabled = el.disabled === true || (el.getAttribute && el.getAttribute('aria-disabled') === 'true');
  const centerInViewport = frameX >= 0 && frameY >= 0 && frameX <= window.innerWidth && frameY <= window.innerHeight;
  let hit = null;
  let hitInfo = null;
  if (visible && centerInViewport) {
    try {
      hit = deepElementFromPoint(frameX, frameY);
    } catch {
      hit = null;
    }
    if (hit) {
      const inside = hit === el || (typeof el.contains === 'function' && el.contains(hit));
      hitInfo = { self: hit === el, inside, described: describeNode(hit) };
    }
  }
  // 回读值分两份：`value` 是给人看的预览（截断，免得快照/详情每行背一整段文本）；
  // `valueFull` 是核验用的完整值——填写回读必须拿它比，否则长文本会被「预览只有 200 字符」判成没填够（#849）。
  // 密码字段两份都不回传（敏感值不出页面）。
  const readbackRaw =
    el.tagName === 'INPUT' && type === 'password'
      ? ''
      : el.tagName === 'INPUT' || el.tagName === 'TEXTAREA'
        ? String(el.value || '')
        : el.isContentEditable
          ? String(el.innerText || '')
          : '';
  return {
    found: true,
    tag: el.tagName.toLowerCase(),
    type,
    x: frameX + parentOffsetX,
    y: frameY + parentOffsetY,
    frameX,
    frameY,
    isPassword: el.tagName === 'INPUT' && type === 'password',
    fieldMeta: fieldMetaOf(el),
    fileChooserTrigger,
    valueLength: el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' ? String(el.value || '').length : null,
    // 预览（回执/详情用，截断）；核验用完整值见 valueFull。
    value: readbackRaw.slice(0, 200),
    valueFull: readbackRaw,
    rect: { left: r.left, top: r.top, width: r.width, height: r.height },
    viewport: { width: window.innerWidth, height: window.innerHeight },
    visible,
    disabled,
    centerInViewport,
    covered: !!(hitInfo && !hitInfo.inside),
    coveredBy: hitInfo && !hitInfo.inside ? hitInfo.described : '',
    name: nameOf(el),
  };
}

function pibextScrollIntoViewPage(locator) {
  // 自包含：先 instant scrollIntoView 把元素滚到视口中心；仍不在视口内再逐层滚可滚动祖先+窗口兜底。
  function resolvePierced(cssPath) {
    const parts = String(cssPath || '').split(' >>> ');
    let root = document;
    let el = null;
    for (let i = 0; i < parts.length; i += 1) {
      el = root.querySelector(parts[i]);
      if (!el) return null;
      if (i < parts.length - 1) {
        root = el.shadowRoot;
        if (!root) return null;
      }
    }
    return el;
  }
  let el = null;
  try {
    el = resolvePierced(locator.cssPath);
  } catch (e) {
    return { found: false, error: String(e) };
  }
  if (!el) return { found: false };
  function fullyInside(rect) {
    return (
      !!rect &&
      rect.width > 0 &&
      rect.height > 0 &&
      rect.left >= 0 &&
      rect.top >= 0 &&
      rect.right <= window.innerWidth &&
      rect.bottom <= window.innerHeight
    );
  }
  let scrolled = false;
  try {
    el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    scrolled = true;
  } catch {
    try {
      el.scrollIntoView({ block: 'center', inline: 'center' });
      scrolled = true;
    } catch {
      // ignore
    }
  }
  if (!fullyInside(el.getBoundingClientRect())) {
    try {
      let node = el.parentElement;
      while (node && node !== document.body) {
        const cs = getComputedStyle(node);
        const canY = /(auto|scroll|overlay)/.test(cs.overflowY) && node.scrollHeight > node.clientHeight;
        const canX = /(auto|scroll|overlay)/.test(cs.overflowX) && node.scrollWidth > node.clientWidth;
        if (canY || canX) {
          const nr = el.getBoundingClientRect();
          const dy = canY ? nr.top + nr.height / 2 - (node.getBoundingClientRect().top + node.clientHeight / 2) : 0;
          const dx = canX ? nr.left + nr.width / 2 - (node.getBoundingClientRect().left + node.clientWidth / 2) : 0;
          node.scrollBy({ left: dx, top: dy, behavior: 'instant' });
          scrolled = true;
        }
        node = node.parentElement;
      }
      const wr = el.getBoundingClientRect();
      const wdx = wr.left + wr.width / 2 - window.innerWidth / 2;
      const wdy = wr.top + wr.height / 2 - window.innerHeight / 2;
      if (wdx !== 0 || wdy !== 0) {
        window.scrollBy({ left: wdx, top: wdy, behavior: 'instant' });
        scrolled = true;
      }
    } catch {
      // ignore
    }
  }
  return { found: true, scrolled, inViewport: fullyInside(el.getBoundingClientRect()) };
}

// 日期/时间类控件不吃 Input.insertText（它只往可编辑文本里插字，date 单元格不会变），
// 要直接赋值 + 派发 input/change。值不合法时浏览器会把它置空，由调用方读回校验。
function pibextSetValuePage(arg) {
  function resolvePierced(cssPath) {
    const parts = String(cssPath || '').split(' >>> ');
    let root = document;
    let el = null;
    for (let i = 0; i < parts.length; i += 1) {
      el = root.querySelector(parts[i]);
      if (!el) return null;
      if (i < parts.length - 1) {
        root = el.shadowRoot;
        if (!root) return null;
      }
    }
    return el;
  }
  let el = null;
  try {
    el = resolvePierced(arg && arg.cssPath);
  } catch (e) {
    return { found: false, error: String(e) };
  }
  if (!el) return { found: false };
  const preTag = String(el.tagName || '').toLowerCase();
  const preType = preTag === 'input' ? String((el.getAttribute && el.getAttribute('type')) || el.type || 'text').toLowerCase() : '';
  if (preType === 'password') {
    return { found: true, applied: false, blocked: true, reason: 'sensitive', error: 'sensitive password field' };
  }
  if (el.disabled === true || (el.getAttribute && el.getAttribute('aria-disabled') === 'true')) {
    return { found: true, applied: false, blocked: true, reason: 'disabled', error: 'element is disabled' };
  }
  if (el.readOnly === true || (el.hasAttribute && el.hasAttribute('readonly'))) {
    return { found: true, applied: false, blocked: true, reason: 'readonly', error: 'element is read-only' };
  }
  const wanted = String(arg && arg.value != null ? arg.value : '');
  const before = String(el.value == null ? '' : el.value);
  try {
    el.focus();
  } catch {
    // 聚焦失败不影响赋值
  }
  const tag = String(el.tagName || '').toLowerCase();
  const view = (el.ownerDocument && el.ownerDocument.defaultView) || (typeof window !== 'undefined' ? window : null);
  const ctor =
    tag === 'textarea'
      ? (view && view.HTMLTextAreaElement) || (typeof HTMLTextAreaElement !== 'undefined' ? HTMLTextAreaElement : null)
      : tag === 'input'
        ? (view && view.HTMLInputElement) || (typeof HTMLInputElement !== 'undefined' ? HTMLInputElement : null)
        : null;
  // 优先走原生原型 setter：绕过 React 16+ 在实例上覆写的 value wrapper，保留 _valueTracker 旧值→新值差异。
  const canUseNative = !!(ctor && ctor.prototype && el instanceof ctor);
  const desc = canUseNative ? Object.getOwnPropertyDescriptor(ctor.prototype, 'value') : null;
  const nativeSetter = desc && typeof desc.set === 'function' ? desc.set : null;
  try {
    if (nativeSetter) nativeSetter.call(el, wanted);
    else el.value = wanted;
  } catch (e) {
    return { found: true, applied: false, before, value: String(el.value == null ? '' : el.value), error: String(e) };
  }
  el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
  el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
  const afterValue = String(el.value == null ? '' : el.value);
  const v = el.validity;
  const validity =
    v && typeof v === 'object'
      ? {
          valid: v.valid !== false,
          rangeOverflow: v.rangeOverflow === true,
          rangeUnderflow: v.rangeUnderflow === true,
          stepMismatch: v.stepMismatch === true,
          badInput: v.badInput === true,
        }
      : null;
  const validationMessage = typeof el.validationMessage === 'string' ? el.validationMessage : '';
  return {
    found: true,
    applied: afterValue === wanted,
    before,
    // 与 pibextLocatePage 同一口径：value 是预览，valueFull 才是完整值。
    value: afterValue.slice(0, 200),
    valueFull: afterValue,
    ...(validity ? { validity } : {}),
    ...(validationMessage ? { validationMessage } : {}),
    ...(el.hasAttribute && el.hasAttribute('min') ? { min: el.getAttribute('min') } : {}),
    ...(el.hasAttribute && el.hasAttribute('max') ? { max: el.getAttribute('max') } : {}),
    ...(el.hasAttribute && el.hasAttribute('step') ? { step: el.getAttribute('step') } : {}),
  };
}

function pibextFocusPage(locator) {
  function resolvePierced(cssPath) {
    const parts = String(cssPath || '').split(' >>> ');
    let root = document;
    let el = null;
    for (let i = 0; i < parts.length; i += 1) {
      el = root.querySelector(parts[i]);
      if (!el) return null;
      if (i < parts.length - 1) {
        root = el.shadowRoot;
        if (!root) return null;
      }
    }
    return el;
  }
  function fieldMetaOf(node) {
    return {
      tag: node.tagName.toLowerCase(),
      type: node.tagName === 'INPUT' ? (node.getAttribute('type') || 'text').toLowerCase() : '',
      nameAttr: node.getAttribute('name') || '',
      domId: node.id || '',
      placeholder: node.getAttribute('placeholder') || '',
      autocomplete: node.getAttribute('autocomplete') || '',
    };
  }
  let el = null;
  try {
    el = resolvePierced(locator.cssPath);
  } catch (e) {
    return { found: false, error: String(e) };
  }
  if (!el) return { found: false };
  const type = el.tagName === 'INPUT' ? (el.getAttribute('type') || 'text').toLowerCase() : '';
  const isPassword = el.tagName === 'INPUT' && type === 'password';
  let selectionSupported = true;
  if (!isPassword) {
    el.focus();
    if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
      try {
        el.setSelectionRange(0, String(el.value || '').length);
      } catch {
        // number/email/date 等输入类型不支持 setSelectionRange（抛 InvalidStateError），
        // 标记出来让 cmdFill 改走直接赋值替换，避免 insertText 插在光标处变成追加。
        selectionSupported = false;
      }
    } else if (el.isContentEditable) {
      try {
        document.execCommand('selectAll', false, null);
      } catch {
        // contenteditable 没有 .value，保持原有 insertText 路径。
      }
    }
  }
  const formField =
    el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable === true;
  const badType =
    type === 'file' ||
    type === 'hidden' ||
    type === 'checkbox' ||
    type === 'radio' ||
    type === 'button' ||
    type === 'submit' ||
    type === 'reset' ||
    type === 'image' ||
    type === 'range';
  const isValueSettable = !isPassword && formField && !badType && el.disabled !== true && el.readOnly !== true;
  return {
    found: true,
    tag: el.tagName.toLowerCase(),
    type,
    isPassword,
    isValueSettable,
    selectionSupported,
    fieldMeta: fieldMetaOf(el),
  };
}

function pibextReadPage(arg) {
  function resolvePierced(cssPath) {
    const parts = String(cssPath || '').split(' >>> ');
    let root = document;
    let el = null;
    for (let i = 0; i < parts.length; i += 1) {
      el = root.querySelector(parts[i]);
      if (!el) return null;
      if (i < parts.length - 1) {
        root = el.shadowRoot;
        if (!root) return null;
      }
    }
    return el;
  }
  function fieldMetaOf(node) {
    return {
      tag: node.tagName.toLowerCase(),
      type: node.tagName === 'INPUT' ? (node.getAttribute('type') || 'text').toLowerCase() : '',
      nameAttr: node.getAttribute('name') || '',
      domId: node.id || '',
      placeholder: node.getAttribute('placeholder') || '',
      autocomplete: node.getAttribute('autocomplete') || '',
    };
  }
  let target = null;
  if (arg && arg.cssPath) {
    try {
      target = resolvePierced(arg.cssPath);
    } catch {
      return { found: false, text: '' };
    }
    if (!target) return { found: false, text: '' };
  }
  if (
    target &&
    target.tagName === 'INPUT' &&
    (target.getAttribute('type') || '').toLowerCase() === 'password'
  ) {
    return { found: true, isPassword: true, fieldMeta: fieldMetaOf(target), text: '' };
  }
  let text = '';
  if (target) {
    text = target.innerText || target.value || target.getAttribute('aria-label') || target.textContent || '';
  } else {
    text = document.body ? document.body.innerText || '' : '';
  }
  return { found: true, text: String(text), fieldMeta: target ? fieldMetaOf(target) : null };
}

function pibextScrollPage(arg) {
  function resolvePierced(cssPath) {
    const parts = String(cssPath || '').split(' >>> ');
    let root = document;
    let el = null;
    for (let i = 0; i < parts.length; i += 1) {
      el = root.querySelector(parts[i]);
      if (!el) return null;
      if (i < parts.length - 1) {
        root = el.shadowRoot;
        if (!root) return null;
      }
    }
    return el;
  }
  if (arg && arg.cssPath) {
    let el = null;
    try {
      el = resolvePierced(arg.cssPath);
    } catch {
      return { found: false };
    }
    if (!el) return { found: false };
    el.scrollIntoView({ block: 'center' });
    return { found: true, mode: 'element' };
  }
  const amt = arg && typeof arg.amount === 'number' && arg.amount > 0 ? arg.amount : 600;
  const dy = arg && arg.direction === 'up' ? -amt : amt;
  window.scrollBy(0, dy);
  return { found: true, mode: 'direction', dy };
}

function pibextSummaryPage() {
  const text = document.body ? document.body.innerText || '' : '';
  return { url: location.href, title: document.title, textLength: text.length, snippet: text.slice(0, 300) };
}

// ---- 下拉选值（原生 select 不点 option，自定义下拉用真实鼠标点 role=option）----

function pibextSelectInfoPage(locator) {
  function resolvePierced(cssPath) {
    const parts = String(cssPath || '').split(' >>> ');
    let root = document;
    let el = null;
    for (let i = 0; i < parts.length; i += 1) {
      el = root.querySelector(parts[i]);
      if (!el) return null;
      if (i < parts.length - 1) {
        root = el.shadowRoot;
        if (!root) return null;
      }
    }
    return el;
  }
  function displayValueOf(el) {
    const aria = el.getAttribute('aria-valuetext');
    if (aria) return String(aria).replace(/\s+/g, ' ').trim().slice(0, 200);
    const tag = el.tagName.toLowerCase();
    if (tag === 'input' || tag === 'textarea') return String(el.value == null ? '' : el.value).slice(0, 200);
    if (tag === 'select') {
      const opt = el.options[el.selectedIndex];
      return opt ? String(opt.label || opt.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 200) : '';
    }
    return String(el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 200);
  }
  let el = null;
  try {
    el = resolvePierced(locator.cssPath);
  } catch (e) {
    return { found: false, error: String(e) };
  }
  if (!el) return { found: false };
  const tag = el.tagName.toLowerCase();
  const role = el.getAttribute('role') || (tag === 'select' ? 'combobox' : '');
  const options = [];
  if (tag === 'select') {
    for (let i = 0; i < el.options.length; i += 1) {
      const opt = el.options[i];
      options.push({
        index: i,
        label: String(opt.label || opt.textContent || '').replace(/\s+/g, ' ').trim(),
        value: String(opt.value == null ? '' : opt.value),
        disabled: opt.disabled === true,
      });
    }
  }
  return {
    found: true,
    tag,
    role,
    multiple: el.multiple === true,
    disabled: el.disabled === true || el.getAttribute('aria-disabled') === 'true',
    value: tag === 'select' ? String(el.value == null ? '' : el.value) : '',
    selectedIndex: tag === 'select' ? el.selectedIndex : -1,
    options,
    displayValue: displayValueOf(el),
    hasPopup: String(el.getAttribute('aria-haspopup') || '').toLowerCase(),
  };
}

function pibextApplySelectPage(arg) {
  function resolvePierced(cssPath) {
    const parts = String(cssPath || '').split(' >>> ');
    let root = document;
    let el = null;
    for (let i = 0; i < parts.length; i += 1) {
      el = root.querySelector(parts[i]);
      if (!el) return null;
      if (i < parts.length - 1) {
        root = el.shadowRoot;
        if (!root) return null;
      }
    }
    return el;
  }
  let el = null;
  try {
    el = resolvePierced(arg && arg.cssPath);
  } catch (e) {
    return { found: false, error: String(e) };
  }
  if (!el || el.tagName.toLowerCase() !== 'select') return { found: false };
  if (el.disabled === true) return { found: true, disabled: true };
  const index = arg && Number.isInteger(arg.index) ? arg.index : -1;
  const opt = el.options[index];
  if (!opt) return { found: true, missing: true };
  if (opt.disabled === true) return { found: true, disabledOption: true };
  try {
    el.focus();
  } catch {
    // ignore
  }
  el.selectedIndex = index;
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  const selected = el.options[el.selectedIndex] || null;
  return {
    found: true,
    selectedIndex: el.selectedIndex,
    value: String(el.value == null ? '' : el.value),
    label: selected ? String(selected.label || selected.textContent || '').replace(/\s+/g, ' ').trim() : '',
  };
}

function pibextDropdownOptionsPage(locator) {
  function resolvePierced(cssPath) {
    const parts = String(cssPath || '').split(' >>> ');
    let root = document;
    let el = null;
    for (let i = 0; i < parts.length; i += 1) {
      el = root.querySelector(parts[i]);
      if (!el) return null;
      if (i < parts.length - 1) {
        root = el.shadowRoot;
        if (!root) return null;
      }
    }
    return el;
  }
  function collectOptions(root, out) {
    const nodes = root.querySelectorAll('[role="option"]');
    for (let i = 0; i < nodes.length; i += 1) out.push(nodes[i]);
    const hosts = root.querySelectorAll('*');
    for (let i = 0; i < hosts.length; i += 1) {
      if (hosts[i].shadowRoot) collectOptions(hosts[i].shadowRoot, out);
    }
  }
  let trigger = null;
  try {
    trigger = resolvePierced(locator && locator.cssPath);
  } catch (e) {
    return { found: false, error: String(e) };
  }
  if (!trigger) return { found: false };
  const triggerTag = trigger.tagName.toLowerCase();
  const display =
    trigger.getAttribute('aria-valuetext') ||
    (triggerTag === 'input' ? trigger.value : '') ||
    String(trigger.innerText || trigger.textContent || '');
  let offsetX = 0;
  let offsetY = 0;
  try {
    let cur = window;
    while (cur !== cur.top && cur.frameElement) {
      const fr = cur.frameElement.getBoundingClientRect();
      offsetX += fr.left;
      offsetY += fr.top;
      cur = cur.parent;
    }
  } catch {
    // ignore
  }
  const nodes = [];
  collectOptions(document, nodes);
  const options = [];
  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i];
    const r = node.getBoundingClientRect();
    if (!(r.width > 0 && r.height > 0)) continue;
    const cs = getComputedStyle(node);
    if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) continue;
    options.push({
      index: options.length,
      label: String(node.getAttribute('aria-label') || node.innerText || node.textContent || '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 200),
      value: String(node.getAttribute('data-value') || node.getAttribute('value') || ''),
      disabled: node.getAttribute('aria-disabled') === 'true',
      x: r.left + r.width / 2,
      y: r.top + r.height / 2,
    });
  }
  return {
    found: true,
    options,
    displayValue: String(display).replace(/\s+/g, ' ').trim().slice(0, 200),
    offsetX,
    offsetY,
    viewport: { width: window.innerWidth, height: window.innerHeight },
  };
}

function pibextTriggerValuePage(locator) {
  function resolvePierced(cssPath) {
    const parts = String(cssPath || '').split(' >>> ');
    let root = document;
    let el = null;
    for (let i = 0; i < parts.length; i += 1) {
      el = root.querySelector(parts[i]);
      if (!el) return null;
      if (i < parts.length - 1) {
        root = el.shadowRoot;
        if (!root) return null;
      }
    }
    return el;
  }
  let el = null;
  try {
    el = resolvePierced(locator && locator.cssPath);
  } catch (e) {
    return { found: false, error: String(e) };
  }
  if (!el) return { found: false };
  const tag = el.tagName.toLowerCase();
  const display =
    el.getAttribute('aria-valuetext') ||
    (tag === 'input' ? el.value : '') ||
    String(el.innerText || el.textContent || '');
  return { found: true, display: String(display).replace(/\s+/g, ' ').trim().slice(0, 200) };
}

// ------------------------------------------------------------------ 等待收敛（browser_wait）
// 四个函数都只做「一个切片内的采样」：到点或条件满足就返回事实，判定与超时文案在 SW 侧用
// lib/logic.js 的纯函数做（waitVerdict / describeWaitState），这样判定逻辑可以在 node 里直接测。

function pibextNavProbePage() {
  // 自包含：只回报事实（文档地址 / readyState / 内容规模 / DOM 静默时长），结论由 sw/nav-wait.js 的状态机给。
  // 观察器只装一次（与 pibextWaitDomSettledPage 共用 window.__pibextDomSettle），跨轮询复用「最后一次变更时间」。
  const now = Date.now();
  if (!window.__pibextDomSettle || typeof window.__pibextDomSettle !== 'object') {
    window.__pibextDomSettle = { installed: false, lastAt: now, mutations: 0 };
  }
  const state = window.__pibextDomSettle;
  if (state.installed !== true) {
    state.installed = true;
    state.lastAt = now;
    state.mutations = 0;
    try {
      const observer = new MutationObserver((records) => {
        state.lastAt = Date.now();
        state.mutations += Array.isArray(records) ? records.length : 1;
      });
      observer.observe(document.documentElement || document, {
        subtree: true,
        childList: true,
        attributes: true,
        characterData: true,
      });
      window.__pibextDomSettleObserver = observer;
    } catch {
      state.installed = false;
    }
  }
  const body = document.body || null;
  let elementCount = 0;
  let visibleCount = 0;
  let textLength = 0;
  try {
    if (body) {
      const all = body.querySelectorAll('*');
      elementCount = all.length;
      // 只关心「有没有东西真的占了版面」：空壳 <div id="root"> 不算渲染完成，扫到第一个有盒子就停。
      const scan = Math.min(all.length, 3000);
      for (let i = 0; i < scan && visibleCount === 0; i += 1) {
        try {
          const rect = all[i].getBoundingClientRect();
          if (rect.width > 0 && rect.height > 0) visibleCount += 1;
        } catch {
          // ignore：个别元素取盒子会抛（已卸载的 iframe 等），跳过即可
        }
      }
      textLength = String(body.innerText || '').trim().length;
    }
  } catch {
    elementCount = 0;
    visibleCount = 0;
    textLength = 0;
  }
  return {
    url: String(location.href || ''),
    readyState: String(document.readyState || ''),
    elementCount,
    visibleCount,
    textLength,
    quietMs: Math.max(0, now - (Number(state.lastAt) || now)),
    mutations: Number(state.mutations) || 0,
  };
}

function pibextWaitLoadPage(arg) {
  // 自包含：等到 document.readyState=complete / load 事件，或本切片时间用完。
  const budgetMs = arg && typeof arg.budgetMs === 'number' ? Math.max(0, arg.budgetMs) : 0;
  const startedAt = Date.now();
  return new Promise((resolve) => {
    let timer = null;
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      try {
        document.removeEventListener('readystatechange', onStateChange);
        window.removeEventListener('load', finish);
      } catch {
        // ignore
      }
      if (timer) clearInterval(timer);
      resolve({ readyState: document.readyState, url: location.href, elapsedMs: Date.now() - startedAt });
    };
    const onStateChange = () => {
      if (document.readyState === 'complete') finish();
    };
    try {
      document.addEventListener('readystatechange', onStateChange);
      window.addEventListener('load', finish);
    } catch {
      // ignore
    }
    timer = setInterval(() => {
      if (document.readyState === 'complete' || Date.now() - startedAt >= budgetMs) finish();
    }, 25);
    if (document.readyState === 'complete' || budgetMs <= 0) finish();
  });
}

function pibextWaitNetIdlePage(arg) {
  // 自包含：读页面里的请求计数（content/net-main.js 在 document_start 打的补丁）。
  // 切片内等到「在飞 0 且静默 ≥ idleMs」就提前返回；否则切片结束把当前事实带回去。
  const budgetMs = arg && typeof arg.budgetMs === 'number' ? Math.max(0, arg.budgetMs) : 0;
  const idleMs = arg && typeof arg.idleMs === 'number' ? Math.max(0, arg.idleMs) : 0;
  const startedAt = Date.now();
  const net = window.__pibextNet;
  if (!net || typeof net.inflight !== 'number') {
    return { available: false, inflight: 0, quietMs: 0, pending: [], elapsedMs: 0 };
  }
  const sample = () => {
    const now = Date.now();
    const inflight = Math.max(0, Number(net.inflight) || 0);
    const lastAt = Math.max(Number(net.lastStartAt) || 0, Number(net.lastEndAt) || 0);
    const pending = Array.isArray(net.pending)
      ? net.pending.slice(0, 5).map((p) => ({
          url: String((p && p.url) || ''),
          method: String((p && p.method) || 'GET'),
          ageMs: Math.max(0, now - (Number(p && p.startedAt) || now)),
        }))
      : [];
    return {
      available: true,
      inflight,
      quietMs: inflight > 0 ? 0 : Math.max(0, now - (lastAt || Number(net.patchedAt) || now)),
      pending: inflight > 0 ? pending : [],
      elapsedMs: now - startedAt,
    };
  };
  return new Promise((resolve) => {
    let timer = null;
    const tick = () => {
      const st = sample();
      if (st.inflight === 0 && st.quietMs >= idleMs) {
        if (timer) clearInterval(timer);
        resolve(st);
        return;
      }
      if (Date.now() - startedAt >= budgetMs) {
        if (timer) clearInterval(timer);
        resolve(st);
      }
    };
    timer = setInterval(tick, 50);
    tick();
  });
}

function pibextWaitDomSettledPage(arg) {
  // 自包含：MutationObserver 只装一次（跨切片复用同一个「最后一次变更时间」），不在 SW 里轮询 DOM。
  const budgetMs = arg && typeof arg.budgetMs === 'number' ? Math.max(0, arg.budgetMs) : 0;
  const idleMs = arg && typeof arg.idleMs === 'number' ? Math.max(0, arg.idleMs) : 0;
  const startedAt = Date.now();
  if (!window.__pibextDomSettle || typeof window.__pibextDomSettle !== 'object') {
    window.__pibextDomSettle = { installed: false, lastAt: Date.now(), mutations: 0 };
  }
  const state = window.__pibextDomSettle;
  if (state.installed !== true) {
    state.installed = true;
    state.lastAt = Date.now();
    state.mutations = 0;
    try {
      const observer = new MutationObserver((records) => {
        state.lastAt = Date.now();
        state.mutations += Array.isArray(records) ? records.length : 1;
      });
      const root = document.documentElement || document;
      observer.observe(root, { subtree: true, childList: true, attributes: true, characterData: true });
      window.__pibextDomSettleObserver = observer;
    } catch {
      state.installed = false;
    }
  }
  const sample = () => ({
    quietMs: Math.max(0, Date.now() - (Number(state.lastAt) || Date.now())),
    mutations: Number(state.mutations) || 0,
    elapsedMs: Date.now() - startedAt,
  });
  return new Promise((resolve) => {
    let timer = null;
    const tick = () => {
      const st = sample();
      if (st.quietMs >= idleMs || Date.now() - startedAt >= budgetMs) {
        if (timer) clearInterval(timer);
        resolve(st);
      }
    };
    timer = setInterval(tick, 50);
    tick();
  });
}

function pibextWaitElementPage(arg) {
  // 自包含：按 cssPath（含影子穿透）反复探测「存在 + 可见 + 未禁用 + 中心点没被盖住」。
  // 只报事实，结论（ready / 哪一项不满足）由 SW 侧 elementReadyVerdict 统一给。
  const locator = (arg && arg.locator) || {};
  const budgetMs = arg && typeof arg.budgetMs === 'number' ? Math.max(0, arg.budgetMs) : 0;
  const intervalMs = arg && typeof arg.intervalMs === 'number' ? Math.max(20, arg.intervalMs) : 60;
  const startedAt = Date.now();
  function resolvePierced(cssPath) {
    const parts = String(cssPath || '').split(' >>> ');
    let root = document;
    let el = null;
    for (let i = 0; i < parts.length; i += 1) {
      el = root.querySelector(parts[i]);
      if (!el) return null;
      if (i < parts.length - 1) {
        root = el.shadowRoot;
        if (!root) return null;
      }
    }
    return el;
  }
  function nameOf(node) {
    const pick = (v) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim();
    const aria = pick(node.getAttribute && node.getAttribute('aria-label'));
    if (aria) return aria.slice(0, 200);
    const tag = String(node.tagName || '').toLowerCase();
    const text = pick(tag === 'input' || tag === 'textarea' ? '' : node.innerText || node.textContent);
    if (text) return text.slice(0, 200);
    const placeholder = pick(node.getAttribute && node.getAttribute('placeholder'));
    if (placeholder) return placeholder.slice(0, 200);
    return pick(tag === 'input' || tag === 'textarea' ? node.value : '').slice(0, 200);
  }
  function deepElementFromPoint(x, y) {
    let root = document;
    let hit = null;
    for (let d = 0; d < 8 && root && typeof root.elementFromPoint === 'function'; d += 1) {
      const cand = root.elementFromPoint(x, y);
      if (!cand || cand === hit) break;
      hit = cand;
      if (!cand.shadowRoot) break;
      root = cand.shadowRoot;
    }
    return hit;
  }
  function describeNode(node) {
    if (!node || node.nodeType !== 1) return '';
    const tag = String(node.tagName || '').toLowerCase();
    const id = node.id ? '#' + String(node.id).slice(0, 40) : '';
    const raw = node.getAttribute ? String(node.getAttribute('class') || '') : '';
    const cls = raw ? '.' + raw.trim().split(/\s+/).slice(0, 2).join('.') : '';
    const label =
      (node.getAttribute && (node.getAttribute('aria-label') || node.getAttribute('title'))) ||
      (node.innerText || node.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 30);
    return '<' + tag + id + cls + '>' + (label ? '「' + label + '」' : '');
  }
  function facts() {
    let el = null;
    try {
      el = resolvePierced(locator.cssPath);
    } catch {
      return { found: false, name: '', covered: false, coveredBy: '', visible: false, disabled: false, centerInViewport: false };
    }
    if (!el) {
      return { found: false, name: '', covered: false, coveredBy: '', visible: false, disabled: false, centerInViewport: false };
    }
    const rect = el.getBoundingClientRect();
    let cs = null;
    try {
      cs = getComputedStyle(el);
    } catch {
      cs = null;
    }
    const visible =
      !!rect &&
      rect.width > 0 &&
      rect.height > 0 &&
      (!cs || (cs.display !== 'none' && cs.visibility !== 'hidden' && cs.visibility !== 'collapse' && Number(cs.opacity) !== 0));
    const disabled = el.disabled === true || (el.getAttribute && el.getAttribute('aria-disabled') === 'true');
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const centerInViewport = cx >= 0 && cy >= 0 && cx <= window.innerWidth && cy <= window.innerHeight;
    let covered = false;
    let coveredBy = '';
    if (visible && centerInViewport) {
      let hit = null;
      try {
        hit = deepElementFromPoint(cx, cy);
      } catch {
        hit = null;
      }
      if (hit && hit !== el && !(typeof el.contains === 'function' && el.contains(hit))) {
        covered = true;
        coveredBy = describeNode(hit);
      }
    }
    return { found: true, name: nameOf(el), covered, coveredBy, visible, disabled, centerInViewport };
  }
  return new Promise((resolve) => {
    let timer = null;
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (timer) clearInterval(timer);
      resolve(value);
    };
    const tick = () => {
      const f = facts();
      const ready = f.found && f.visible && !f.disabled && f.centerInViewport && !f.covered;
      if (ready || Date.now() - startedAt >= budgetMs) {
        finish({ ...f, elapsedMs: Date.now() - startedAt });
      }
    };
    timer = setInterval(tick, intervalMs);
    tick();
  });
}
// 设备模拟的回读：只读取当前页面「真实生效」的视口与客户端能力（innerWidth/DPR/触摸/UA），
// 不写任何东西。模拟是 CDP Emulation 层的效果，只有页面自己量出来的数才算数。
function pibextEmulateProbePage() {
  const nav = navigator;
  let uaDataMobile = null;
  try {
    uaDataMobile = nav.userAgentData ? nav.userAgentData.mobile === true : null;
  } catch {
    uaDataMobile = null;
  }
  const maxTouchPoints = Number(nav.maxTouchPoints) || 0;
  return {
    innerWidth: window.innerWidth,
    innerHeight: window.innerHeight,
    devicePixelRatio: window.devicePixelRatio,
    // 用 maxTouchPoints 判定：Chrome 关掉触摸模拟后 maxTouchPoints 会回到 0，
    // 但 'ontouchstart' 一旦被打开会留在文档上（页面生命周期内不撤销），拿它判定会永远 true。
    hasTouch: maxTouchPoints > 0,
    maxTouchPoints,
    touchEvents: 'ontouchstart' in window,
    userAgent: String(nav.userAgent || ''),
    platform: String(nav.platform || ''),
    uaDataMobile,
    screenWidth: window.screen ? window.screen.width : null,
    screenHeight: window.screen ? window.screen.height : null,
    orientation: (window.screen && window.screen.orientation && window.screen.orientation.type) || '',
  };
}

// oxlint：以下符号由 sw.js 经 importScripts 引入的其它模块（或注入页面的调用方）跨文件使用，
// 单文件分析看不到引用；这里显式引用一次，仅为消除 no-unused-vars 误报，不改变行为。
// 可见文本兜底扫描（browser_find 在常规可交互元素零命中且仅按 text 查找时才跑）：
// 找最深层的可见匹配节点，往上找最近的可点击祖先（cursor:pointer / role / onclick，限制祖先文本长度防大容器误命中）；
// 找不到则退回命中节点自身。返回与 collector 同构的 spec，带 via:'text-fallback'。
function pibextFindTextFallbackPage(opts) {
  function norm(v) {
    return String(v == null ? '' : v).replace(/\s+/g, ' ').trim().toLowerCase();
  }
  function segments(el) {
    const segs = [];
    let cur = el;
    let depth = 0;
    while (cur && cur.nodeType === 1 && depth < 32) {
      const tag = String(cur.tagName || '').toLowerCase();
      let nth = 1;
      if (cur.parentElement && cur.parentElement.children) {
        const sibs = Array.prototype.filter.call(cur.parentElement.children, (n) => n.tagName === cur.tagName);
        nth = sibs.indexOf(cur) + 1;
      }
      segs.unshift({ tag, id: cur.id || '', nth });
      if (cur.id) break;
      if (tag === 'body') break;
      cur = cur.parentElement;
      depth += 1;
    }
    return segs;
  }
  function escapeCssIdent(id) {
    const s = String(id);
    if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') return CSS.escape(s);
    const escaped = s.replace(/[^a-zA-Z0-9_-]/g, (c) => '\\' + c);
    if (/^\d/.test(escaped)) return '\\3' + escaped[0] + ' ' + escaped.slice(1);
    if (escaped === '-') return '\\-';
    if (/^-\d/.test(escaped)) return '-\\3' + escaped[1] + ' ' + escaped.slice(2);
    return escaped;
  }
  function segsToCss(segs) {
    const parts = [];
    for (let i = 0; i < (segs || []).length; i += 1) {
      const seg = segs[i];
      const tag = String(seg.tag || '').toLowerCase();
      if (!tag) continue;
      if (seg.id) parts.push(tag + '#' + escapeCssIdent(seg.id));
      else if (typeof seg.nth === 'number' && seg.nth > 1) parts.push(tag + ':nth-of-type(' + seg.nth + ')');
      else parts.push(tag);
    }
    return parts.join(' > ');
  }
  function resolvePierced(cssPath) {
    const parts = String(cssPath || '').split(' >>> ');
    let root = document;
    let el = null;
    for (let i = 0; i < parts.length; i += 1) {
      el = root.querySelector(parts[i]);
      if (!el) return null;
      if (i < parts.length - 1) {
        root = el.shadowRoot;
        if (!root) return null;
      }
    }
    return el;
  }
  function isInsideScope(el, scopeEl) {
    if (!scopeEl) return true;
    let cur = el;
    for (let depth = 0; cur && depth < 64; depth += 1) {
      if (cur === scopeEl) return true;
      const root = typeof cur.getRootNode === 'function' ? cur.getRootNode() : null;
      cur = cur.parentElement || (root && root.host) || null;
    }
    return false;
  }
  function safeStyle(el) {
    try {
      return typeof getComputedStyle === 'function' ? getComputedStyle(el) : null;
    } catch {
      return null;
    }
  }
  function isZeroOpacity(cs) {
    return !!cs && cs.opacity !== '' && cs.opacity != null && Number(cs.opacity) === 0;
  }
  function isClippedHidden(cs) {
    if (!cs) return false;
    const clip = typeof cs.clip === 'string' ? cs.clip : '';
    const clipPath = typeof cs.clipPath === 'string' ? cs.clipPath.trim().toLowerCase() : '';
    return (
      /^rect\(\s*0(?:px)?\s*,\s*0(?:px)?\s*,\s*0(?:px)?\s*,\s*0(?:px)?\s*\)$/i.test(clip.trim()) ||
      clipPath === 'inset(50%)' ||
      clipPath === 'inset(100%)'
    );
  }
  function isHidden(el) {
    let rect = null;
    try {
      rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
    } catch {
      rect = null;
    }
    // 过滤 0×0 与 1px sr-only 等极小裁剪元素。
    if (!rect || (rect.width < 4 && rect.height < 4)) return true;
    const selfCs = safeStyle(el);
    if (
      selfCs &&
      (selfCs.display === 'none' ||
        selfCs.visibility === 'hidden' ||
        selfCs.visibility === 'collapse' ||
        isZeroOpacity(selfCs) ||
        selfCs.pointerEvents === 'none' ||
        isClippedHidden(selfCs))
    ) {
      return true;
    }
    const hasOwnPointerEvents = !!(selfCs && typeof selfCs.pointerEvents === 'string' && selfCs.pointerEvents);
    let anc = el.parentElement;
    for (let d = 0; anc && anc.nodeType === 1 && d < 16; d += 1) {
      const acs = safeStyle(anc);
      if (
        acs &&
        (acs.display === 'none' ||
          isZeroOpacity(acs) ||
          isClippedHidden(acs) ||
          (!hasOwnPointerEvents && acs.pointerEvents === 'none'))
      ) {
        return true;
      }
      const root = typeof anc.getRootNode === 'function' ? anc.getRootNode() : null;
      anc = anc.parentElement || (root && root.host && root.host !== anc ? root.host : null);
    }
    return false;
  }
  function rawTextOf(el) {
    const tag = String(el.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea') return '';
    const txt = el.innerText !== undefined ? el.innerText : el.textContent;
    return String(txt || '').replace(/\s+/g, ' ').trim();
  }
  function windowAround(raw, needle) {
    if (raw.length <= 200) return raw;
    const idx = raw.toLowerCase().indexOf(needle);
    if (idx < 0 || idx + needle.length <= 200) return raw.slice(0, 200);
    const start = Math.max(0, Math.min(raw.length - 200, idx - Math.floor((200 - needle.length) / 2)));
    return raw.slice(start, start + 200);
  }
  function nearestRowText(el, ownText) {
    const own = String(ownText || '').replace(/\s+/g, ' ').trim();
    let node = el.parentElement;
    for (let depth = 0; node && depth < 8; depth += 1) {
      const text = rawTextOf(node);
      if (text && text !== own) return text.slice(0, 200);
      node = node.parentElement;
    }
    return '';
  }
  const INTERACTIVE_ROLES = {
    button: 1,
    link: 1,
    menuitem: 1,
    menuitemcheckbox: 1,
    menuitemradio: 1,
    option: 1,
    tab: 1,
    switch: 1,
    checkbox: 1,
    radio: 1,
    combobox: 1,
    listbox: 1,
    treeitem: 1,
  };
  const NATURAL_CLICK_TAGS = {
    button: 1,
    a: 1,
    input: 1,
    select: 1,
    textarea: 1,
    summary: 1,
    label: 1,
  };
  function clickReason(el) {
    const tag = String(el.tagName || '').toLowerCase();
    if (NATURAL_CLICK_TAGS[tag] && (tag !== 'a' || (el.hasAttribute && el.hasAttribute('href')))) {
      return 'tag:' + tag;
    }
    const role = el.getAttribute ? String(el.getAttribute('role') || '').trim().toLowerCase() : '';
    if (role && INTERACTIVE_ROLES[role]) return 'role:' + role;
    const cs = safeStyle(el);
    if (cs && cs.cursor === 'pointer') return 'cursor:pointer';
    if (
      (el.hasAttribute && el.hasAttribute('onclick')) ||
      (el.getAttribute && el.getAttribute('onclick')) ||
      typeof el.onclick === 'function'
    ) {
      return 'onclick';
    }
    return '';
  }

  const needle = norm(opts && opts.text);
  const scopeRequested = !!(opts && typeof opts.scopeCssPath === 'string' && opts.scopeCssPath);
  const scopeEl = scopeRequested ? resolvePierced(opts.scopeCssPath) : null;
  if (scopeRequested && !scopeEl) {
    return { elements: [], totalElements: 0, truncated: false, scopeFound: false };
  }
  if (!needle) return { elements: [], totalElements: 0, truncated: false, scopeFound: true };

  const maxElements = opts && typeof opts.maxElements === 'number' && opts.maxElements > 0 ? Math.min(50, Math.floor(opts.maxElements)) : 50;
  const SOFT_MS = 1500;
  const startedAt = Date.now();
  const SKIP_TAGS = { script: 1, style: 1, noscript: 1, template: 1, head: 1, meta: 1, link: 1, title: 1 };
  const all = [];
  let budgetHit = false;
  function walk(root, prefix) {
    const nodes = root.querySelectorAll('*');
    for (let i = 0; i < nodes.length; i += 1) {
      if ((all.length & 31) === 0 && Date.now() - startedAt >= SOFT_MS) {
        budgetHit = true;
        return;
      }
      const el = nodes[i];
      all.push({ el, prefix });
      if (el.shadowRoot) {
        walk(el.shadowRoot, prefix.concat([segsToCss(segments(el))]));
        if (budgetHit) return;
      }
    }
  }
  walk(document, []);

  const maxAncestorText = Math.max(120, needle.length * 6);
  const seenTargets = new Set();
  const candidates = [];
  for (let i = 0; i < all.length; i += 1) {
    if ((i & 31) === 0 && Date.now() - startedAt >= SOFT_MS) {
      budgetHit = true;
      break;
    }
    const entry = all[i];
    const el = entry.el;
    if (!el || el.nodeType !== 1) continue;
    const tag = String(el.tagName || '').toLowerCase();
    if (SKIP_TAGS[tag] || tag === 'html' || tag === 'body') continue;
    if (scopeEl && !isInsideScope(el, scopeEl)) continue;
    const raw = rawTextOf(el);
    const normalized = norm(raw);
    if (!normalized || !normalized.includes(needle)) continue;
    if (isHidden(el)) continue;
    // 只取最深层的可见匹配节点：若某个可见子节点也含 needle，跳过外层，避免把整块布局祖先当命中。
    let hasMatchingChild = false;
    const kids = el.children || [];
    for (let k = 0; k < kids.length; k += 1) {
      const child = kids[k];
      if (!child || child.nodeType !== 1) continue;
      const cTag = String(child.tagName || '').toLowerCase();
      if (SKIP_TAGS[cTag]) continue;
      const cNorm = norm(rawTextOf(child));
      if (!cNorm || !cNorm.includes(needle)) continue;
      if (!isHidden(child)) {
        hasMatchingChild = true;
        break;
      }
    }
    if (hasMatchingChild) continue;

    // 从最深命中往上找最近的可点击祖先（限制深度 6、跳过 body/html、限制祖先文本长度防大容器误命中）。
    let target = el;
    let hitReason = 'self';
    let cur = el;
    for (let depth = 0; cur && cur.nodeType === 1 && depth < 6; depth += 1) {
      const curTag = String(cur.tagName || '').toLowerCase();
      if (curTag === 'html' || curTag === 'body') break;
      if (scopeEl && cur !== scopeEl && !isInsideScope(cur, scopeEl)) break;
      if (depth > 0) {
        const curNorm = norm(rawTextOf(cur));
        if (curNorm.length > maxAncestorText) break;
      }
      const reason = clickReason(cur);
      if (reason) {
        target = cur;
        hitReason = reason;
        break;
      }
      cur = cur.parentElement;
    }
    if (seenTargets.has(target)) continue;
    seenTargets.add(target);

    const targetRaw = rawTextOf(target);
    const targetNorm = norm(targetRaw);
    const targetTag = String(target.tagName || '').toLowerCase();
    const targetRect = typeof target.getBoundingClientRect === 'function' ? target.getBoundingClientRect() : null;
    const inViewport = !!(
      targetRect &&
      targetRect.bottom > 0 &&
      targetRect.right > 0 &&
      targetRect.top < window.innerHeight &&
      targetRect.left < window.innerWidth
    );
    const elSegs = segments(target);
    const exactRank = targetNorm === needle || normalized === needle ? 0 : 1;
    const clickableRank = hitReason === 'self' ? 1 : 0;
    candidates.push({
      sortKey: [exactRank, clickableRank, targetNorm.length, i],
      spec: {
        tag: targetTag,
        type: '',
        role: (target.getAttribute && target.getAttribute('role')) || '',
        ariaLabel: (target.getAttribute && target.getAttribute('aria-label')) || '',
        labelText: '',
        text: windowAround(targetRaw, needle),
        rowText: nearestRowText(target, targetRaw),
        placeholder: (target.getAttribute && target.getAttribute('placeholder')) || '',
        nameAttr: (target.getAttribute && target.getAttribute('name')) || '',
        domId: target.id || '',
        autocomplete: '',
        testId: (target.getAttribute && (target.getAttribute('data-testid') || target.getAttribute('data-test-id'))) || '',
        value: '',
        disabled: target.disabled === true || (target.getAttribute && target.getAttribute('aria-disabled') === 'true'),
        readOnly: target.readOnly === true,
        contentEditable: target.isContentEditable === true,
        accept: '',
        fileHidden: false,
        inViewport,
        inScope: true,
        segments: elSegs,
        locatorPath: entry.prefix.concat([segsToCss(elSegs)]).join(' >>> '),
        via: 'text-fallback',
        fallbackMatch: hitReason,
      },
    });
  }

  candidates.sort((a, b) => {
    for (let i = 0; i < 4; i += 1) {
      if (a.sortKey[i] !== b.sortKey[i]) return a.sortKey[i] - b.sortKey[i];
    }
    return 0;
  });
  const total = candidates.length;
  const out = candidates.slice(0, maxElements).map((c) => c.spec);
  return { elements: out, totalElements: total, truncated: budgetHit || total > out.length, scopeFound: true };
}

// 坐标点击探测（browser_click 传 x/y 时用）：校验坐标在视口内，识别文件选择口与明显的遮罩层遮挡。
function pibextProbePointPage(arg) {
  function deepElementFromPoint(px, py) {
    let root = document;
    let hit = null;
    for (let d = 0; d < 8 && root && typeof root.elementFromPoint === 'function'; d += 1) {
      const cand = root.elementFromPoint(px, py);
      if (!cand || cand === hit) break;
      hit = cand;
      if (!cand.shadowRoot) break;
      root = cand.shadowRoot;
    }
    return hit;
  }
  function describeNode(node) {
    if (!node || node.nodeType !== 1) return '';
    const tag = String(node.tagName || '').toLowerCase();
    const id = node.id ? '#' + String(node.id).slice(0, 40) : '';
    let cls = '';
    const raw = node.getAttribute ? String(node.getAttribute('class') || '') : '';
    if (raw) cls = '.' + raw.trim().split(/\s+/).slice(0, 2).join('.');
    const label =
      (node.getAttribute && (node.getAttribute('aria-label') || node.getAttribute('title'))) ||
      (node.innerText || node.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 30);
    return '<' + tag + id + cls + '>' + (label ? '「' + label + '」' : '');
  }
  function detectFileTrigger(node) {
    let cur = node;
    let depth = 0;
    while (cur && cur.nodeType === 1 && depth < 16) {
      const t = String(cur.tagName || '').toLowerCase();
      if (t === 'input' && String(cur.getAttribute('type') || 'text').toLowerCase() === 'file') {
        return {
          blocked: true,
          trigger: cur === node ? 'file_input' : 'file_input_descendant',
          accept: cur.getAttribute('accept') || '',
          inputId: cur.id || '',
          disabled: cur.disabled === true,
        };
      }
      if (
        t === 'button' ||
        t === 'select' ||
        t === 'textarea' ||
        t === 'summary' ||
        (t === 'a' && cur.hasAttribute && cur.hasAttribute('href')) ||
        (t === 'input' && String(cur.getAttribute('type') || 'text').toLowerCase() !== 'file')
      ) {
        break;
      }
      if (t === 'label') {
        let ctrl = null;
        try {
          ctrl = cur.control || null;
        } catch {
          ctrl = null;
        }
        if (!ctrl && cur.htmlFor) {
          try {
            const root = typeof cur.getRootNode === 'function' ? cur.getRootNode() : document;
            if (root && typeof root.getElementById === 'function') ctrl = root.getElementById(cur.htmlFor);
          } catch {
            ctrl = null;
          }
        }
        if (!ctrl && cur.getAttribute && !cur.getAttribute('for')) {
          try {
            ctrl = cur.querySelector('input[type="file"]');
          } catch {
            ctrl = null;
          }
        }
        if (ctrl && ctrl.nodeType === 1 && String(ctrl.tagName || '').toLowerCase() === 'input') {
          const ct = String(ctrl.getAttribute('type') || 'text').toLowerCase();
          if (ct === 'file') {
            return {
              blocked: true,
              trigger: 'label_for_file',
              accept: ctrl.getAttribute('accept') || '',
              inputId: ctrl.id || '',
              disabled: ctrl.disabled === true,
            };
          }
        }
      }
      const root = !cur.parentElement && typeof cur.getRootNode === 'function' ? cur.getRootNode() : null;
      cur = cur.parentElement || (root && root.host) || null;
      depth += 1;
    }
    return null;
  }
  function safeStyle(node) {
    try {
      return typeof getComputedStyle === 'function' ? getComputedStyle(node) : null;
    } catch {
      return null;
    }
  }
  function looksLikeOverlayBlocker(hit, px, py, vw, vh) {
    if (!hit || hit.nodeType !== 1) return false;
    const tag = String(hit.tagName || '').toLowerCase();
    if (
      tag === 'html' ||
      tag === 'body' ||
      tag === 'button' ||
      tag === 'a' ||
      tag === 'input' ||
      tag === 'select' ||
      tag === 'textarea' ||
      tag === 'label' ||
      tag === 'summary' ||
      tag === 'canvas' ||
      tag === 'video' ||
      tag === 'svg' ||
      tag === 'iframe'
    ) {
      return false;
    }
    const role = String((hit.getAttribute && hit.getAttribute('role')) || '').toLowerCase();
    if (
      role === 'button' ||
      role === 'link' ||
      role === 'textbox' ||
      role === 'combobox' ||
      role === 'checkbox' ||
      role === 'radio' ||
      role === 'tab' ||
      role === 'menuitem'
    ) {
      return false;
    }
    const ownText = String(hit.innerText || hit.textContent || '').replace(/\s+/g, ' ').trim();
    const idAndClass = (hit.id || '') + ' ' + ((hit.getAttribute && hit.getAttribute('class')) || '');
    const namedOverlay = /(?:^|[\s_-])(overlay|backdrop|mask|dimmer|curtain|modal-wrap|dialog-mask|blocker)(?:$|[\s_-])/i.test(idAndClass);
    const cs = safeStyle(hit);
    const pos = cs ? String(cs.position || '') : '';
    const isFixedOrAbs = pos === 'fixed' || pos === 'absolute';
    const r = typeof hit.getBoundingClientRect === 'function' ? hit.getBoundingClientRect() : null;
    const coversMost = !!(r && vw > 0 && vh > 0 && r.width >= vw * 0.7 && r.height >= vh * 0.7);
    let hasUnrelatedBehind = false;
    if (typeof document.elementsFromPoint === 'function') {
      try {
        const stack = document.elementsFromPoint(px, py) || [];
        for (let i = 0; i < stack.length; i += 1) {
          const under = stack[i];
          if (!under || under === hit || under.nodeType !== 1) continue;
          const uTag = String(under.tagName || '').toLowerCase();
          if (uTag === 'html' || uTag === 'body') continue;
          const contains =
            (typeof hit.contains === 'function' && hit.contains(under)) ||
            (typeof under.contains === 'function' && under.contains(hit));
          if (!contains) {
            hasUnrelatedBehind = true;
            break;
          }
        }
      } catch {
        // ignore
      }
    }
    if (namedOverlay && !ownText && (isFixedOrAbs || hasUnrelatedBehind)) return true;
    if (namedOverlay && hasUnrelatedBehind && coversMost) return true;
    if (isFixedOrAbs && coversMost && !ownText && hasUnrelatedBehind) return true;
    return false;
  }

  const x = arg && typeof arg.x === 'number' ? arg.x : NaN;
  const y = arg && typeof arg.y === 'number' ? arg.y : NaN;
  const vw = Number(window.innerWidth) || 0;
  const vh = Number(window.innerHeight) || 0;
  if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || vw <= 0 || vh <= 0 || x >= vw || y >= vh) {
    return { ok: false, outOfViewport: true, viewport: { width: vw, height: vh } };
  }
  let hit = null;
  try {
    hit = deepElementFromPoint(x, y);
  } catch {
    hit = null;
  }
  const covered = looksLikeOverlayBlocker(hit, x, y, vw, vh);
  return {
    ok: true,
    outOfViewport: false,
    x,
    y,
    viewport: { width: vw, height: vh },
    hit: hit ? describeNode(hit) : '',
    hitIsIframe: !!(hit && String(hit.tagName || '').toLowerCase() === 'iframe'),
    covered,
    coveredBy: covered ? describeNode(hit) : '',
    fileChooserTrigger: hit ? detectFileTrigger(hit) : null,
  };
}

void [pibextLocatePage, pibextScrollIntoViewPage, pibextSetValuePage, pibextFocusPage, pibextReadPage, pibextScrollPage, pibextSummaryPage, pibextSelectInfoPage, pibextApplySelectPage, pibextDropdownOptionsPage, pibextTriggerValuePage, pibextNavProbePage, pibextWaitLoadPage, pibextWaitNetIdlePage, pibextWaitDomSettledPage, pibextWaitElementPage, pibextEmulateProbePage, pibextFindTextFallbackPage, pibextProbePointPage];
