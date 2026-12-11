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
  let el = null;
  try {
    el = resolvePierced(locator.cssPath);
  } catch (e) {
    return { found: false, error: String(e) };
  }
  if (!el) return { found: false };
  el.scrollIntoView({ block: 'center', inline: 'center' });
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
    rect: { left: r.left, top: r.top, width: r.width, height: r.height },
    viewport: { width: window.innerWidth, height: window.innerHeight },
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
  if (!isPassword) {
    el.focus();
    try {
      if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
        el.setSelectionRange(0, String(el.value || '').length);
      } else if (el.isContentEditable) {
        document.execCommand('selectAll', false, null);
      }
    } catch (e) {
      // 有的元素不支持选区，聚焦成功就算填入前置完成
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
  return { found: true, tag: el.tagName.toLowerCase(), type, isPassword, isValueSettable, fieldMeta: fieldMetaOf(el) };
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
    } catch (e) {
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
    } catch (e) {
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
