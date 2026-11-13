import React from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { Cpu, X } from 'lucide-react';
import type { BotConfig, BotTemplateSummary, CompactionPolicy } from '../../types';
import { ErrorBoundary } from '../../components/ErrorBoundary';
import { TABS, TABS_WITHOUT_FOOTER, type TabId } from './modal/tabs';
import { useSettingsForm } from './modal/useSettingsForm';
import { SettingsTabContent } from './modal/SettingsTabContent';
import { SettingsFooter } from './modal/SettingsFooter';

interface SettingsModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initialTab?: TabId;
  /** 用来给「模型窗口」提示挑一个模型；缺省则只显示阈值本身。 */
  activeBot?: BotConfig | null;
  /** 过渡期保留：只在 `/api/bots` 取不到时兜底。 */
  allBots?: BotConfig[];
  availableModels?: Array<{ id: string; name: string; provider: string }>;
  compaction?: CompactionPolicy;
  onSaveCompaction?: (policy: CompactionPolicy) => Promise<void>;
  onUpdateBot?: (botId: string, patch: Partial<BotConfig>) => Promise<void>;
  /** 模板列表（`bootstrap.templates`）：由 App 传下来，删/改名后由 `onTemplatesChanged` 重拉。 */
  templates?: BotTemplateSummary[];
  onTemplatesChanged?: () => void | Promise<void>;
  /** 厂商凭证/模型变动后触发全局刷新模型列表。 */
  onProvidersChanged?: () => void | Promise<void>;
  /** 「用此模板建 Bot」：关掉设置、打开建 Bot 弹窗并预选模板（上一级负责）。 */
  onUseTemplate?: (template: BotTemplateSummary) => void;
  /** 页签变了（W-f PR3）：App 用它把当前页签写进 store → hash。 */
  onTabChange?: (tab: TabId) => void;
}

export const SettingsModal: React.FC<SettingsModalProps> = ({
  open,
  onOpenChange,
  initialTab,
  activeBot,
  allBots,
  templates = [],
  onTemplatesChanged,
  onProvidersChanged,
  onUseTemplate,
  onTabChange,
}) => {
  const form = useSettingsForm({ open, initialTab, activeBot, allBots, onTabChange });
  const { tab, setTab } = form;
  const activeTabLabel = TABS.find((t) => t.id === tab)?.label || '设置';

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 bg-black/40 backdrop-blur-xs z-50 transition-opacity animate-in fade-in duration-150" />
        <Dialog.Content
          onCloseAutoFocus={(event) => {
            if (form.handoffRef.current) {
              form.handoffRef.current = false;
              event.preventDefault();
            }
          }}
          className="fixed top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-[94vw] sm:w-[90vw] max-w-[760px] h-[86vh] max-h-[620px] bg-white rounded-2xl shadow-2xl z-50 flex flex-col overflow-hidden border border-zinc-200/90 outline-none animate-in zoom-in-95 duration-150 overscroll-contain"
        >
          <div className="flex items-center justify-between px-4 sm:px-6 pt-4 sm:pt-5 pb-3 sm:pb-4 border-b border-zinc-100">
            <div className="flex items-center gap-2.5">
              <div className="w-8 h-8 rounded-xl bg-zinc-100 flex items-center justify-center text-zinc-700">
                <Cpu className="w-4 h-4" />
              </div>
              <div>
                <Dialog.Title className="text-sm font-semibold text-zinc-900 tracking-tight leading-none">
                  平台设置
                </Dialog.Title>
                <Dialog.Description className="text-[11px] text-zinc-400 mt-1">
                  全局生效；Bot 级覆盖在 Bot 编辑里改
                </Dialog.Description>
              </div>
            </div>

            <Dialog.Close asChild>
              <button
                type="button"
                className="rounded-full p-1.5 text-zinc-400 hover:text-zinc-700 hover:bg-zinc-100 transition-colors"
                aria-label="关闭"
              >
                <X className="w-4 h-4" />
              </button>
            </Dialog.Close>
          </div>

          <div className="flex-1 flex flex-col sm:flex-row min-h-0">
            <div className="flex sm:hidden gap-1 overflow-x-auto px-2 py-2 border-b border-zinc-100 select-none">
              {TABS.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setTab(item.id)}
                  className={`shrink-0 whitespace-nowrap px-2.5 py-1.5 rounded-lg text-[11.5px] font-medium transition-colors ${
                    tab === item.id ? 'bg-zinc-900 text-white' : 'text-zinc-500 hover:bg-zinc-100'
                  }`}
                >
                  {item.label}
                </button>
              ))}
            </div>

            <div className="hidden sm:flex flex-col w-[132px] flex-shrink-0 border-r border-zinc-100 py-2 select-none">
              {TABS.map((item) => {
                const Icon = item.icon;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setTab(item.id)}
                    className={`mx-2 mb-0.5 flex items-center gap-2 px-2.5 py-2 rounded-lg text-[11.5px] font-medium text-left transition-colors ${
                      tab === item.id
                        ? 'bg-zinc-100 text-zinc-900'
                        : 'text-zinc-500 hover:bg-zinc-50 hover:text-zinc-700'
                    }`}
                  >
                    <Icon className="w-3.5 h-3.5" />
                    <span className="truncate">{item.label}</span>
                  </button>
                );
              })}
            </div>

            <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-4 sm:px-6 py-4 text-xs">
              <ErrorBoundary key={tab} title={`${activeTabLabel}模块加载异常`}>
                <SettingsTabContent
                  form={form}
                  activeBot={activeBot}
                  templates={templates}
                  onTemplatesChanged={onTemplatesChanged}
                  onProvidersChanged={onProvidersChanged}
                  onUseTemplate={onUseTemplate}
                />
              </ErrorBoundary>
            </div>
          </div>

          {!TABS_WITHOUT_FOOTER.has(tab) && (
            <SettingsFooter
              retentionConfirm={form.retentionConfirm}
              error={form.error}
              saved={form.saved}
              saving={form.saving}
              disabled={
                form.saving ||
                (tab === 'security'
                  ? form.securityLoading || Boolean(form.securityError)
                  : form.loading || Boolean(form.loadError))
              }
              onSave={(confirm) => void form.handleSave(confirm)}
            />
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
};
