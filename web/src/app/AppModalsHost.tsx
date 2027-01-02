import React, { lazy, Suspense } from 'react';
import { ErrorBoundary } from '../components/ErrorBoundary';
import { useI18n } from '../lib/i18n';
import type { SettingsTab } from '../store/route';
import type { AcpAgentStatus, BotConfig, BotGroup, BotTemplateSummary } from '../types';
import { ModalSkeleton } from '../ui/ModalSkeleton';
import { setSettingsOpen, setSettingsTab } from './appStore';
import type { useAppModals } from './useAppModals';
import type { useBotActions } from './useBotActions';

/*
 * 拆包：重的弹窗按需加载（W-b，07-web-perf F3）。
 * 1. `React.lazy` 只在第一次真正渲染时才去下载 chunk，所以每个懒弹窗都在 `open` 时才挂载。
 * 2. 每次挂载都包一层 `<Suspense fallback={<ModalSkeleton ... />}>`。
 * 3. 骨架外面再包一层 `<ErrorBoundary>`（D221）：chunk 404 / 断网时只把这一块换成错误卡片。
 */
const SettingsModal = lazy(() => import('../features/settings/SettingsModal').then((m) => ({ default: m.SettingsModal })));
const EditBotModal = lazy(() => import('../components/EditBotModal').then((m) => ({ default: m.EditBotModal })));
const CreateBotModal = lazy(() => import('../components/CreateBotModal').then((m) => ({ default: m.CreateBotModal })));
const CloneBotModal = lazy(() => import('../components/CloneBotModal').then((m) => ({ default: m.CloneBotModal })));
const GroupNameModal = lazy(() => import('../components/GroupNameModal').then((m) => ({ default: m.GroupNameModal })));
const MemoryManagerModal = lazy(() =>
  import('../features/dialogs/MemoryManagerModal').then((m) => ({ default: m.MemoryManagerModal })),
);

export interface AppModalsHostProps {
  modals: ReturnType<typeof useAppModals>;
  settingsOpen: boolean;
  settingsVisible: boolean;
  settingsInitialTab: SettingsTab;
  activeBot: BotConfig | null;
  bots: BotConfig[];
  groups: BotGroup[];
  templates: BotTemplateSummary[];
  acpAgents: AcpAgentStatus[];
  onReloadBootstrap: () => Promise<void>;
  onCreateBot: ReturnType<typeof useBotActions>['handleCreateBot'];
  onCreateGroup: ReturnType<typeof useBotActions>['handleCreateGroup'];
  onCloneBot: ReturnType<typeof useBotActions>['handleCloneBot'];
}

/**
 * 宿主全局懒加载弹窗统一挂载层（每个挂载点独立包 ErrorBoundary + Suspense + ModalSkeleton）。
 */
export const AppModalsHost: React.FC<AppModalsHostProps> = ({
  modals,
  settingsOpen,
  settingsVisible,
  settingsInitialTab,
  activeBot,
  bots,
  groups,
  templates,
  acpAgents,
  onReloadBootstrap,
  onCreateBot,
  onCreateGroup,
  onCloneBot,
}) => {
  const { t } = useI18n();

  return (
    <>
      {settingsOpen ? (
        <ErrorBoundary title="dialogs.eb.settings">
          <Suspense fallback={<ModalSkeleton label={t('app.loading.settings')} variant="fullscreen" />}>
            <SettingsModal
              open={settingsVisible}
              onOpenChange={setSettingsOpen}
              initialTab={settingsInitialTab}
              onTabChange={setSettingsTab}
              activeBot={activeBot}
              allBots={bots}
              templates={templates}
              onTemplatesChanged={onReloadBootstrap}
              onProvidersChanged={onReloadBootstrap}
              onUseTemplate={modals.handleUseTemplate}
            />
          </Suspense>
        </ErrorBoundary>
      ) : null}

      {modals.editingBot ? (
        <ErrorBoundary title="dialogs.eb.botSettings">
          <Suspense fallback={<ModalSkeleton label={t('app.loading.botSettings')} variant="sheet" />}>
            <EditBotModal
              bot={modals.editingBot}
              open={modals.editingBotVisible}
              onOpenChange={modals.handleCloseEditBot}
              onSaved={onReloadBootstrap}
              onOpenMemory={modals.handleOpenBotMemory}
              memoryRefreshSeq={modals.memoryRefreshSeq}
            />
          </Suspense>
        </ErrorBoundary>
      ) : null}

      {modals.memoryModalTarget ? (
        <ErrorBoundary title="dialogs.eb.memory">
          <Suspense fallback={<ModalSkeleton label={t('app.loading.memory')} variant="sheet" />}>
            <MemoryManagerModal
              open={modals.memoryModalVisible}
              onOpenChange={modals.handleCloseMemoryModal}
              activeBot={modals.memoryModalTarget.bot}
              conversationId={modals.memoryModalTarget.conversationId}
              onChanged={modals.handleMemoryChanged}
            />
          </Suspense>
        </ErrorBoundary>
      ) : null}

      {modals.createBotOpen ? (
        <ErrorBoundary title="dialogs.eb.createBot">
          <Suspense fallback={<ModalSkeleton label={t('app.loading.createBot')} variant="sheet" />}>
            <CreateBotModal
              open={modals.createBotVisible}
              onOpenChange={modals.handleCreateBotOpenChange}
              groups={groups}
              templates={templates}
              acpAgents={acpAgents}
              initialTemplateId={modals.createBotTemplateId}
              onCreate={onCreateBot}
            />
          </Suspense>
        </ErrorBoundary>
      ) : null}

      {modals.createGroupOpen ? (
        <ErrorBoundary title="dialogs.eb.group">
          <Suspense fallback={<ModalSkeleton label={t('app.loading.group')} variant="sheet" />}>
            <GroupNameModal
              open={modals.createGroupVisible}
              onOpenChange={modals.setCreateGroupOpen}
              mode="create"
              onSubmit={onCreateGroup}
            />
          </Suspense>
        </ErrorBoundary>
      ) : null}

      {modals.cloningBot ? (
        <ErrorBoundary title="dialogs.eb.clone">
          <Suspense fallback={<ModalSkeleton label={t('app.loading.clone')} variant="sheet" />}>
            <CloneBotModal
              open={modals.cloningBotVisible}
              onOpenChange={modals.handleCloseCloneBot}
              bot={modals.cloningBot}
              onClone={onCloneBot}
            />
          </Suspense>
        </ErrorBoundary>
      ) : null}
    </>
  );
};
