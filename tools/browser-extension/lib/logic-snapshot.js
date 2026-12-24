// 浏览器扩展的纯逻辑·快照部分（无 DOM / chrome.* 依赖）：多框架快照合并、字符预算分页、
// uid 世代、语义查找（browser_find）、失效重锚。由原 lib/logic.js 拆出（行为零变化），合并进
// 同一份 globalThis.BrowserExtLogic；加载顺序见 sw.js / manifest.json。跨文件调用已导出的
// 纯函数时走 global.BrowserExtLogic.*（调用时已全部加载）。
(function (global) {
  'use strict';

  // 快照时间盒（纯函数）：软预算到达后停在已收集部分并标截断；硬上限是单帧遍历的绝对天花板。
  const SNAPSHOT_SOFT_BUDGET_MS = 1500;
  const SNAPSHOT_HARD_BUDGET_MS = 3000;
  function snapshotBudgetState(elapsedMs) {
    const elapsed = typeof elapsedMs === 'number' && Number.isFinite(elapsedMs) && elapsedMs > 0 ? elapsedMs : 0;
    if (elapsed >= SNAPSHOT_HARD_BUDGET_MS) return { phase: 'hard', exceeded: true };
    if (elapsed >= SNAPSHOT_SOFT_BUDGET_MS) return { phase: 'soft', exceeded: true };
    return { phase: 'within', exceeded: false };
  }

  // 多框架快照聚合（纯函数）：各框架元素规格合并成一份；主框架 uid 为 eN、子框架为 f{frameId}eN；
  // 默认**不按个数截断**（uid 必须覆盖整页，后面靠字符预算裁剪列表）；只有显式传 maxElements 才截断。
  // 行内保留 locatorPath 供 background 存 uid 映射（background 下发前删掉）。
  function mergeFrameSnapshots(frameResults, maxElements, startCounter) {
    const cap =
      typeof maxElements === 'number' && maxElements > 0 ? Math.floor(maxElements) : Number.POSITIVE_INFINITY;
    const list = Array.isArray(frameResults) ? frameResults : [];
    const elements = [];
    const frames = [];
    let counter = typeof startCounter === 'number' && startCounter > 0 ? Math.floor(startCounter) : 0;
    let truncated = false;
    let totalElements = 0;
    for (const fr of list) {
      const frameId = fr && typeof fr.frameId === 'number' ? fr.frameId : 0;
      const url = fr && typeof fr.url === 'string' ? fr.url : '';
      const reachable = !!(fr && fr.reachable);
      const specs = reachable && Array.isArray(fr.elements) ? fr.elements : [];
      totalElements += fr && typeof fr.totalElements === 'number' ? fr.totalElements : specs.length;
      if (fr && fr.truncated === true) truncated = true;
      let count = 0;
      for (const spec of specs) {
        if (!spec || typeof spec !== 'object' || global.BrowserExtLogic.isPasswordField(spec)) continue;
        if (elements.length >= cap) {
          truncated = true;
          continue;
        }
        counter += 1;
        const uid = frameId === 0 ? `e${counter}` : `f${frameId}e${counter}`;
        const row = global.BrowserExtLogic.serializeSnapshotElement(spec, uid);
        row.frameId = frameId;
        if (frameId !== 0) row.frameUrl = url;
        row.locatorPath = global.BrowserExtLogic.locatorCssPathForElement(spec);
        elements.push(row);
        count += 1;
      }
      frames.push({ frameId, url, reachable, count });
    }
    if (elements.length >= cap && totalElements > elements.length) truncated = true;
    return { elements, frames, truncated, totalElements };
  }

  // ------------------------------------------------------------------ 快照分页 / uid 世代

  // 快照列表的字符预算：只裁剪「列出」范围，不影响 uid 分配。按行估算（与平台格式化后的行宽接近）。
  // 默认值（disabled=false / viewport=true）不再进正文，所以每行只算 uid/role/name 与分隔符的固定开销；
  // 偏离默认值的那两个标记才计长度——估得准，同样的 9000 字符预算就能多列几个元素。
  const SNAPSHOT_CHAR_BUDGET = 9000;

  function estimateSnapshotRowChars(row) {
    const r = row && typeof row === 'object' ? row : {};
    let chars =
      8 +
      String(r.uid || '').length +
      String(r.role || r.tag || '').length +
      String(r.name || '').length +
      (r.type ? 8 + String(r.type).length : 0) +
      (r.kind === 'file' ? 12 + String(r.accept || '').length : 0) +
      (r.sensitive ? 6 : 0) +
      (r.isValueSettable ? 6 : 0) +
      (r.readOnly ? 6 : 0) +
      (r.disabled === true ? 14 : 0) +
      (r.inViewport === false ? 16 : 0) +
      (typeof r.frameId === 'number' && r.frameId !== 0 ? 14 : 0);
    return chars;
  }

  // 分页窗口（纯函数）：offset 只决定从第几个可交互元素开始列，uid 早已全量分配；
  // 预算到达时停在上一行，并给出 nextOffset 供下一次继续。
  // 同名标注（纯函数）：收集完之后只对重复出现的 name 打标（一遍计数 + 一遍打标，不逐行重算整页）；
  // 名字唯一的行不加字段，避免给快照正文和字符预算加噪音。
  function markDuplicateNames(rows) {
    const list = Array.isArray(rows) ? rows : [];
    const counts = new Map();
    for (const row of list) {
      const name = String((row && row.name) || '').trim();
      if (name) counts.set(name, (counts.get(name) || 0) + 1);
    }
    const seen = new Map();
    return list.map((row) => {
      const name = String((row && row.name) || '').trim();
      const dupTotal = name ? counts.get(name) || 0 : 0;
      if (dupTotal < 2) return row;
      const dupIndex = (seen.get(name) || 0) + 1;
      seen.set(name, dupIndex);
      return { ...row, dupIndex, dupTotal };
    });
  }

  function snapshotPageWindow(rows, opts) {
    const list = Array.isArray(rows) ? rows : [];
    const o = opts && typeof opts === 'object' ? opts : {};
    const total = list.length;
    const offset = Number.isFinite(o.offset) && o.offset > 0 ? Math.floor(o.offset) : 0;
    const limit = Number.isFinite(o.limit) && o.limit > 0 ? Math.floor(o.limit) : Number.POSITIVE_INFINITY;
    const budget = Number.isFinite(o.budgetChars) && o.budgetChars > 0 ? Math.floor(o.budgetChars) : SNAPSHOT_CHAR_BUDGET;
    const out = [];
    let used = 0;
    let i = offset;
    const offsetOutOfRange = total > 0 && offset >= total;
    for (; i < total && out.length < limit; i += 1) {
      const cost = estimateSnapshotRowChars(list[i]);
      if (out.length > 0 && used + cost > budget) break;
      out.push(list[i]);
      used += cost;
    }
    const nextOffset = i < total ? i : null;
    return {
      rows: out,
      offset,
      endOffset: i,
      nextOffset,
      total,
      hasMore: nextOffset != null,
      budgetLimited: nextOffset != null && out.length < limit,
      offsetOutOfRange,
    };
  }

  // uid 世代：uid 尾部带 g<世代号>（e12g3 / f2e7g3）。旧世代 uid 直接判过期，避免与新元素同名误点。
  function uidGenerationOf(uid) {
    const match = /g(\d+)$/.exec(String(uid == null ? '' : uid));
    return match ? Number(match[1]) : null;
  }

  function applyUidGeneration(rows, generation) {
    const gen = Number.isInteger(generation) && generation > 0 ? generation : 1;
    return (Array.isArray(rows) ? rows : []).map((row) => ({ ...row, uid: `${row.uid}g${gen}` }));
  }

  // 元素身份指纹：role + 可访问名称 + 定位路径（不用坐标）。同代重取快照时指纹一致就沿用世代号。
  function snapshotRowFingerprint(row) {
    const r = row && typeof row === 'object' ? row : {};
    const name = typeof r.name === 'string' && r.name ? r.name : global.BrowserExtLogic.elementName(r);
    return [String(r.role || '').toLowerCase(), name, String(r.locatorPath || '')].join('|');
  }

  // uid 查找（纯函数）：命中返回 locator；未命中时区分「上一版快照的 uid」与「根本不存在的 uid」。
  function classifyUidLookup(record, uid) {
    const rec = record && typeof record === 'object' ? record : null;
    const locator = rec && rec.uids ? rec.uids[uid] : undefined;
    if (locator) return { ok: true, locator };
    const generation = uidGenerationOf(uid);
    const current = rec && Number.isInteger(rec.generation) ? rec.generation : null;
    if (generation != null && current != null && generation !== current) {
      return { ok: false, code: 'stale_generation', generation, current };
    }
    return { ok: false, code: 'stale_uid' };
  }

  // 世代决策（纯函数）：previous 是上一次快照落盘的 { generation, fingerprints }，
  // counterGeneration 是该标签页的世代计数器（pibot:uidgen:<tabId>，见 sw/state.js）。
  // 计数器跨导航保留：导航清掉 uid 表时把它推进到「旧文档最后一代 + 1」，新文档第一次取快照
  // 直接消费这个号，而不是从 1 重新开始（#842：导航前后同一元素的 uid 字符串完全相同，
  // 旧 uid 会解析成功并点到新页元素，stale 检测形同虚设）。
  // 规则：base = max(计数器, 上一份记录的世代)；没有上一份记录时返回 base（导航预留的号，
  // 全新标签页 base 为 0 → 第 1 代）；有记录且世代 == base、行指纹完全一致才沿用，否则 base + 1。
  // 记录世代 < base（导航推进了计数器，但旧记录没删掉/删失败）时绝不沿用：那些 uid 属于旧文档。
  function planSnapshotGeneration(previous, rows, counterGeneration) {
    const prev = previous && typeof previous === 'object' ? previous : null;
    const counter = Number.isInteger(counterGeneration) && counterGeneration > 0 ? counterGeneration : 0;
    const prevGen = prev && Number.isInteger(prev.generation) && prev.generation > 0 ? prev.generation : 0;
    const base = Math.max(counter, prevGen);
    const prevFingerprints =
      prev && prev.fingerprints && typeof prev.fingerprints === 'object' ? prev.fingerprints : null;
    const list = Array.isArray(rows) ? rows : [];
    const fingerprints = {};
    let complete = true;
    for (const row of list) {
      if (!row || typeof row !== 'object' || !row.uid) {
        complete = false;
        continue;
      }
      fingerprints[row.uid] = snapshotRowFingerprint(row);
    }
    if (!prev) return { generation: Math.max(base, 1), reused: false, fingerprints };
    if (!prevGen || !prevFingerprints || !complete) {
      return { generation: base + 1, reused: false, fingerprints };
    }
    const prevKeys = Object.keys(prevFingerprints);
    const currentKeys = Object.keys(fingerprints);
    let same = prevKeys.length === currentKeys.length;
    if (same) {
      for (const key of currentKeys) {
        if (prevFingerprints[key] !== fingerprints[key]) {
          same = false;
          break;
        }
      }
    }
    if (same && prevGen === base) return { generation: base, reused: true, fingerprints };
    return { generation: base + 1, reused: false, fingerprints };
  }

  // ------------------------------------------------------------------ 语义查找

  function containsLoose(haystack, needle) {
    const text = global.BrowserExtLogic.normalizeOptionText(needle);
    return !!text && global.BrowserExtLogic.normalizeOptionText(haystack).includes(text);
  }

  function findRowMatches(row, criteria) {
    const r = row && typeof row === 'object' ? row : {};
    const c = criteria && typeof criteria === 'object' ? criteria : {};
    if (typeof c.text === 'string' && c.text.trim()) {
      if (!containsLoose(r.text || '', c.text)) return false;
    }
    if (typeof c.role === 'string' && c.role.trim()) {
      if (String(r.role || '').toLowerCase() !== c.role.trim().toLowerCase()) return false;
    }
    if (typeof c.label === 'string' && c.label.trim()) {
      const labelText = [r.labelText, r.ariaLabel].filter(Boolean).join(' | ');
      if (!containsLoose(labelText, c.label)) return false;
    }
    if (typeof c.placeholder === 'string' && c.placeholder.trim()) {
      if (!containsLoose(r.placeholder || '', c.placeholder)) return false;
    }
    if (typeof c.testid === 'string' && c.testid.trim()) {
      const ids = [r.testId, r.testid, r.dataTestId].filter(Boolean).map(String);
      const wanted = c.testid.trim();
      if (!ids.some((id) => id === wanted || containsLoose(id, wanted))) return false;
    }
    return true;
  }

  // 「附近行文本」：最近的祖先行文本，做一次性空白清理后截断。同名按钮光看名字分不出第几行，
  // 模型靠这一行文本才知道点的是哪条记录。
  const NEARBY_TEXT_MAX = 40;

  function nearbyRowText(value) {
    const text = String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
    return text.length > NEARBY_TEXT_MAX ? text.slice(0, NEARBY_TEXT_MAX).trim() : text;
  }

  function summarizeFindRow(row) {
    const r = row && typeof row === 'object' ? row : {};
    return {
      uid: String(r.uid || ''),
      tag: String(r.tag || '').toLowerCase(),
      role: String(r.role || ''),
      name: global.BrowserExtLogic.elementName(r).slice(0, 120),
      text: String(r.text || '').replace(/\s+/g, ' ').trim().slice(0, 120),
      type: String(r.type || ''),
      disabled: r.disabled === true,
      isValueSettable: global.BrowserExtLogic.isValueSettableField(r),
      inViewport: r.inViewport === true,
      testId: String(r.testId || ''),
      nearby: nearbyRowText(r.rowText || r.nearby),
      ...(r.via === 'text-fallback'
        ? {
            via: 'text-fallback',
            ...(typeof r.fallbackMatch === 'string' && r.fallbackMatch ? { fallbackMatch: r.fallbackMatch } : {}),
          }
        : {}),
    };
  }

  // 查找（纯函数）：所有给定字段取交集；最多返回 limit 条，同时给出总命中数。
  // 每条带「匹配 i/N」（按文档顺序，N 是真实命中数）：同名结果靠序号区分，避免点错。
  function matchFindRows(rows, criteria, limit) {
    const list = Array.isArray(rows) ? rows : [];
    const max = Number.isFinite(limit) && limit > 0 ? Math.min(50, Math.floor(limit)) : 10;
    const matched = [];
    let totalMatched = 0;
    for (const row of list) {
      if (!row || typeof row !== 'object') continue;
      if (!findRowMatches(row, criteria)) continue;
      totalMatched += 1;
      if (matched.length < max) matched.push(summarizeFindRow(row));
    }
    for (let i = 0; i < matched.length; i += 1) {
      matched[i].matchIndex = i + 1;
      matched[i].matchTotal = totalMatched;
    }
    return { matches: matched, totalMatched, limited: totalMatched > matched.length };
  }

  // 零命中的相近候选：同文本前缀优先，其次同 role 前几个；最多 3 条。
  function suggestFindRows(rows, criteria, max) {
    const list = Array.isArray(rows) ? rows : [];
    const c = criteria && typeof criteria === 'object' ? criteria : {};
    const limit = Number.isFinite(max) && max > 0 ? Math.floor(max) : 3;
    const out = [];
    const seen = new Set();
    const push = (row) => {
      if (!row || out.length >= limit) return;
      const uid = String(row.uid || '');
      if (!uid || seen.has(uid)) return;
      seen.add(uid);
      out.push(summarizeFindRow(row));
    };
    const text = typeof c.text === 'string' ? global.BrowserExtLogic.normalizeOptionText(c.text) : '';
    if (text) {
      for (const row of list) {
        const name = global.BrowserExtLogic.normalizeOptionText(global.BrowserExtLogic.elementName(row));
        const visible = global.BrowserExtLogic.normalizeOptionText(row.text || '');
        if ((name && name.startsWith(text)) || (visible && visible.startsWith(text))) push(row);
      }
    }
    const role = typeof c.role === 'string' ? c.role.trim().toLowerCase() : '';
    if (role) {
      for (const row of list) {
        if (String(row.role || '').toLowerCase() === role) push(row);
      }
    }
    return out;
  }

  // ------------------------------------------------------------------ 引用失效重锚

  // 记录的锚点：role + 可访问名 + DOM 路径（不用坐标，重渲染后仍可对照）。
  function snapshotAnchorForRow(row) {
    const r = row && typeof row === 'object' ? row : {};
    return {
      role: String(r.role || ''),
      name: String(r.name || ''),
      path: String(r.locatorPath || ''),
      tag: String(r.tag || ''),
      frameId: typeof r.frameId === 'number' ? r.frameId : 0,
    };
  }

  // 重锚（纯函数）：最新快照里按 role + 可访问名找；同名多个时只接受「路径也唯一对上」的那一个。
  // 零命中 / 多命中都判过期——宁可让 Bot 重取快照，也不要在同页两个「提交」里点错一个。
  function reanchorDecision(anchor, rows) {
    const a = anchor && typeof anchor === 'object' ? anchor : null;
    const list = Array.isArray(rows) ? rows : [];
    const name = global.BrowserExtLogic.normalizeNameForMatch(a && a.name);
    const role = global.BrowserExtLogic.normalizeNameForMatch(a && a.role);
    const path = String((a && a.path) || '');
    if (!a || !name) {
      return { ok: false, code: 'no_match', matchedBy: '', count: 0, candidateCount: 0 };
    }
    const sameName = list.filter(
      (row) => row && global.BrowserExtLogic.normalizeNameForMatch(row.name) === name && global.BrowserExtLogic.normalizeNameForMatch(row.role) === role,
    );
    if (sameName.length === 1) {
      return {
        ok: true,
        code: 'ok',
        matchedBy: path && String(sameName[0].locatorPath || '') === path ? 'name+path' : 'name',
        count: 1,
        candidateCount: 1,
        row: sameName[0],
      };
    }
    if (sameName.length > 1) {
      const byPath = sameName.filter((row) => path && String(row.locatorPath || '') === path);
      if (byPath.length === 1) {
        return { ok: true, code: 'ok', matchedBy: 'name+path', count: 1, candidateCount: sameName.length, row: byPath[0] };
      }
      return { ok: false, code: 'ambiguous', matchedBy: '', count: 0, candidateCount: sameName.length };
    }
    return { ok: false, code: 'no_match', matchedBy: '', count: 0, candidateCount: 0 };
  }

  global.BrowserExtLogic = Object.assign(global.BrowserExtLogic || {}, {
    SNAPSHOT_SOFT_BUDGET_MS,
    SNAPSHOT_HARD_BUDGET_MS,
    snapshotBudgetState,
    mergeFrameSnapshots,
    SNAPSHOT_CHAR_BUDGET,
    estimateSnapshotRowChars,
    snapshotPageWindow,
    uidGenerationOf,
    classifyUidLookup,
    applyUidGeneration,
    snapshotRowFingerprint,
    planSnapshotGeneration,
    findRowMatches,
    matchFindRows,
    suggestFindRows,
    summarizeFindRow,
    NEARBY_TEXT_MAX,
    nearbyRowText,
    markDuplicateNames,
    snapshotAnchorForRow,
    reanchorDecision,
  });
})(globalThis);
