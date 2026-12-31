import type {
  CcRemoteConfigInput,
  CcRemoteStatusResponse,
  InstalledBinaryView,
  ProgramSource,
  SshCommandAction,
} from '../shared/types';
import type { CcRemoteCopy } from './i18n';

export interface DraftValues {
  source: ProgramSource;
  customCommand: string;
  host: string;
  sshCommand: string;
  clearSsh: boolean;
}

export const EMPTY_DRAFT: DraftValues = {
  source: 'managed',
  customCommand: '',
  host: '',
  sshCommand: '',
  clearSsh: false,
};

export function draftFromStatus(res: CcRemoteStatusResponse): DraftValues {
  if (res.agent) {
    return {
      source: res.agent.source,
      customCommand: res.agent.source === 'custom' ? res.agent.command : '',
      host: res.agent.parsedHost,
      sshCommand: '',
      clearSsh: false,
    };
  }
  return {
    source: res.platform.supported ? 'managed' : 'custom',
    customCommand: '',
    host: '',
    sshCommand: '',
    clearSsh: false,
  };
}

export function normalizeDoctorTarget(draft: DraftValues): DraftValues {
  return {
    source: draft.source,
    customCommand: draft.source === 'custom' ? draft.customCommand.trim() : '',
    host: draft.host,
    sshCommand: draft.clearSsh ? '' : draft.sshCommand.trim(),
    clearSsh: draft.clearSsh,
  };
}

export function targetsEqual(a: DraftValues, b: DraftValues): boolean {
  return (
    a.source === b.source &&
    a.customCommand === b.customCommand &&
    a.host === b.host &&
    a.sshCommand === b.sshCommand &&
    a.clearSsh === b.clearSsh
  );
}

export function isDraftDirty(
  current: DraftValues,
  baseline: DraftValues | null,
  hasServerSsh: boolean,
): boolean {
  if (!baseline) return false;
  const sourcePairDirty =
    current.source !== baseline.source ||
    (current.source === 'custom' && current.customCommand !== baseline.customCommand);
  const hostDirty = current.host !== baseline.host;
  const sshDirty =
    current.sshCommand !== baseline.sshCommand ||
    (hasServerSsh && current.clearSsh !== baseline.clearSsh);
  return sourcePairDirty || hostDirty || sshDirty;
}

export function mergeDraftWithStatus(
  res: CcRemoteStatusResponse,
  current: DraftValues,
  prevBaseline: DraftValues,
): { merged: DraftValues; nextBaseline: DraftValues; keptDirty: boolean } {
  const nextBaseline = draftFromStatus(res);
  const sourcePairDirty =
    current.source !== prevBaseline.source ||
    (current.source === 'custom' && current.customCommand !== prevBaseline.customCommand);
  const hostDirty = current.host !== prevBaseline.host;
  const sshPairDirty =
    current.sshCommand !== prevBaseline.sshCommand || current.clearSsh !== prevBaseline.clearSsh;
  const hasServerSsh = Boolean(res.agent?.hasSshCommand);
  const merged: DraftValues = {
    source: sourcePairDirty ? current.source : nextBaseline.source,
    customCommand: sourcePairDirty ? current.customCommand : nextBaseline.customCommand,
    host: hostDirty ? current.host : nextBaseline.host,
    sshCommand: sshPairDirty ? current.sshCommand : nextBaseline.sshCommand,
    clearSsh: !hasServerSsh ? false : sshPairDirty ? current.clearSsh : nextBaseline.clearSsh,
  };
  const keptDirty = isDraftDirty(current, prevBaseline, hasServerSsh);
  return { merged, nextBaseline, keptDirty };
}

export function formatDoctorTargetLabel(
  target: DraftValues,
  sshSetNote: string,
  sshClearNote: string,
): string {
  const base =
    target.source === 'custom' && target.customCommand
      ? `${target.host} (${target.customCommand})`
      : target.host;
  if (target.clearSsh) return `${base} [${sshClearNote}]`;
  if (target.sshCommand) return `${base} [${sshSetNote}]`;
  return base;
}

export function isHostValid(host: string): boolean {
  return Boolean(host) && !host.startsWith('-') && !/\s/.test(host);
}

const SEMVER_TAG_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;

