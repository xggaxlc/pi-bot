import { CodemodeSandbox } from '@earendil-works/pi-codemode';
import { renderToolOutputType, toCodemodeIdentifier } from '@earendil-works/pi-codemode/declarations';
import { createCodemodeExtension } from '@earendil-works/pi-durable/codemode';

/** Prefix-based namespace descriptor for grouping MCP tools inside codemode prompt sections. */
export type CodemodeNamespace = {
  readonly name: string;
  readonly description?: string;
  readonly instructions?: string;
  readonly prefix: string;
};
import type { Extension, PromptInput, PromptSection } from '@earendil-works/pi-durable';

const CODEMODE_MEMORY_LIMIT_BYTES = 256 * 1024 * 1024;
const DEFAULT_MAX_WORKERS = 2;
/** pi-durable 保留的内部工具前缀（`CODEMODE_INTERNAL_PREFIX`）；该包没从 `@earendil-works/pi-durable/codemode` 入口导出，这里按同一字面量复用。 */
const CODEMODE_INTERNAL_PREFIX = 'pi.codemode.';

const activeSandboxes = new Set<CodemodeSandbox>();
const extensionSandboxes = new WeakMap<Extension, CodemodeSandbox>();

function maxCodemodeWorkers(): number {
  const raw = process.env.PI_CODEMODE_MAX_WORKERS;
  if (!raw) return DEFAULT_MAX_WORKERS;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_WORKERS;
}

function createWorkerLimiter(): () => () => void {
  let activeWorkers = 0;
  return () => {
    const limit = maxCodemodeWorkers();
    if (activeWorkers >= limit) {
      throw new Error(`Too many codemode scripts running at once (limit ${limit}); try again shortly.`);
    }
    activeWorkers += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      activeWorkers = Math.max(0, activeWorkers - 1);
    };
  };
}

function matchNamespace(name: string, namespaces: readonly CodemodeNamespace[]): CodemodeNamespace | undefined {
  let matched: CodemodeNamespace | undefined;
  for (const ns of namespaces) {
    if (name.startsWith(ns.prefix) && (!matched || ns.prefix.length > matched.prefix.length)) {
      matched = ns;
    }
  }
  return matched;
}

function hasNamespace(name: string, namespaces: readonly CodemodeNamespace[]): boolean {
  return matchNamespace(name, namespaces) !== undefined;
}

function augmentExtensionsWithNamespaces(
  tools: PromptInput['agent']['callable'],
  extensions: PromptInput['agent']['extensions'],
  namespaces: readonly CodemodeNamespace[],
): PromptInput['agent']['extensions'] {
  if (namespaces.length === 0) return extensions;
  const grouped = new Map<string, { ns: CodemodeNamespace; tools: PromptInput['agent']['callable'][number][] }>();
  for (const tool of tools) {
    const ns = matchNamespace(tool.name, namespaces);
    if (!ns) continue;
    let bucket = grouped.get(ns.name);
    if (!bucket) {
      bucket = { ns, tools: [] };
      grouped.set(ns.name, bucket);
    }
    bucket.tools.push(tool);
  }
  if (grouped.size === 0) return extensions;
  const virtual: Extension[] = [];
  for (const { ns, tools: nsTools } of grouped.values()) {
    virtual.push({
      name: `__codemode_ns:${ns.name}`,
      namespace: {
        name: ns.name,
        description: ns.description ?? '',
        ...(ns.instructions ? { instructions: ns.instructions } : {}),
      },
      tools: nsTools,
    });
  }
  return [...virtual, ...extensions];
}

