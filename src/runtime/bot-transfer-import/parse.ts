import {
  BOT_TRANSFER_MAX_BOTS,
  BOT_TRANSFER_SCHEMA_VERSION,
  findSecretKey,
  isAllowedTransferEntryKind,
  isEnvFileName,
} from '../../contracts/bot-transfer.js';
import type {
  BotTransferBotMeta,
  BotTransferBundle,
  BotTransferConversationMeta,
  BotTransferEntry,
  BotTransferEntryEdit,
} from '../../contracts/bot-transfer.js';
import { readBundleZip, ZipReadError, type BundleZipEntry } from '../../util/zip-read.js';
import { currentPiBotVersion } from '../bot-transfer-export.js';
import { BotTransferError } from './errors.js';
import { sanitizeEntryUrls } from './sanitize.js';
import type { ParsedBot, ParsedConversation, ParsedPackage } from './types.js';

/**
 * 包内密钥扫描（M2）：**所有 `.json`**（含技能里的 config.json）逐层看键名，外加 `.env` / `.env.*` / `*.env`。
 *
 * 为什么扫全包而不是只扫 `bundle.json` 与会话文件：技能目录是整目录复制的，一个 `config.json` 里的
 * `apiKey` 会原样穿过。键名判定只有一份（`isSecretKeyName`，导出端剔除用的也是它）。
 *
 * 不是 JSON 的 `.json` 文件跳过：那种东西是用户的数据，按文本猜键名必然误伤；导出端写不出这种包（会话 entry
 * 的 `data` / `model` 也已深拷贝后剔密钥，MJ-1；技能里的 `.env` 与含密钥键的 JSON 整份跳过），
 * 手改的包本来就能不用任何敏感键名 —— 这是防泄露的卫生阀，不是安全边界。
 */
function scanPackageSecrets(files: Map<string, BundleZipEntry>): void {
  for (const [filePath, entry] of files) {
    if (isEnvFileName(filePath)) {
      throw new BotTransferError('bundle_contains_secret', `包内有 .env 文件（${filePath}），整包拒绝`);
    }
    if (!/\.json$/i.test(filePath)) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(entry.data.toString('utf8'));
    } catch {
      continue;
    }
    const found = findSecretKey(parsed, filePath);
    if (found) throw new BotTransferError('bundle_contains_secret', `包内出现密钥类字段 ${found}，整包拒绝`);
  }
}

/**
 * 会话重建的损失说明：本次导入真丢掉的（引用的 entry 不在包里）+ 老包导出时就丢掉的，分开说清。
 * 预览的逐只警告与提交结果共用这一份文案（M4/D1：丢了多少必须说）。
 */