export function compareCcRemoteVersions(a: string, b: string): number | null {
  const ma = SEMVER_TAG_RE.exec(a.trim());
  const mb = SEMVER_TAG_RE.exec(b.trim());
  if (!ma || !mb) return null;
  for (let i = 1; i <= 3; i += 1) {
    const diff = Number(ma[i]) - Number(mb[i]);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  const preA = ma[4];
  const preB = mb[4];
  if (!preA && !preB) return 0;
  if (!preA) return 1;
  if (!preB) return -1;
  const partsA = preA.split('.');
  const partsB = preB.split('.');
  const len = Math.max(partsA.length, partsB.length);
  for (let i = 0; i < len; i += 1) {
    const pa = partsA[i];
    const pb = partsB[i];
    if (pa === undefined) return -1;
    if (pb === undefined) return 1;
    const numA = /^\d+$/.test(pa);
    const numB = /^\d+$/.test(pb);
    if (numA && numB) {
      const diff = Number(pa) - Number(pb);
      if (diff !== 0) return diff > 0 ? 1 : -1;
    } else if (numA !== numB) {
      return numA ? -1 : 1;
    } else if (pa !== pb) {
      return pa > pb ? 1 : -1;
    }
  }
  return 0;
}

export function isVersionNewer(candidate: string, current: string): boolean {
  if (candidate === current) return false;
  const cmp = compareCcRemoteVersions(candidate, current);
  return cmp === null ? true : cmp > 0;
}

export type VersionBannerKind =
  | 'custom'
  | 'up_to_date'
  | 'needs_switch'
  | 'update_available'
  | 'not_installed'
  | 'unconfigured'
  | 'broken_installed';

export interface VersionBannerState {
  kind: VersionBannerKind;
  activeVersion: string | null;
  pinnedVersion: string;
  customPath: string | null;
  otherInstalledVersion: string | null;
  pinnedIsNewer: boolean;
  managedReady: boolean;
  canSwitch: boolean;
}

function pickOtherInstalledVersion(status: CcRemoteStatusResponse): string | null {
  const others = status.installedVersions.filter(
    (v) => v.version !== status.pinnedVersion && v.exists,
  );
  if (others.length === 0) return null;
  const activeOther = others.find((v) => v.inUseByAgent);
  if (activeOther) return activeOther.version;
  let best = others[0]!;
  for (const item of others.slice(1)) {
    const cmp = compareCcRemoteVersions(item.version, best.version);
    if (cmp !== null && cmp > 0) best = item;
  }
  return best.version;
}

export function deriveVersionBannerState(status: CcRemoteStatusResponse): VersionBannerState {
  const { pinnedVersion, installed, installedVersions, agent } = status;
  const managedReady = Boolean(
    installed?.exists && installed.executable && !installed.platformMismatch,
  );
  const otherInstalledVersion = pickOtherInstalledVersion(status);

  if (agent?.source === 'custom') {
    return {
      kind: 'custom',
      activeVersion: null,
      pinnedVersion,
      customPath: agent.command,
      otherInstalledVersion,
      pinnedIsNewer: false,
      managedReady,
      canSwitch: false,
    };
  }

  if (agent?.source === 'managed') {
    const activeVersion =
      agent.activeVersion ??
      installedVersions.find((v) => v.inUseByAgent)?.version ??
      (installed?.inUseByAgent ? installed.version : null);

    if (installed?.inUseByAgent) {
      return {
        kind: managedReady ? 'up_to_date' : 'broken_installed',
        activeVersion: activeVersion ?? installed.version,
        pinnedVersion,
        customPath: null,
        otherInstalledVersion,
        pinnedIsNewer: false,
        managedReady,
        canSwitch: false,
      };
    }

    if (managedReady) {
      return {
        kind: 'needs_switch',
        activeVersion,
        pinnedVersion,
        customPath: null,
        otherInstalledVersion,
        pinnedIsNewer: activeVersion ? isVersionNewer(pinnedVersion, activeVersion) : true,
        managedReady,
        canSwitch: isHostValid(agent.parsedHost),
      };
    }

    if (installed) {
      return {
        kind: 'broken_installed',
        activeVersion,
        pinnedVersion,
        customPath: null,
        otherInstalledVersion,
        pinnedIsNewer: activeVersion ? isVersionNewer(pinnedVersion, activeVersion) : false,
        managedReady,
        canSwitch: false,
      };
    }

    if (activeVersion === pinnedVersion) {
      return {
        kind: 'not_installed',
        activeVersion,
        pinnedVersion,
        customPath: null,
        otherInstalledVersion,
        pinnedIsNewer: false,
        managedReady,
        canSwitch: false,
      };
    }

    const refVersion = activeVersion ?? otherInstalledVersion;
    return {
      kind: 'update_available',
      activeVersion,
      pinnedVersion,
      customPath: null,
      otherInstalledVersion,
      pinnedIsNewer: refVersion ? isVersionNewer(pinnedVersion, refVersion) : false,
      managedReady,
      canSwitch: false,
    };
  }

  if (installed) {
    return {
      kind: managedReady ? 'unconfigured' : 'broken_installed',
      activeVersion: null,
      pinnedVersion,
      customPath: null,
      otherInstalledVersion,
      pinnedIsNewer: false,
      managedReady,
      canSwitch: false,
    };
  }

  if (otherInstalledVersion) {
    return {
      kind: 'update_available',
      activeVersion: null,
      pinnedVersion,
      customPath: null,
      otherInstalledVersion,
      pinnedIsNewer: isVersionNewer(pinnedVersion, otherInstalledVersion),
      managedReady,
      canSwitch: false,
    };
  }

  return {
    kind: 'not_installed',
    activeVersion: null,
    pinnedVersion,
    customPath: null,
    otherInstalledVersion: null,
    pinnedIsNewer: false,
    managedReady,
    canSwitch: false,
  };
}

/**
 * Returns true when saving Section 2 will create the engine, change program source,
 * or point the engine at a different binary path/version; false when it only updates
 * connection settings (SSH host / CC_REMOTE_SSH) on the same binary.
 */
export function isConfigVersionSwitch(
  status: CcRemoteStatusResponse,
  draft: DraftValues,
): boolean {
  const { agent, installed } = status;
  if (!agent) return true;
  if (draft.source !== agent.source) return true;
  if (draft.source === 'custom') {
    return draft.customCommand.trim() !== agent.command;
  }
  return !installed?.inUseByAgent;
}

export function buildSavedManagedDraft(status: CcRemoteStatusResponse): DraftValues {
  return {
    source: 'managed',
    customCommand: '',
    host: status.agent?.parsedHost ?? '',
    sshCommand: '',
    clearSsh: false,
  };
}

export function formatTemplate(
  template: string,
  vars: Record<string, string | number>,
): string {
  return template.replace(/\{(\w+)\}/g, (match, key: string) =>
    Object.prototype.hasOwnProperty.call(vars, key) ? String(vars[key]) : match,
  );
}

export function buildConfigPayloadForDraft(
  snapshot: DraftValues,
  hasExistingSsh: boolean,
): CcRemoteConfigInput {
  let sshCommandAction: SshCommandAction;
  if (snapshot.clearSsh) {
    sshCommandAction = 'clear';
  } else if (snapshot.sshCommand.trim()) {
    sshCommandAction = 'set';
  } else if (hasExistingSsh) {
    sshCommandAction = 'keep';
  } else {
    sshCommandAction = 'clear';
  }
  return {
    host: snapshot.host,
    source: snapshot.source,
    ...(snapshot.source === 'custom' ? { customCommand: snapshot.customCommand.trim() } : {}),
    sshCommandAction,
    ...(sshCommandAction === 'set' ? { sshCommand: snapshot.sshCommand.trim() } : {}),
  };
}

export function programBadgeLabel(
  installed: InstalledBinaryView | null,
  kind: VersionBannerKind | undefined,
  copy: CcRemoteCopy,
): string {
  if (!installed) return copy.notInstalled;
  if (!installed.exists) return copy.statusMissing;
  if (!installed.executable) return copy.statusNotExec;
  if (installed.platformMismatch) return copy.statusMismatch;
  if (kind === 'needs_switch') return copy.statusInstalledNotSwitched;
  if (kind === 'up_to_date') return copy.statusInUse;
  return copy.statusReady;
}

export function buildSwitchConfirmContent(input: {
  activeVersion: string | null;
  pinnedVersion: string;
  host: string;
  hasExistingSsh: boolean;
  draftDirty: boolean;
  copy: CcRemoteCopy;
}): { title: string; body: string; dirtyWarning: string | null } {
  const { activeVersion, pinnedVersion, host, hasExistingSsh, draftDirty, copy } = input;
  return {
    title: activeVersion
      ? formatTemplate(copy.switchConfirmTitle, { active: activeVersion, pinned: pinnedVersion })
      : formatTemplate(copy.switchConfirmTitleUnknown, { pinned: pinnedVersion }),
    body: formatTemplate(
      activeVersion ? copy.switchConfirmDesc : copy.switchConfirmDescUnknown,
      {
        active: activeVersion ?? '',
        pinned: pinnedVersion,
        host,
        sshNote: hasExistingSsh ? copy.switchConfirmSshKept : copy.switchConfirmSshDefault,
      },
    ),
    dirtyWarning: draftDirty
      ? formatTemplate(copy.switchConfirmDirtyWarn, { host })
      : null,
  };
}

interface SwitchErrorLike {
  message?: string;
  body?: {
    error?: string;
    doctor?: { ok: boolean; category: keyof CcRemoteCopy['doctorCategories']; output?: string };
  };
}

const SWITCH_REASON_SKIP_LINE_RES: readonly RegExp[] = [
  /^cc-remote\s+\S+\s*\(.*\)$/,
  /^host:\s+\S+\s+via\s+/,
  /^cc-remote:\s+could not run claude on\b/,
];

/** Returns a short failure phrase without trailing punctuation so the banner template owns punctuation. */
export function extractSwitchFailureReason(err: unknown, copy: CcRemoteCopy): string {
  const e = (err ?? null) as SwitchErrorLike | null;
  const trimEnd = (s: string) => s.replace(/[\s。.．]+$/, '');
  const fallback = e?.body?.error || e?.message || copy.saveFailed;
  const doctor = e?.body?.doctor;
  if (doctor && !doctor.ok) {
    const categoryLabel = copy.doctorCategories[doctor.category] ?? copy.doctorCategories.unknown;
    const lines = (doctor.output ?? '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line !== '' && !SWITCH_REASON_SKIP_LINE_RES.some((re) => re.test(line)));
    const lastLine = lines[lines.length - 1] ?? '';
    const detail = trimEnd(lastLine.slice(0, 120));
    if (detail && detail !== categoryLabel) return `${categoryLabel}：${detail}`;
    return categoryLabel;
  }
  return trimEnd(fallback) || copy.saveFailed;
}
