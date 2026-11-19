import type { ExtensionView } from '../types';
import { isExtensionEnabledForBot } from './extExpr';

const RESERVED_SLASH_NAMES = new Set(['new', 'stop', 'schedule', 'settings', 'skill', 'skills']);
const ARGS_PLACEHOLDER_RE = /\{\{\s*args\s*\}\}/;
const ARGS_PLACEHOLDER_GLOBAL_RE = /\{\{\s*args\s*\}\}/g;

export interface ResolvedExtensionCommand {
  key: string;
  extId: string;
  extName: string;
  name: string;
  /** Slash trigger, e.g. `/summary` (or `/<extId>:<name>` on built-in / cross-extension name collision). */
  slashCommand: string;
  title: string;
  description: string;
  promptTemplate?: string;
  actionId?: string;
  /** True when `promptTemplate` declares a `{{args}}` placeholder requiring user input. */
  takesArgs: boolean;
}

/**
 * Resolves all `manifest.commands` from extensions enabled for `activeBotId` with deterministic
 * slash command names (namespacing `/<extId>:<name>` only when colliding with built-in or sibling commands).
 */
export function resolveExtensionCommands(
  extensions: readonly ExtensionView[] | undefined,
  activeBotId: string | null | undefined,
): ResolvedExtensionCommand[] {
  if (!extensions || extensions.length === 0) return [];

  const activePairs: Array<{ ext: ExtensionView; cmd: NonNullable<ExtensionView['commands']>[number] }> = [];
  const nameCounts = new Map<string, number>();

  for (const ext of extensions) {
    if (!isExtensionEnabledForBot(ext, activeBotId)) continue;
    if (!ext.commands || ext.commands.length === 0) continue;
    for (const cmd of ext.commands) {
      if (!cmd.name || (!cmd.promptTemplate && !cmd.actionId)) continue;
      activePairs.push({ ext, cmd });
      nameCounts.set(cmd.name, (nameCounts.get(cmd.name) ?? 0) + 1);
    }
  }

  return activePairs.map(({ ext, cmd }) => {
    const collides = RESERVED_SLASH_NAMES.has(cmd.name) || (nameCounts.get(cmd.name) ?? 0) > 1;
    const slashCommand = collides ? `/${ext.id}:${cmd.name}` : `/${cmd.name}`;
    const promptTemplate = cmd.promptTemplate?.trim() || undefined;
    const actionId = cmd.actionId?.trim() || undefined;
    return {
      key: `${ext.id}:${cmd.name}`,
      extId: ext.id,
      extName: ext.name,
      name: cmd.name,
      slashCommand,
      title: cmd.title,
      description: cmd.description?.trim() || '',
      promptTemplate,
      actionId,
      takesArgs: Boolean(promptTemplate && ARGS_PLACEHOLDER_RE.test(promptTemplate)),
    };
  });
}

/**
 * Expands an extension command's `promptTemplate` with optional trailing user arguments.
 */
export function renderCommandPrompt(promptTemplate: string, args: string): string {
  const trimmedArgs = args.trim();
  if (ARGS_PLACEHOLDER_RE.test(promptTemplate)) {
    return promptTemplate.replace(ARGS_PLACEHOLDER_GLOBAL_RE, () => trimmedArgs).trim();
  }
  return trimmedArgs ? `${promptTemplate.trim()}\n\n${trimmedArgs}` : promptTemplate.trim();
}

/**
 * Whether the composer must be focused explicitly after running an extension command from the ⌘K palette.
 *
 * Commands that take arguments go through the prefill branch, where the composer focuses its own textarea.
 * Argument-less commands run immediately and the palette closes with `skipCloseFocus`, so nothing else
 * returns focus — without an explicit refocus it falls back to `document.body`.
 */
export function shouldFocusComposerAfterCommand(takesArgs: boolean): boolean {
  return !takesArgs;
}

/**
 * Focuses the composer textarea on the next animation frame, i.e. after the ⌘K palette has unmounted.
 */
export function focusComposerAfterCommand(ref: { current: HTMLTextAreaElement | null }): void {
  const focus = () => ref.current?.focus({ preventScroll: true });
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(focus);
  else focus();
}

/**
 * Matches a submitted Composer message (`/<cmd>` or `/<cmd> <args>`) against active extension commands.
 */
export function matchExtensionSlashInput(
  text: string,
  commands: readonly ResolvedExtensionCommand[],
): { command: ResolvedExtensionCommand; args: string } | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith('/') || commands.length === 0) return null;
  const splitIdx = trimmed.search(/\s/);
  const head = (splitIdx === -1 ? trimmed : trimmed.slice(0, splitIdx)).toLowerCase();
  const rest = splitIdx === -1 ? '' : trimmed.slice(splitIdx).trim();

  for (const command of commands) {
    if (command.slashCommand.toLowerCase() === head) {
      return { command, args: rest };
    }
  }
  return null;
}