function createCompactCodemodeSection(
  baseSection: PromptSection | undefined,
  namespaces: readonly CodemodeNamespace[],
): PromptSection {
  return {
    key: 'codemode',
    tag: baseSection?.tag,
    render: async (input: PromptInput, context) => {
      const callable = input.agent.callable.filter(
        (tool) => !tool.name.startsWith(CODEMODE_INTERNAL_PREFIX) && tool.deferred !== true,
      );
      if (callable.length === 0) return undefined;

      const offeredNames = new Set(input.agent.tools.map((tool) => tool.name));
      const directTools = callable.filter(
        (tool) => offeredNames.has(tool.name) && !hasNamespace(tool.name, namespaces),
      );
      const extraTools = callable.filter(
        (tool) => !offeredNames.has(tool.name) || hasNamespace(tool.name, namespaces),
      );

      const blocks: string[] = [
        [
          '使用准则（何时用 `codemode` vs 直接调工具）：',
          '- 单次工具调用或单条命令直接调用对应工具，不要为单个调用套一层 `codemode`；',
          '- 需要并发/循环调用多个工具（`Promise.all`）、多步串联、在沙箱内过滤/聚合大输出后再返回，或组合调用 MCP / `models.*` 时，用 `codemode` 一轮完成。',
        ].join('\n'),
      ];

      if (directTools.length > 0) {
        const directLabels = directTools.map((tool) => {
          const id = toCodemodeIdentifier(tool.name);
          return id === tool.name ? `\`${id}\`` : `\`${id}\` (\`${tool.name}\`)`;
        });
        blocks.push(
          `已提供的常驻工具可直接用 \`await tools.<name>(args)\` 调用（参数 \`args\` 与请求中的同名工具 schema 完全一致；除下方结构化返回外，均返回 \`Promise<string>\`）：\n${directLabels.join(', ')}`,
        );

        const structuredLines = directTools
          .filter((tool) => tool.structuredOutputSchema !== undefined)
          .map((tool) => {
            const id = toCodemodeIdentifier(tool.name);
            const returnType = renderToolOutputType(tool.structuredOutputSchema as never).replace(/\s*\n\s*/g, ' ');
            return `- \`tools.${id}(args)\` -> \`Promise<${returnType}>\``;
          });
        if (structuredLines.length > 0) {
          blocks.push(`结构化返回值的常驻工具（解析为对象或联合类型而非纯字符串）：\n${structuredLines.join('\n')}`);
        }
      }

      blocks.push(
        '延迟载入工具与 MCP 工具同样可在脚本内通过 `await tools.<jsName>(args)` 直接调用；不确定名称或参数时先在脚本内用 `await searchTools(query)` / `await describeTool(name)` 查询。',
      );

      if (extraTools.length > 0 && baseSection) {
        const extraRendered = await baseSection.render(
          {
            ...input,
            agent: {
              ...input.agent,
              callable: extraTools,
              extensions: augmentExtensionsWithNamespaces(extraTools, input.agent.extensions, namespaces),
            },
          },
          context,
        );
        if (extraRendered) blocks.push(extraRendered);
      }

      return blocks.join('\n\n');
    },
  };
}

export function createCodemodePlugin(options?: { namespaces?: readonly CodemodeNamespace[] }): Extension {
  const sandbox = new CodemodeSandbox({
    memoryLimitBytes: CODEMODE_MEMORY_LIMIT_BYTES,
    acquireWorker: createWorkerLimiter(),
  });
  activeSandboxes.add(sandbox);
  const namespaces = options?.namespaces ?? [];
  const baseExtension = createCodemodeExtension({
    sandbox,
    models: true,
  });
  const baseSection = baseExtension.sections?.find((s) => s.key === 'codemode');
  const extension: Extension = {
    ...baseExtension,
    // 只替换 `codemode` 这一段；底座以后给这个扩展加别的段时不能顺手丢掉（那是静默的信息损失）。
    sections: [
      ...(baseExtension.sections ?? []).filter((section) => section.key !== 'codemode'),
      createCompactCodemodeSection(baseSection, namespaces),
    ],
  };
  extensionSandboxes.set(extension, sandbox);
  return extension;
}

export async function closeCodemodeSandbox(extension?: Extension): Promise<void> {
  if (!extension) return;
  const sandbox = extensionSandboxes.get(extension);
  if (!sandbox) return;
  extensionSandboxes.delete(extension);
  activeSandboxes.delete(sandbox);
  await sandbox.close();
}

export async function closeAllCodemodeSandboxes(): Promise<void> {
  const list = [...activeSandboxes];
  activeSandboxes.clear();
  await Promise.allSettled(list.map((sandbox) => sandbox.close()));
}
