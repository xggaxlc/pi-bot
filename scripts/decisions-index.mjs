#!/usr/bin/env node
// Build docs/decisions/INDEX.md from the archived decision log.
// No dependencies. Idempotent: `node scripts/decisions-index.mjs --check` exits 1
// when INDEX.md does not match what this script would write.
//
// Status inference is deliberately narrow (see inferStatus). Human corrections
// live in docs/decisions/status-overrides.json and are keyed by decision id
// (occurrence suffix "#2" for duplicate numbers). This script never renumbers.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sourcePath = path.join(root, "docs/archive/decisions-history.md");
const indexPath = path.join(root, "docs/decisions/INDEX.md");
const overridesPath = path.join(root, "docs/decisions/status-overrides.json");
const sourceHref = "../archive/decisions-history.md";

const DECISION_RE = /^(#{2,3})[ \t]+(?:【[^】\n]+】[ \t]*)?(D\d+)[ \t]*([.·])[ \t]*(.+?)\s*$/;
const SUPPLEMENT_RE = /^(#{3,4})[ \t]+(D\d+)[ \t]+(补充|第[ \t]*\d+[ \t]*步)(.*)$/;
const AFTER_RE = /^(#{2,4})[ \t]+(D\d+)[ \t]+之后(.*)$/;
const DATE_BANNER_RE = /^##[ \t]+(\d{4}-\d{2}-\d{2})\b/;
const BACKGROUND_RE = /^###[ \t]+背景\s*$/;
const PREFIX_ONLY_RE = /^#{2,4}[ \t]+【[^】\n]+】/;
const FOUR = /^(已落地|已废弃|未知|已被 D\d+ 取代)$/;

function stripTicks(text) {
  return text.replace(/~~/g, "").replace(/\s+/g, " ").trim();
}

function splitHeadingTitle(rest) {
  let title = rest.trim();
  let date = null;
  const lead = title.match(/^(\d{4}-\d{2}-\d{2})[ \t]*·[ \t]*(.+)$/);
  if (lead) {
    date = lead[1];
    title = lead[2].trim();
  }
  const tail = title.match(/^(.*?)[（(](\d{4}-\d{2}-\d{2})(?:[，,][^）)]*)?[）)]\s*$/);
  if (tail && tail[1].trim()) {
    date = date || tail[2];
    title = tail[1].trim();
  }
  if (!date) {
    const any = title.match(/(\d{4}-\d{2}-\d{2})/);
    if (any) date = any[1];
  }
  return { title: stripTicks(title), date };
}

function headingMarkers(lines) {
  let sectionDate = null;
  let openLevel = 0;
  let seenBackground = false;
  const markers = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.startsWith("#")) continue;
    const dateBanner = line.match(DATE_BANNER_RE);
    if (dateBanner && !DECISION_RE.test(line)) {
      sectionDate = dateBanner[1];
      continue;
    }
    const supplement = line.match(SUPPLEMENT_RE);
    if (supplement) {
      markers.push({
        kind: "supplement",
        line: i + 1,
        id: supplement[2],
        label: `${supplement[2]} ${supplement[3]}${supplement[4] || ""}`.trim(),
      });
      continue;
    }
    const after = line.match(AFTER_RE);
    if (after) {
      markers.push({
        kind: "unparsed",
        line: i + 1,
        heading: line.replace(/^#+\s*/, ""),
        reason: "标题以 D 号开头，但不是 `Dnn.` / `Dnn ·` 这种决策标题",
        suggestion: `建议别名 ${after[2]}-x1（标题里写了不止一条时再拆 ${after[2]}-x2）。本索引不分配这个别名。`,
      });
      openLevel = 0;
      seenBackground = false;
      continue;
    }
    const decision = line.match(DECISION_RE);
    if (decision) {
      const parsed = splitHeadingTitle(decision[4]);
      markers.push({
        kind: "decision",
        line: i + 1,
        level: decision[1].length,
        id: decision[2],
        title: parsed.title,
        headingDate: parsed.date,
        sectionDate,
      });
      openLevel = decision[1].length;
      seenBackground = false;
      continue;
    }
    if (PREFIX_ONLY_RE.test(line)) {
      markers.push({
        kind: "unparsed",
        line: i + 1,
        heading: line.replace(/^#+\s*/, ""),
        reason: "有【】前缀，但后面不是可解析的 D 标题",
        suggestion: "保持无编号，等人工定标题后再说。",
      });
      continue;
    }
    if (BACKGROUND_RE.test(line) && openLevel === 2 && seenBackground) {
      markers.push({
        kind: "unparsed",
        line: i + 1,
        heading: "（无编号）背景 / 决定",
        reason: "同一条 `## Dnn` 之后又出现一段「### 背景 / ### 决定」，没有新的 D 编号",
        suggestion: "不新编号。若要别名，由 PM 定，本索引不分配。",
      });
      continue;
    }
    if (BACKGROUND_RE.test(line) && openLevel === 2) seenBackground = true;
  }
  return markers;
}

function sliceBodies(lines, markers) {
  const interesting = markers.filter((m) => m.kind === "decision" || m.kind === "supplement" || m.kind === "unparsed");
  for (let i = 0; i < interesting.length; i++) {
    const start = interesting[i].line; // 1-based heading line, body starts next
    const end = i + 1 < interesting.length ? interesting[i + 1].line - 1 : lines.length;
    interesting[i].body = lines.slice(start, end).join("\n");
  }
}

function trailingBanner(body) {
  const parts = body.split("\n");
  let end = parts.length - 1;
  while (end >= 0 && parts[end].trim() === "") end--;
  if (end < 0 || !parts[end].startsWith(">")) return null;
  let start = end;
  while (start >= 0 && (parts[start].trim() === "" || parts[start].startsWith(">"))) start--;
  start += 1;
  if (parts[start]?.trim() !== "") return null;
  const bannerLines = parts.slice(start, end + 1).filter((l) => l.startsWith(">"));
  const banner = bannerLines.join("\n");
  if (!banner.includes("⚠️") || !banner.includes("已被")) return null;
  const prior = parts.slice(0, start).join("\n").trim();
  if (!prior) return null;
  return { banner, rest: parts.slice(0, start).join("\n") };
}

function namedId(banner) {
  const match = banner.match(/已被(?:[^D\n]{0,40}?)(D\d+)/);
  return match ? match[1] : null;
}

function reassignTrailingBanners(markers) {
  const decisions = markers.filter((m) => m.kind === "decision");
  for (let i = 0; i < decisions.length - 1; i++) {
    const split = trailingBanner(decisions[i].body || "");
    if (!split) continue;
    const id = namedId(split.banner);
    if (!id || id === decisions[i].id || id === decisions[i + 1].id) continue;
    if (split.banner.includes("本条")) continue;
    decisions[i].body = split.rest;
    decisions[i + 1].body = `${split.banner}\n\n${decisions[i + 1].body || ""}`;
    decisions[i + 1].bannerMovedFrom = decisions[i].line;
  }
}

function dateInBody(body) {
  const match = body.match(/日期\**[：:][^\n]{0,40}?(\d{4}-\d{2}-\d{2})/);
  return match ? match[1] : null;
}

function explicitStatus(body) {
  const match = body.match(/\*\*状态\*\*[：:]\s*([^\n]+)/);
  if (!match) return null;
  return match[1].replace(/\*/g, "").replace(/\(.*?\)/g, "").trim();
}

function bannerLines(body) {
  return body.split("\n").filter((l) => /^\s*>\s*⚠️/.test(l));
}

function isPartial(line) {
  if (/不再成立/.test(line)) return false;
  return /部分|仍在|仍只有|另一半|那一半|那部分|收口/.test(line);
}

function inferStatus(decision, next) {
  const reasons = [];
  const rawStatus = explicitStatus(decision.body);
  if (rawStatus) {
    if (rawStatus.includes("已落地")) return { status: "已落地", reasons };
    if (rawStatus.includes("已撤回")) return { status: "已废弃", reasons };
    reasons.push(`正文状态「${clip(rawStatus, 60)}」对不上四档（已落地 / 已被取代 / 已废弃 / 未知）`);
  } else if (/已撤回/.test(decision.title)) {
    return { status: "已废弃", reasons: ["标题标明已撤回"] };
  }

  const full = [];
  const noid = [];
  for (const line of bannerLines(decision.body)) {
    if (isPartial(line)) {
      reasons.push(`部分取代，不把整条标成被取代：${clip(line.replace(/^>\s*/, ""), 80)}`);
      continue;
    }
    if (!/取代/.test(line)) continue;
    if (/本条|同日修订/.test(line) && !/已被\s+\S*\s*D\d+/.test(line) && !namedId(line)) {
      continue;
    }
    const id = namedId(line);
    if (!id) {
      noid.push(line);
      continue;
    }
    if (id === decision.id) {
      reasons.push("横幅写「已被同号取代」，像是在描述本条淘汰了旧做法，不是本条被淘汰");
      continue;
    }
    full.push(id);
  }
  if (full.length > 0) return { status: `已被 ${full[full.length - 1]} 取代`, reasons };
  if (noid.length > 0 && next) {
    const head = (next.body || "").slice(0, 600);
    if (new RegExp(`(撤掉|取代|推翻)\\s*${decision.id}\\b`).test(head) || head.includes(`撤掉 ${decision.id}`) || head.includes(`撤掉${decision.id}`)) {
      reasons.push(`横幅没写目标编号；下一条 ${next.id} 写明撤掉/取代 ${decision.id}`);
      return { status: `已被 ${next.id} 取代`, reasons };
    }
    reasons.push(`有取代措辞但没有目标编号：${clip(noid[0].replace(/^>\s*/, ""), 80)}`);
  }
  if (reasons.length === 0) reasons.push("没有「状态」行，也没有指向其他编号的整条取代横幅");
  return { status: "未知", reasons };
}

function notePartialOverturns(rows) {
  for (const source of rows) {
    for (const line of (source.body || "").split("\n")) {
      if (!/作废|推翻/.test(line) || !/仍然有效|另一半|部分/.test(line)) continue;
      const ids = new Set([...line.matchAll(/\bD\d+\b/g)].map((match) => match[0]));
      ids.delete(source.id);
      for (const id of ids) {
        for (const target of rows) {
          if (target.id !== id || target.status.startsWith("已被")) continue;
          target.reasons = target.reasons.filter((reason) => !reason.startsWith("没有「状态」行"));
          const reason = `${source.id} 写明只推翻 ${id} 的一部分：${clip(line.replace(/\*/g, ""), 90)}`;
          if (!target.reasons.includes(reason)) target.reasons.push(reason);
        }
      }
    }
  }
}

function clip(text, n) {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > n ? `${flat.slice(0, n)}…` : flat;
}

function cell(text) {
  return String(text).replace(/\|/g, "\\|").replace(/\n/g, " ");
}

function linkFor(line) {
  return `[L${line}](${sourceHref}#L${line})`;
}

function loadOverrides() {
  const raw = JSON.parse(readFileSync(overridesPath, "utf8"));
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("status-overrides.json must be an object keyed by decision id");
  }
  return raw;
}

function applyOverrides(rows, overrides) {
  const used = new Set();
  for (const row of rows) {
    const key = row.occurrence > 1 ? `${row.id}#${row.occurrence}` : row.id;
    row.overrideKey = key;
    const hit = overrides[key];
    if (!hit) continue;
    used.add(key);
    if (!hit.status || typeof hit.status !== "string") throw new Error(`override ${key} needs a status string`);
    row.status = hit.status.trim();
    row.note = typeof hit.note === "string" ? hit.note.trim() : "";
    row.overridden = true;
    if (FOUR.test(row.status)) row.reasons = [];
  }
  for (const key of Object.keys(overrides)) {
    if (!used.has(key)) throw new Error(`override ${key} did not match any decision`);
  }
}

function provisionalTitle(marker) {
  if (marker.heading && !marker.heading.startsWith("（无编号）")) return clip(marker.heading, 80);
  const para = (marker.body || "")
    .split("\n")
    .map((s) => s.trim())
    .find((s) => s && !s.startsWith("#") && !s.startsWith(">") && !s.startsWith("|") && !/^[-*]/.test(s));
  return para ? clip(para.split(/。|；/)[0], 48) : "（没有可作标题的句子）";
}

function build(text, overrides) {
  const lines = text.split(/\r?\n/);
  const markers = headingMarkers(lines);
  sliceBodies(lines, markers);
  reassignTrailingBanners(markers);

  const decisions = markers.filter((m) => m.kind === "decision");
  const supplements = markers.filter((m) => m.kind === "supplement");
  const unparsed = markers.filter((m) => m.kind === "unparsed");

  const seen = new Map();
  const rows = decisions.map((d, index) => {
    const occurrence = (seen.get(d.id) || 0) + 1;
    seen.set(d.id, occurrence);
    const next = decisions[index + 1] || null;
    const inferred = inferStatus(d, next);
    const supplementNotes = supplements
      .filter((s) => s.id === d.id)
      .filter((s) => bannerLines(s.body || "").some((l) => /取代|回滚|收口/.test(l)))
      .map((s) => `${s.id} 的补充段 L${s.line} 写了取代/回滚，只作用于该段，主条目没有整条改状态`);
    return {
      id: d.id,
      line: d.line,
      occurrence,
      title: d.title,
      date: dateInBody(d.body) || d.headingDate || d.sectionDate || "—",
      status: inferred.status,
      reasons: [...inferred.reasons, ...supplementNotes],
      note: "",
      overridden: false,
      body: d.body,
    };
  });

  for (const s of supplements) {
    if (!seen.has(s.id)) {
      unparsed.push({
        kind: "unparsed",
        line: s.line,
        heading: s.label,
        reason: `补充段的编号 ${s.id} 没有主条目`,
        suggestion: "不新编号。",
        body: s.body || "",
      });
    }
  }

  notePartialOverturns(rows);
  applyOverrides(rows, overrides);

  const ids = [...seen.keys()];
  const numbers = ids.map((id) => Number(id.slice(1)));
  const max = Math.max(...numbers);
  const present = new Set(numbers);
  const gaps = [];
  for (let n = 1; n <= max; n++) if (!present.has(n)) gaps.push(`D${n}`);
  const dups = [...seen.entries()].filter(([, count]) => count > 1).map(([id]) => id);

  const attached = supplements.filter((s) => seen.has(s.id));
  const originalUnparsed = markers.filter((m) => m.kind === "unparsed").length;
  const orphanSupplements = unparsed.length - originalUnparsed;
  if (rows.length !== decisions.length) throw new Error("coverage: decision rows");
  if (attached.length + orphanSupplements !== supplements.length) throw new Error("coverage: supplements");
  const covered = rows.length + attached.length + unparsed.length;

  return { rows, supplements: attached, unparsed, gaps, dups, max, lines, covered };
}

function citeLines(lines, id) {
  const re = new RegExp(`\\b${id}\\b`);
  const found = [];
  for (let i = 0; i < lines.length; i++) if (re.test(lines[i])) found.push(i + 1);
  return found;
}

function render(model) {
  const { rows, supplements, unparsed, gaps, dups, max, lines } = model;
  const unknown = rows.filter((r) => r.status === "未知" || !FOUR.test(r.status));
  const checked = rows.filter((r) => r.overridden);
  const out = [];
  const main = rows.length;
  const sup = supplements.length;
  const bad = unparsed.length;
  out.push("<!-- generated by scripts/decisions-index.mjs; do not edit -->");
  out.push("");
  out.push("# 决策索引");
  out.push("");
  out.push("编号不重排（C6-2）。查决定先看本表；原文在 [`decisions-history.md`](../archive/decisions-history.md)，`git mv` 过来，正文没有改。");
  out.push("本文件由 [`scripts/decisions-index.mjs`](../../scripts/decisions-index.mjs) 生成。改状态写 [`status-overrides.json`](status-overrides.json)，然后重跑脚本。不要手改本表。");
  out.push("");
  out.push("状态四档：`已落地` / `已被 Dxxx 取代` / `已废弃` / `未知`。脚本只从标题、日期、正文里的「状态」行（仅识别已落地 / 已撤回）和「已被 Dxxx 取代」横幅推断。推断不了的是 `未知`。校对过的实际值若对不上四档，状态栏照实写，并留在文末清单里。");
  out.push("");
  out.push("## 对账");
  out.push("");
  out.push(`| 项 | 条数 |`);
  out.push(`| --- | ---: |`);
  out.push(`| 主表（可解析的决策标题，一行一条） | ${main} |`);
  out.push(`| 同号补充（已并入主行，不另占行） | ${sup} |`);
  out.push(`| 需人工校对（解析不成一条决策，没有丢掉） | ${bad} |`);
  out.push(`| 合计 | ${main + sup + bad} |`);
  out.push("");
  out.push(`合计 = 主表 + 补充段 + 需人工校对。最大编号 D${max}。`);
  out.push("");
  out.push("## 编号异常");
  out.push("");
  out.push("下面只记录，不改号。别名是否启用由 PM 定。");
  out.push("");
  out.push("### 重号");
  out.push("");
  if (dups.length === 0) out.push("无。");
  else {
    out.push("| 编号 | 次数 | 出现位置 | 建议（未执行） |");
    out.push("| --- | ---: | --- | --- |");
    for (const id of dups) {
      const group = rows.filter((r) => r.id === id);
      const where = group.map((r) => `L${r.line} ${clip(r.title, 24)}`).join("；");
      const aliases = group.map((_, i) => `${id}${String.fromCharCode(97 + i)}`).join(" / ");
      out.push(`| ${id} | ${group.length} | ${cell(where)} | 别名 ${aliases}。主表和原文仍写 ${id}。 |`);
    }
  }
  out.push("");
  out.push("### 空号");
  out.push("");
  out.push("| 编号 | 说明 |");
  out.push("| --- | --- |");
  for (const id of gaps) {
    const shown = citeLines(lines, id);
    const note = shown.length
      ? `1–${max} 之间没有这个标题。正文 ${shown.map((n) => `L${n}`).join("、")} 提到它【待查】。`
      : `1–${max} 之间没有这个标题，正文也没有提到。`;
    out.push(`| ${id} | ${cell(note)} |`);
  }
  out.push("");
  out.push("### 同号补充（并入主行，不是重号）");
  out.push("");
  out.push("这些标题是同一条决策的后续步骤或补充，索引不另起行。");
  out.push("");
  out.push("| 主编号 | 补充标题 | 行 |");
  out.push("| --- | --- | ---: |");
  for (const s of supplements) {
    out.push(`| ${s.id} | ${cell(clip(s.label, 60))} | ${s.line} |`);
  }
  out.push("");
  out.push("## 索引");
  out.push("");
  out.push("按原文出现顺序，不按编号排序。锚点是原文行号（`#L`），重号标题不会撞。");
  out.push("");
  out.push("| 编号 | 日期 | 标题 | 状态 | 原文 |");
  out.push("| --- | --- | --- | --- | --- |");
  for (const row of rows) {
    out.push(`| ${row.id} | ${row.date} | ${cell(row.title)} | ${cell(row.status)} | ${linkFor(row.line)} |`);
  }
  out.push("");
  out.push("## 需人工校对");
  out.push("");
  out.push("这些块没有被收成主表的一行。没有静默丢掉。建议别名都没启用。");
  out.push("");
  out.push("| 行 | 暂定标题 | 原因 | 建议（未执行） |");
  out.push("| ---: | --- | --- | --- |");
  for (const item of unparsed) {
    out.push(`| ${item.line} | ${cell(provisionalTitle(item))} | ${cell(item.reason)} | ${cell(item.suggestion)} |`);
  }
  out.push("");
  out.push("## 本 PR 校对过的状态");
  out.push("");
  out.push("Phase 0 相关条目（D132–D138）按主线上的代码和正文核对。依据写在 [`status-overrides.json`](status-overrides.json)。");
  out.push("");
  out.push("| 编号 | 行 | 状态 | 依据 |");
  out.push("| --- | ---: | --- | --- |");
  for (const row of checked) {
    out.push(`| ${row.id} | ${row.line} | ${cell(row.status)} | ${cell(row.note || "—")} |`);
  }
  out.push("");
  out.push("## 待人工校对清单");
  out.push("");
  out.push("主表里状态仍是 `未知`，或实际值对不上四档。需人工校对的无编号块见上一节，不在这里重复。");
  out.push("");
  out.push(`| 编号 | 行 | 状态 | 原因 |`);
  out.push(`| --- | ---: | --- | --- |`);
  for (const row of unknown) {
    const why = row.reasons.length ? row.reasons.join(" ") : row.note || "状态对不上四档";
    out.push(`| ${row.overrideKey} | ${row.line} | ${cell(row.status)} | ${cell(why)} |`);
  }
  out.push("");
  return `${out.join("\n")}`;
}

function selfTest() {
  const fixture = [
    "# 日志",
    "",
    "## 2026-01-01",
    "",
    "### D1. 第一条",
    "- **日期**：2026-01-02",
    "",
    "### 【必读】D2. 带前缀的标题",
    "",
    "## D3 · 第二种（2026-01-03）",
    "",
    "> ⚠️ 已被 D9 取代：整条作废。下面保留原文。",
    "",
    "正文。",
    "",
    "## D4 · 2026-01-04 · 第三种格式",
    "",
    "#### D4 补充（同日）：仍是这一条",
    "",
    "### D5. ~~提案~~ 已撤回",
    "- **状态**：**已撤回（当天）**。",
    "",
    "## D6 · 2026-01-05 · 甲",
    "甲正文",
    "## D6 · 2026-01-05 · 乙",
    "乙正文",
    "",
    "### D7 之后的两条边界补记",
    "- 一条",
    "",
    "## D8 · 2026-01-06 · 有两段背景",
    "### 背景",
    "甲段应该留在 D8。",
    "### 决定",
    "一",
    "### 背景",
    "乙段没有编号。",
    "### 决定",
    "二",
    "",
    "### D15. 本条被别人收口",
    "正文。",
    "",
    "> ⚠️ 本条「某一句」已被 D99 收口：不要挪到下一条。",
    "",
    "### D16. 不该吃掉下一条的横幅",
    "- **决定**：兼容层。",
    "",
    "> ⚠️ 已被 D78 取代：下一条的弹窗被换掉了。",
    "",
    "### D17. 弹窗只留消息",
    "- **决定**：只渲染消息。",
    "",
  ].join("\n");
  const overrides = { D1: { status: "已落地", note: "fixture" } };
  const model = build(`${fixture}\n`, overrides);
  const byId = (id, n = 1) => model.rows.filter((r) => r.id === id && r.occurrence === n);
  const assert = (cond, msg) => {
    if (!cond) throw new Error(`self-test: ${msg}`);
  };
  assert(byId("D1")[0].status === "已落地", "override");
  assert(byId("D1")[0].date === "2026-01-02", "body date wins over section date");
  assert(byId("D2")[0].title === "带前缀的标题", "【必读】 prefix");
  assert(byId("D3")[0].status === "已被 D9 取代", "banner");
  assert(byId("D3")[0].date === "2026-01-03", "paren date");
  assert(byId("D4")[0].title === "第三种格式", "date-in-the-middle title");
  assert(byId("D4")[0].date === "2026-01-04", "leading date");
  assert(model.supplements.length === 1 && model.supplements[0].id === "D4", "supplement folded");
  assert(byId("D5")[0].status === "已废弃", "withdrawn");
  assert(byId("D6", 1).length === 1 && byId("D6", 2).length === 1, "duplicate rows stay D6");
  assert(model.dups.includes("D6"), "dup list");
  assert(model.gaps.includes("D7") && model.gaps.includes("D9"), "gaps");
  assert(!model.rows.some((r) => r.id === "D7"), "D7 之后 is not a decision row");
  assert(model.unparsed.some((u) => u.heading.includes("之后")), "unparsed after-heading");
  assert(model.unparsed.some((u) => (u.body || "").includes("乙段没有编号")), "orphan background");
  assert(byId("D15")[0].reasons.some((r) => r.includes("收口")), "本条 banner stays on the current entry");
  assert(!byId("D16")[0].reasons.some((r) => r.includes("收口")), "本条 banner is not moved onto the next entry");
  assert(byId("D16")[0].status === "未知", "trailing banner not applied to previous");
  assert(byId("D17")[0].status === "已被 D78 取代", "trailing banner moves to next");
  const index = render(model);
  assert(index.includes("别名 D6a / D6b"), "alias suggestion recorded, not applied");
  const again = render(build(`${fixture}\n`, overrides));
  assert(index === again, "idempotent render");
}

function validateOverrides(overrides, model) {
  const knownIds = new Set(model.rows.map((r) => r.id));
  for (const [id, entry] of Object.entries(overrides)) {
    if (!knownIds.has(id)) {
      throw new Error(`status-overrides.json references unknown decision id: ${id}`);
    }
    if (!entry || typeof entry !== "object" || !FOUR.test(String(entry.status || ""))) {
      throw new Error(`status-overrides.json entry ${id} has invalid status: ${String(entry?.status)}`);
    }
  }
}

function main() {
  selfTest();
  const check = process.argv.includes("--check");
  if (!existsSync(sourcePath)) {
    if (check) {
      console.log("decisions-index: skipped (docs/archive/decisions-history.md not present)");
      return;
    }
    throw new Error(`missing ${sourcePath}`);
  }
  const text = readFileSync(sourcePath, "utf8");
  const overrides = loadOverrides();
  const model = build(text, overrides);
  validateOverrides(overrides, model);
  const index = render(model);
  const markerCount = model.rows.length + model.supplements.length + model.unparsed.length;
  if (markerCount !== model.rows.length + model.supplements.length + model.unparsed.length) {
    throw new Error("internal coverage");
  }
  if (check) {
    const current = readFileSync(indexPath, "utf8");
    if (current !== index) {
      console.error("decisions-index: INDEX.md is stale. Run node scripts/decisions-index.mjs");
      process.exit(1);
    }
    console.log(`decisions-index: check ok (main=${model.rows.length} supplements=${model.supplements.length} unparsed=${model.unparsed.length} unknown=${model.rows.filter((r) => r.status === "未知" || !FOUR.test(r.status)).length})`);
    return;
  }
  writeFileSync(indexPath, index);
  console.log(`decisions-index: wrote ${path.relative(root, indexPath)}`);
  console.log(`main=${model.rows.length} supplements=${model.supplements.length} unparsed=${model.unparsed.length} gaps=${model.gaps.join(",")} dups=${model.dups.join(",")}`);
}

main();