export function conversationLossWarnings(conversations: readonly ParsedConversation[]): string[] {
  const sum = (pick: (conversation: ParsedConversation) => number): number =>
    conversations.reduce((total, conversation) => total + pick(conversation), 0);
  const missingHead = sum((item) => item.unresolved.head);
  const missingEdits = sum((item) => item.unresolved.edits);
  const legacyHead = sum((item) => item.legacyDropped.head);
  const legacyEdits = sum((item) => item.legacyDropped.edits);
  const lines: string[] = [];
  if (missingHead > 0 || missingEdits > 0) {
    lines.push(
      `丢弃 ${missingHead} 条上下文覆盖（head）与 ${missingEdits} 条编辑记录（edits）：引用的 entry 不在包里；能对上的已按新 entry id 重映射`,
    );
  }
  if (legacyHead > 0 || legacyEdits > 0) {
    lines.push(
      `源包导出时丢弃了 ${legacyHead} 条上下文覆盖（head）与 ${legacyEdits} 条编辑记录（edits）：旧格式只计数、不带引用，导入端补不回来`,
    );
  }
  return lines;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function requireString(value: unknown, what: string): string {
  if (typeof value !== 'string' || !value) throw new BotTransferError('bad_schema', `包内 ${what} 不是非空字符串`);
  return value;
}

/**
 * 一条 `replace` 里每条消息的最小形状：对象且 `role` 是字符串。
 * 形状不对的 message 一旦入库，得尔得（pi-durable）在 `context()` 里会直接抛 `reading 'role'`：
 * 这只 Bot 从此每次发消息都失败，而且导入报告里一句提示都没有（R3-S2）。宁可丢掉这条 edits 并计数。
 */
function isContextMessage(value: unknown): boolean {
  return isRecord(value) && typeof value.role === 'string' && value.role !== '';}

/** 包内一条 `edits`：形状不对返回 `undefined`（调用方按「丢一条」计数，不静默）。 */
function parseContextEdit(raw: unknown): BotTransferEntryEdit | undefined {
  if (!isRecord(raw)) return undefined;
  if (typeof raw.target !== 'string' || !raw.target) return undefined;
  if (raw.action === 'omit') return { target: raw.target, action: 'omit' };
  // `replace` 必须带 messages（pi-durable 的 `ContextEdit` 就是这个形状）：缺了没法重建这一段上下文。
  if (raw.action === 'replace' && Array.isArray(raw.messages) && raw.messages.every(isContextMessage)) {
    return { target: raw.target, action: 'replace', messages: raw.messages };
  }
  return undefined;
}

/** 版本门：`schemaVersion === 1` 且 `piBotVersion === 当前实例版本`，否则 400 且**不转换**（D24）。 */
function checkVersion(bundle: Record<string, unknown>): void {
  if (bundle.schemaVersion !== BOT_TRANSFER_SCHEMA_VERSION) {
    throw new BotTransferError(
      'version_mismatch',
      `包的格式版本是 ${String(bundle.schemaVersion)}，本实例只认 ${BOT_TRANSFER_SCHEMA_VERSION}（不做转换）`,
    );
  }
  const version = requireString(bundle.piBotVersion, 'piBotVersion');
  const current = currentPiBotVersion();
  if (version !== current) {
    throw new BotTransferError(
      'version_mismatch',
      `包来自 pi-bot ${version}，本实例是 ${current}：版本不一致不导入（不做转换）`,
    );
  }
}

function parseBotMeta(raw: unknown): BotTransferBotMeta {
  if (!isRecord(raw)) throw new BotTransferError('bad_schema', 'bundle.json 里的 bots[] 有一项不是对象');
  const id = requireString(raw.id, 'bot.id');
  const name = requireString(raw.name, 'bot.name');
  const soul = requireString(raw.soul, 'bot.soul');
  const avatar = isRecord(raw.avatar) ? raw.avatar : {};
  const model = isRecord(raw.model)
    ? {
        provider: requireString(raw.model.provider, 'bot.model.provider'),
        modelId: requireString(raw.model.modelId, 'bot.model.modelId'),
      }
    : null;
  const memory = isRecord(raw.memory) && Array.isArray(raw.memory.files)
    ? { files: raw.memory.files.map((file) => requireString(file, 'bot.memory.files[]')) }
    : null;
  const skills = Array.isArray(raw.skills)
    ? raw.skills.map((skill) => ({ path: requireString(isRecord(skill) ? skill.path : skill, 'bot.skills[].path') }))
    : null;
  const conversationsRaw = Array.isArray(raw.conversations) ? raw.conversations : [];
  const conversations: BotTransferConversationMeta[] = conversationsRaw.map((item) => {
    if (!isRecord(item)) throw new BotTransferError('bad_schema', `Bot ${id} 的 conversations[] 有一项不是对象`);
    const dropped = isRecord(item.dropped) ? item.dropped : {};
    const count = (value: unknown): number =>
      typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
    return {
      id: requireString(item.id, `Bot ${id} 的 conversation.id`),
      title: typeof item.title === 'string' ? item.title : '',
      entries: count(item.entries),
      path: requireString(item.path, `Bot ${id} 的 conversation.path`),
      dropped: {
        attachments: count(dropped.attachments),
        head: count(dropped.head),
        edits: count(dropped.edits),
      },
    };
  });
  return {
    id,
    name,
    title: typeof raw.title === 'string' ? raw.title : '',
    avatar: {
      ...(typeof avatar.icon === 'string' ? { icon: avatar.icon } : {}),
      color: typeof avatar.color === 'string' ? avatar.color : '#10b981',
      ...(typeof avatar.shape === 'string' ? { shape: avatar.shape } : {}),
    },
    model,
    fallbackModel: typeof raw.fallbackModel === 'string' && raw.fallbackModel ? raw.fallbackModel : null,
    thinkingLevel: typeof raw.thinkingLevel === 'string' ? raw.thinkingLevel : null,
    // M2：老包没有这三个键 → null（additive，不 bump schemaVersion）。
    acpAgentId: typeof raw.acpAgentId === 'string' && raw.acpAgentId.trim() ? raw.acpAgentId.trim() : null,
    acpModel: typeof raw.acpModel === 'string' && raw.acpModel.trim() ? raw.acpModel.trim() : null,
    acpThinkingLevel:
      typeof raw.acpThinkingLevel === 'string' && raw.acpThinkingLevel.trim() ? raw.acpThinkingLevel.trim() : null,
    group: typeof raw.group === 'string' && raw.group ? raw.group : null,
    workspace: typeof raw.workspace === 'string' && raw.workspace ? raw.workspace : null,
    soul,
    memory,
    skills,
    conversations,
  };
}

/**
 * 把一个包解析成「逐只可导入的形状」。**不写任何东西**。
 *
 * 分成两层：包级别的问题（版本、JSON 形状、密钥字段名、Bot 数超限）直接抛 `bad_schema` / `version_mismatch`；
 * 单只的引用缺失进 `problems`，留给调用方决定（预览当警告，提交时这一只失败）。
 */
export function parseTransferPackage(zip: Buffer): ParsedPackage {
  let entries: BundleZipEntry[];
  try {
    entries = readBundleZip(zip);
  } catch (error) {
    if (error instanceof ZipReadError) throw new BotTransferError(error.code, error.message);
    throw error;
  }
  const files = new Map(entries.map((entry) => [entry.path, entry]));
  const bundleEntry = files.get('bundle.json');
  if (!bundleEntry) throw new BotTransferError('bad_schema', '压缩包里没有 bundle.json（不是 pi-bot 迁移包）');

  let bundleRaw: unknown;
  try {
    bundleRaw = JSON.parse(bundleEntry.data.toString('utf8'));
  } catch (error) {
    throw new BotTransferError(
      'bad_schema',
      `bundle.json 不是合法 JSON：${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!isRecord(bundleRaw)) throw new BotTransferError('bad_schema', 'bundle.json 的根不是对象');
  checkVersion(bundleRaw);

  // 密钥扫描先于一切内容解析：包里任何一个 JSON（含技能 config.json）或 `.env` 文件命中就整包拒绝。
  scanPackageSecrets(files);

  if (!Array.isArray(bundleRaw.bots)) throw new BotTransferError('bad_schema', 'bundle.json 缺 bots[]');
  if (bundleRaw.bots.length === 0) throw new BotTransferError('bad_schema', 'bundle.json 的 bots[] 是空的');
  if (bundleRaw.bots.length > BOT_TRANSFER_MAX_BOTS) {
    throw new BotTransferError('bad_schema', `包内有 ${bundleRaw.bots.length} 只 Bot，超过上限 ${BOT_TRANSFER_MAX_BOTS}`);
  }

  const options = isRecord(bundleRaw.options) ? bundleRaw.options : {};
  const recentTopics =
    typeof options.recentTopics === 'number' && Number.isFinite(options.recentTopics) && options.recentTopics >= 1
      ? Math.floor(options.recentTopics)
      : undefined;
  const recentDays =
    typeof options.recentDays === 'number' && Number.isFinite(options.recentDays) && options.recentDays >= 1
      ? Math.floor(options.recentDays)
      : undefined;
  const bundle: BotTransferBundle = {
    schemaVersion: BOT_TRANSFER_SCHEMA_VERSION,
    piBotVersion: requireString(bundleRaw.piBotVersion, 'piBotVersion'),
    exportedAt: typeof bundleRaw.exportedAt === 'string' ? bundleRaw.exportedAt : new Date(0).toISOString(),
    options: {
      memory: options.memory !== false,
      skills: options.skills !== false,
      conversations: options.conversations !== false,
      ...(recentTopics !== undefined ? { recentTopics } : {}),
      ...(recentDays !== undefined ? { recentDays } : {}),
    },
    bots: bundleRaw.bots.map(parseBotMeta),
    ...(Array.isArray(bundleRaw.warnings)
      ? { warnings: bundleRaw.warnings.filter((line): line is string => typeof line === 'string' && line.trim() !== '') }
      : {}),
  };

  const bots = bundle.bots.map((meta) => parseBotContent(meta, files));
  return { bundle, bots };
}

/** 一只 Bot 的内容：把包内文件按路径归到 SOUL / 记忆 / 技能 / 会话上，缺什么记进 `problems`。 */
function parseBotContent(meta: BotTransferBotMeta, files: Map<string, BundleZipEntry>): ParsedBot {
  const problems: string[] = [];
  const root = `bots/${meta.id}`;
  const soulEntry = files.get(meta.soul);
  if (!soulEntry) problems.push(`SOUL.md 缺失（${meta.soul}）`);

  const memory: { rel: string; text: string }[] = [];
  for (const [filePath, entry] of files) {
    if (!filePath.startsWith(`${root}/memory/`)) continue;
    const rel = filePath.slice(`${root}/memory/`.length);
    // USER.md 是目标实例的全局资产：包里即便带了也不写（规格 §4.6）。
    if (rel === 'USER.md') continue;
    memory.push({ rel, text: entry.data.toString('utf8') });
  }
  memory.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  if (meta.memory) {
    for (const rel of meta.memory.files) {
      if (rel === 'USER.md') continue;
      if (!files.has(`${root}/memory/${rel}`)) problems.push(`记忆文件缺失（${rel}）`);
    }
  }

  const skills: ParsedBot['skills'] = [];
  for (const [filePath, entry] of files) {
    if (!filePath.startsWith(`${root}/skills/`)) continue;
    const rest = filePath.slice(`${root}/skills/`.length);
    const slash = rest.indexOf('/');
    if (slash <= 0) continue;
    const folder = rest.slice(0, slash);
    const rel = rest.slice(slash + 1);
    let skill = skills.find((item) => item.folder === folder);
    if (!skill) {
      skill = { folder, files: [] };
      skills.push(skill);
    }
    skill.files.push({ rel, data: entry.data });
  }
  skills.sort((a, b) => (a.folder < b.folder ? -1 : a.folder > b.folder ? 1 : 0));
  for (const skill of skills) skill.files.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  if (meta.skills) {
    for (const skill of meta.skills) {
      if (!files.has(skill.path)) problems.push(`技能文件缺失（${skill.path}）`);
    }
  }

  const conversations: ParsedConversation[] = [];
  let totalRemovedUrls = 0;
  for (const conversation of meta.conversations) {
    const entry = files.get(conversation.path);
    if (!entry) {
      problems.push(`会话文件缺失（${conversation.path}）`);
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(entry.data.toString('utf8'));
    } catch {
      problems.push(`会话文件不是合法 JSON（${conversation.path}）`);
      continue;
    }
    if (!isRecord(parsed) || !Array.isArray(parsed.entries)) {
      problems.push(`会话文件缺 entries[]（${conversation.path}）`);
      continue;
    }
    const entries: BotTransferEntry[] = [];
    let removedUrls = 0;
    /** 包内引用键。`head` / `edits.target` 只认**已经出现过的** entry（head 永远指向更早的条目）。 */
    const refs = new Set<string>();
    let unresolvedHead = 0;
    let unresolvedEdits = 0;
    /** 包里的条目声明过 head / edits（哪怕重映射失败）：用来区分「新格式但引用坏了」与「老包」。 */
    let sawContextField = false;
    for (const raw of parsed.entries) {
      if (!isRecord(raw) || typeof raw.kind !== 'string' || !raw.kind) {
        problems.push(`会话 ${conversation.id} 有一条 entry 缺 kind`);
        break;
      }
      // 只收 `toThreadEntry` 认识的 kind（m6）：含内置与插件注册的 `app.<id>-message` / `plugin.<id>.*`。
      if (!isAllowedTransferEntryKind(raw.kind)) {
        throw new BotTransferError(
          'bad_schema',
          `会话 ${conversation.id} 里有一条 entry 的 kind 不认识：${raw.kind}（不是平台写过的条目）`,
        );
      }
      if (raw.model !== undefined && !Array.isArray(raw.model)) {
        problems.push(`会话 ${conversation.id} 有一条 entry 的 model 不是数组`);
        break;
      }
      // B1：只留本实例形状的 upload 路径；`javascript:` / `data:` / 外链在进口丢掉（前端会原样当 href）。
      const model = raw.model !== undefined ? sanitizeEntryUrls(raw.model) : undefined;
      const data = raw.data !== undefined ? sanitizeEntryUrls(raw.data) : undefined;
      removedUrls += (model?.removed ?? 0) + (data?.removed ?? 0);
      const ref = typeof raw.ref === 'string' && raw.ref ? raw.ref : undefined;
      // 重复的引用键让重映射有歧义（head 该指向哪一条？）：整条会话当坏包，不猜。
      if (ref && refs.has(ref)) {
        problems.push(`会话 ${conversation.id} 的 entry ref 重复（${ref}），无法确定 head / edits 指向哪一条`);
        break;
      }
      if (raw.head !== undefined || raw.edits !== undefined) sawContextField = true;
      // `head` 只能是 `"self"` 或**先出现过**的 `ref`；映射不到就丢这条 head 并计数（不静默，也不写源 id）。
      let head: string | undefined;
      if (raw.head === 'self') head = 'self';
      // pi-durable 落库后 `ResetEntry` 的 head 等于它自己的 id（不是字面量 `'self'`）：等价于 self。
      else if (typeof raw.head === 'string' && raw.head && raw.head === ref) head = 'self';
      else if (typeof raw.head === 'string' && raw.head && refs.has(raw.head)) head = raw.head;
      else if (raw.head !== undefined) unresolvedHead += 1;
      let edits: BotTransferEntryEdit[] | undefined;
      if (raw.edits !== undefined) {
        const kept: BotTransferEntryEdit[] = [];
        for (const rawEdit of Array.isArray(raw.edits) ? raw.edits : [undefined]) {
          const edit = parseContextEdit(rawEdit);
          if (!edit || !refs.has(edit.target)) {
            unresolvedEdits += 1;
            continue;
          }
          kept.push(edit);
        }
        if (kept.length > 0) edits = kept;
      }
      if (ref) refs.add(ref);
      entries.push({
        kind: raw.kind,
        ...(ref ? { ref } : {}),
        ...(head !== undefined ? { head } : {}),
        ...(edits ? { edits } : {}),
        ...(model ? { model: model.value } : {}),
        ...(data ? { data: data.value } : {}),
      });
    }
    if (entries.length !== parsed.entries.length) continue;
    if (entries.length !== conversation.entries) {
      problems.push(
        `会话 ${conversation.id} 的条目数对不上（bundle 写 ${conversation.entries}，文件里 ${entries.length}）`,
      );
      continue;
    }
    conversations.push({
      meta: conversation,
      entries,
      unresolved: { head: unresolvedHead, edits: unresolvedEdits },
      // 老包：条目里既没有 ref 也没有 head/edits，`bundle.json` 的计数就是导出端当时丢掉的数量。
      legacyDropped:
        refs.size === 0 && !sawContextField
          ? { head: conversation.dropped.head, edits: conversation.dropped.edits }
          : { head: 0, edits: 0 },
    });
    totalRemovedUrls += removedUrls;
  }

  return {
    meta,
    soul: soulEntry ? soulEntry.data.toString('utf8') : '',
    memory,
    skills,
    conversations,
    problems,
    removedUrls: totalRemovedUrls,
  };
}
