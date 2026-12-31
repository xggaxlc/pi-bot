import React, { useState, useSyncExternalStore } from 'react';
import { defineClientPlugin } from 'pi-bot/client';
import './styles/panel.css';
import { createSkinController, type SkinController } from './themeBridge';
import { PACK_META, getPackMeta, type PresetSelection } from './skins/packs';
import { IMESSAGE_ACCENTS, type ImAccentId } from './skins/imessage';
import type {
  IconShapePref,
  IconSurfacePref,
  MotionId,
  SkinPrefs,
  ThemeMode,
} from './prefs';

function useControllerState(controller: SkinController): SkinPrefs {
  return useSyncExternalStore(controller.subscribe, controller.getPrefs, controller.getPrefs);
}

function useModeState(controller: SkinController): { mode: ThemeMode; isDark: boolean } {
  const get = React.useCallback(() => {
    const s = controller.getMode();
    return s;
  }, [controller]);
  // Memoize snapshot by primitive string so useSyncExternalStore never loops
  const cacheRef = React.useRef<{ mode: ThemeMode; isDark: boolean }>(controller.getMode());
  const getSnapshot = React.useCallback(() => {
    const next = get();
    const prev = cacheRef.current;
    if (prev.mode !== next.mode || prev.isDark !== next.isDark) {
      cacheRef.current = next;
    }
    return cacheRef.current;
  }, [get]);
  return useSyncExternalStore(controller.subscribe, getSnapshot, getSnapshot);
}

function CheckSvg() {
  return (
    <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <polyline points="20 6 9 17 4 12" />
    </svg>
  );
}

const PaletteIcon: React.FC<{ className?: string }> = ({ className }) => (
  <svg
    className={className}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <circle cx="13.5" cy="6.5" r=".5" fill="currentColor" />
    <circle cx="17.5" cy="10.5" r=".5" fill="currentColor" />
    <circle cx="8.5" cy="7.5" r=".5" fill="currentColor" />
    <circle cx="6.5" cy="12.5" r=".5" fill="currentColor" />
    <path d="M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10c.926 0 1.648-.746 1.648-1.688 0-.437-.18-.835-.437-1.125-.29-.289-.438-.652-.438-1.125a1.64 1.64 0 0 1 1.668-1.668h1.996c3.051 0 5.555-2.503 5.555-5.554C21.965 6.012 17.461 2 12 2z" />
  </svg>
);

function MiniPreview({ preset, isDark, mobileFullWidth }: { preset: PresetSelection; isDark: boolean; mobileFullWidth: boolean }) {
  const tokens = preset === 'base' ? null : (isDark ? getPackMeta(preset)?.tokens.dark : getPackMeta(preset)?.tokens.light);
  const bg = tokens?.['--bg-canvas'] ?? (isDark ? '#141414' : '#f5f3ee');
  const side = tokens?.['--bg-sidebar'] ?? (isDark ? '#181816' : '#edeae2');
  const elev = tokens?.['--bg-elevated'] ?? (isDark ? '#252421' : '#ffffff');
  const surf2 = tokens?.['--bg-surface-2'] ?? (isDark ? '#21201d' : '#efece6');
  const brand = tokens?.['--accent-brand'] ?? (isDark ? '#10b981' : '#059669');
  const fill = tokens?.['--accent-brand-fill'] ?? brand;
  const bubble = tokens?.['--bg-user-bubble'] ?? (isDark ? '#162e24' : '#e3f2eb');
  const bubbleFg = tokens?.['--text-user-bubble'] ?? (isDark ? '#f2f0ec' : '#181715');
  const textPrimary = tokens?.['--text-primary'] ?? (isDark ? '#f2f0ec' : '#181715');
  const line = tokens?.['--border-subtle'] ?? 'rgba(120,120,128,0.15)';

  const isLinear = preset === 'linear';
  const isIm = preset === 'imessage';
  const isCool = preset === 'cool-slate';
  const userRadius = preset === 'imessage' ? '10px 3px 10px 10px' : preset === 'linear' ? '7px 3px 7px 7px' : isCool ? '6px 2px 6px 6px' : '9px 3px 9px 9px';
  const assistantRadius = isIm ? '3px 10px 10px 10px' : isLinear || isCool ? '6px' : '8px';

  return (
    <div className="pb-skins-mini" aria-hidden="true" style={{ background: bg, borderColor: line }}>
      <div className="pb-skins-mini-side" style={{ background: side, borderRightColor: line }}>
        <div className="pb-skins-mini-logo" style={{ background: brand, opacity: 0.75 }} />
        <div className="pb-skins-mini-item" style={{ background: isLinear ? tokens?.['--accent-brand-soft'] || surf2 : elev }}>
          <i style={{ background: isLinear ? brand : textPrimary, opacity: isLinear ? 1 : 0.65 }} />
        </div>
        <div className="pb-skins-mini-item">
          <i style={{ background: textPrimary, opacity: 0.22 }} />
        </div>
        <div className="pb-skins-mini-item">
          <i style={{ background: textPrimary, opacity: 0.22 }} />
        </div>
      </div>
      <div className="pb-skins-mini-main">
        <div className="pb-skins-mini-top" style={{ background: textPrimary, opacity: 0.45 }} />
        <div
          className="pb-skins-mini-u"
          style={{
            background: bubble,
            color: bubbleFg,
            borderRadius: userRadius,
            border: `1px solid ${tokens?.['--border-user-bubble'] ?? 'transparent'}`,
          }}
        >
          <i />
        </div>
        <div
          className="pb-skins-mini-a"
          style={{
            background: isIm || mobileFullWidth === undefined ? (isIm ? elev : 'transparent') : 'transparent',
            color: textPrimary,
            borderRadius: assistantRadius,
            border: isIm ? `1px solid ${line}` : '0 solid transparent',
            padding: isIm ? '4px 7px' : '3px 1px',
          }}
        >
          <i />
          <i />
        </div>
        <div className="pb-skins-mini-input" style={{ background: elev, borderColor: line, borderRadius: isIm ? '8px' : '5px' }}>
          <span className="pb-skins-mini-send" style={{ background: fill }} />
        </div>
      </div>
    </div>
  );
}

function Seg<T extends string | number>({
  value,
  options,
  onChange,
  ariaLabel,
}: {
  value: T;
  options: ReadonlyArray<{ value: T; label: string }>;
  onChange: (v: T) => void;
  ariaLabel: string;
}) {
  return (
    <div
      className="pb-skins-seg"
      data-count={options.length}
      data-many={options.length >= 5 ? '1' : '0'}
      role="group"
      aria-label={ariaLabel}
    >
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          className="pb-skins-seg-btn"
          data-active={value === o.value ? '1' : '0'}
          aria-pressed={value === o.value}
          onClick={() => onChange(o.value)}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

function Toggle({ checked, onChange, label }: { checked: boolean; onChange: (v: boolean) => void; label: string }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      className="pb-skins-switch"
      data-on={checked ? '1' : '0'}
      onClick={() => onChange(!checked)}
    >
      <span />
    </button>
  );
}

function MotionDemo({ motion }: { motion: MotionId }) {
  const [replayKey, setReplayKey] = useState(0);
  return (
    <div className="pb-skins-demo" data-skin-motion={motion}>
      <div className="pb-skins-demo-head">
        <span>动效预览 · 当前「{motion === 'ios' ? '灵动' : motion === 'calm' ? '轻柔' : '关闭'}」</span>
        <button type="button" className="pb-skins-demo-btn" onClick={() => setReplayKey((k) => k + 1)}>
          重播
        </button>
      </div>
      <div className="pb-skins-demo-bubbles" key={replayKey}>
        <div className="pb-skins-demo-b pb-skins-demo-b-a pb-demo-replay" style={{ animationDelay: '30ms' }}>
          收到，我来处理这个任务。
        </div>
        <div className="pb-skins-demo-b pb-skins-demo-b-u pb-demo-replay" data-pb-demo-bubble="user" style={{ animationDelay: '110ms' }}>
          好的，顺便把结果整理成卡片 ✨
        </div>
      </div>
    </div>
  );
}

function createSettingsTab(controller: SkinController): React.FC {
  return function ThemeStudioSettings() {
    const prefs = useControllerState(controller);
    const modeState = useModeState(controller);
    const isBase = prefs.preset === 'base';
    const currentMeta = getPackMeta(prefs.preset);

    const onMode = (m: ThemeMode) => controller.setMode(m);
    const onPreset = (p: PresetSelection) => controller.setPreset(p);

    return (
      <div className="pb-skins-root" data-testid="app-skins-panel" data-bridge={controller.getBridgeMode() ? '1' : '0'} data-preset={prefs.preset}>
        <div className="pb-skins-modebar">
          <span className="pb-skins-modebar-label">外观明暗</span>
          <div className="pb-skins-mode-pill" role="group" aria-label="明暗模式">
            {(
              [
                { value: 'light', label: '浅色' },
                { value: 'dark', label: '深色' },
                { value: 'auto', label: '自动' },
              ] as const
            ).map((o) => (
              <button
                key={o.value}
                type="button"
                className="pb-skins-mode-btn"
                data-active={modeState.mode === o.value ? '1' : '0'}
                aria-pressed={modeState.mode === o.value}
                data-theme-mode-option={o.value}
                onClick={() => onMode(o.value)}
              >
                {o.label}
              </button>
            ))}
          </div>
        </div>

        <div>
          <div className="pb-skins-section-head">
            <h4 className="pb-skins-section-title">主题风格</h4>
            <span className="pb-skins-section-note">{isBase ? '当前：平台原生' : `当前：${currentMeta?.label ?? ''}`}</span>
          </div>
          <div className="pb-skins-grid" data-testid="app-skins-grid">
            {PACK_META.map((m) => {
              const selected = prefs.preset === m.id;
              return (
                <button
                  key={m.id}
                  type="button"
                  className="pb-skins-card"
                  data-selected={selected ? '1' : '0'}
                  data-preset-card={m.id}
                  aria-pressed={selected}
                  onClick={() => onPreset(m.id)}
                >
                  <span className="pb-skins-card-check">
                    <CheckSvg />
                  </span>
                  <MiniPreview preset={m.id} isDark={modeState.isDark} mobileFullWidth={prefs.mobileFullWidth} />
                  <div className="pb-skins-card-meta">
                    <div className="pb-skins-card-name">
                      <span>{m.label}</span>
                      <span className="pb-skins-card-tag">{m.tag}</span>
                    </div>
                    <div className="pb-skins-card-desc">{m.shortDesc}</div>
                  </div>
                </button>
              );
            })}
            <button
              type="button"
              className="pb-skins-card"
              data-selected={isBase ? '1' : '0'}
              data-preset-card="base"
              aria-pressed={isBase}
              onClick={() => onPreset('base')}
            >
              <span className="pb-skins-card-check">
                <CheckSvg />
              </span>
              <MiniPreview preset="base" isDark={modeState.isDark} mobileFullWidth={prefs.mobileFullWidth} />
              <div className="pb-skins-card-meta">
                <div className="pb-skins-card-name">
                  <span>平台原生</span>
                  <span className="pb-skins-card-tag">base</span>
                </div>
                <div className="pb-skins-card-desc">完全还原原生界面</div>
              </div>
            </button>
          </div>
        </div>

        <div className="pb-skins-panel-card">
          <div className="pb-skins-panel-card-head">
            <h4 className="pb-skins-section-title" style={{ margin: 0 }}>微调与排版</h4>
            <span className="pb-skins-badge">即时生效 · 自动记忆</span>
          </div>

          {!isBase && prefs.preset === 'imessage' && (
            <div className="pb-skins-row">
              <div>
                <div className="pb-skins-row-label">气泡强调色</div>
                <div className="pb-skins-row-desc">仅作用于「气泡对话」主题的用户气泡与主按钮</div>
              </div>
              <div className="pb-skins-swatches" role="group" aria-label="气泡强调色">
                {(Object.keys(IMESSAGE_ACCENTS) as ImAccentId[]).map((id) => (
                  <button
                    key={id}
                    type="button"
                    className="pb-skins-swatch"
                    style={{ background: IMESSAGE_ACCENTS[id].swatch }}
                    data-active={prefs.accent === id ? '1' : '0'}
                    data-accent-option={id}
                    title={IMESSAGE_ACCENTS[id].label}
                    aria-label={IMESSAGE_ACCENTS[id].label}
                    onClick={() => controller.update({ accent: id })}
                  >
                    {prefs.accent === id ? <CheckSvg /> : null}
                  </button>
                ))}
              </div>
            </div>
          )}

          <div className="pb-skins-row">
            <div>
              <div className="pb-skins-row-label">助手回复样式</div>
              <div className="pb-skins-row-desc">气泡对话默认气泡卡片，其余主题默认无边文档流</div>
            </div>
            <Seg<'theme' | 'bubble' | 'plain'>
              ariaLabel="助手回复样式"
              value={prefs.assistantBubble === null ? 'theme' : prefs.assistantBubble ? 'bubble' : 'plain'}
              options={[
                { value: 'theme', label: '默认' },
                { value: 'bubble', label: '气泡卡片' },
                { value: 'plain', label: '文档流' },
              ]}
              onChange={(v) =>
                controller.update({ assistantBubble: v === 'theme' ? null : v === 'bubble' })
              }
            />
          </div>

          <div className="pb-skins-row">
            <div>
              <div className="pb-skins-row-label">移动端全宽排版</div>
              <div className="pb-skins-row-desc">手机上隐藏助手头像、收紧左侧缩进，正文阅读宽度多出约 20%</div>
            </div>
            <Toggle
              label="移动端全宽排版"
              checked={prefs.mobileFullWidth}
              onChange={(v) => controller.update({ mobileFullWidth: v })}
            />
          </div>

          <div className="pb-skins-row">
            <div>
              <div className="pb-skins-row-label">毛玻璃材质</div>
              <div className="pb-skins-row-desc">侧栏与顶栏磨砂模糊（关闭后使用纯色背景）</div>
            </div>
            <Toggle label="毛玻璃材质" checked={prefs.glass} onChange={(v) => controller.update({ glass: v })} />
          </div>

          <div className="pb-skins-row">
            <div>
              <div className="pb-skins-row-label">动画效果</div>
              <div className="pb-skins-row-desc">灵动 / 轻柔 / 关闭（严格遵循系统「减少动态效果」）</div>
            </div>
            <Seg<MotionId>
              ariaLabel="动画效果"
              value={prefs.motion}
              options={[
                { value: 'ios', label: '灵动' },
                { value: 'calm', label: '轻柔' },
                { value: 'off', label: '关闭' },
              ]}
              onChange={(v) => controller.update({ motion: v })}
            />
          </div>
          {!isBase && <MotionDemo motion={prefs.motion} />}

          <div className="pb-skins-row">
            <div>
              <div className="pb-skins-row-label">头像图标风格</div>
              <div className="pb-skins-row-desc">
                {controller.getBridgeMode()
                  ? '默认使用当前主题配套风格（原生 iconPack）'
                  : '默认使用当前主题配套风格（CSS 兼容覆写）'}
              </div>
            </div>
            <Seg<IconSurfacePref>
              ariaLabel="头像图标风格"
              value={prefs.iconSurface}
              options={[
                { value: 'theme', label: '默认' },
                { value: 'frameless', label: '无边框' },
                { value: 'solid', label: '实底' },
                { value: 'tinted-duotone', label: '双色' },
                { value: 'mono-hairline', label: '线框' },
                { value: 'soft-card', label: '浅底' },
                { value: 'circle', label: '圆泡' },
              ]}
              onChange={(v) => controller.update({ iconSurface: v })}
            />
          </div>

          <div className="pb-skins-row">
            <div>
              <div className="pb-skins-row-label">头像容器形状</div>
              <div className="pb-skins-row-desc">默认使用当前主题配套形状</div>
            </div>
            <Seg<IconShapePref>
              ariaLabel="头像容器形状"
              value={prefs.iconShape}
              options={[
                { value: 'theme', label: '默认' },
                { value: 'rounded', label: '圆角方' },
                { value: 'squircle', label: '超椭圆' },
                { value: 'circle', label: '圆形' },
              ]}
              onChange={(v) => controller.update({ iconShape: v })}
            />
          </div>

          <div className="pb-skins-row">
            <div>
              <div className="pb-skins-row-label">正文字号</div>
              <div className="pb-skins-row-desc">调整对话正文与 Markdown 字号密度（90% / 100% / 110%）</div>
            </div>
            <Seg<SkinPrefs['fontScale']>
              ariaLabel="正文字号"
              value={prefs.fontScale}
              options={[
                { value: 90, label: '紧凑' },
                { value: 100, label: '标准' },
                { value: 110, label: '宽松' },
              ]}
              onChange={(v) => controller.update({ fontScale: v })}
            />
          </div>

          <div className="pb-skins-row">
            <div>
              <div className="pb-skins-row-label">显示悬浮换肤胶囊</div>
              <div className="pb-skins-row-desc">默认关闭不挡屏幕；也可用 ⌘K 搜索「主题」快速切换</div>
            </div>
            <Toggle
              label="显示悬浮换肤胶囊"
              checked={prefs.showSwitcher}
              onChange={(v) => controller.update({ showSwitcher: v })}
            />
          </div>
        </div>

        <div className="pb-skins-footer">
          <button type="button" className="pb-skins-reset-btn" onClick={() => controller.resetTuning()}>
            恢复本主题默认微调
          </button>
          <span>外观主题由「主题与外观」统一管理，浅色 / 深色设置与平台同步联动</span>
        </div>
      </div>
    );
  };
}

/** Optional floating switcher (hidden by default; enabled only via explicit setting or ⌘K command). */
function createSwitcherWidget(controller: SkinController): React.FC {
  return function SkinSwitcherPill() {
    const prefs = useControllerState(controller);
    const [open, setOpen] = useState(false);
    if (!prefs.showSwitcher) return null;
    const cur = getPackMeta(prefs.preset);
    return (
      <div className="pb-skins-switcher-wrap" style={{ position: 'fixed', right: 14, bottom: 'calc(88px + env(safe-area-inset-bottom, 0px))', zIndex: 35 }}>
        {open && (
          <div
            role="menu"
            style={{
              position: 'absolute',
              right: 0,
              bottom: 38,
              width: 210,
              background: 'var(--bg-elevated)',
              border: '1px solid var(--border-subtle)',
              borderRadius: 'var(--radius-lg, 12px)',
              boxShadow: 'var(--shadow-lg)',
              padding: 5,
            }}
          >
            {PACK_META.map((m) => (
              <button
                key={m.id}
                type="button"
                role="menuitem"
                onClick={() => {
                  controller.setPreset(m.id);
                  setOpen(false);
                }}
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  width: '100%',
                  border: 0,
                  background: prefs.preset === m.id ? 'var(--bg-hover)' : 'transparent',
                  color: 'var(--text-primary)',
                  padding: '7px 10px',
                  borderRadius: 7,
                  fontSize: 12,
                  cursor: 'pointer',
                }}
              >
                <span>{m.label}</span>
                <span style={{ color: 'var(--text-muted)' }}>{m.shortLabel}</span>
              </button>
            ))}
            <button
              type="button"
              onClick={() => {
                controller.update({ showSwitcher: false });
                setOpen(false);
              }}
              style={{
                display: 'block',
                width: '100%',
                border: 0,
                borderTop: '1px solid var(--border-subtle)',
                marginTop: 4,
                padding: '7px 10px 3px',
                background: 'transparent',
                color: 'var(--text-muted)',
                fontSize: 11,
                cursor: 'pointer',
                textAlign: 'left',
              }}
            >
              隐藏悬浮胶囊（⌘K 可重开）
            </button>
          </div>
        )}
        <button
          type="button"
          onClick={() => setOpen((o) => !o)}
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: 7,
            height: 34,
            padding: '0 12px',
            borderRadius: 999,
            border: '1px solid var(--border-subtle)',
            background: 'var(--bg-elevated)',
            color: 'var(--text-primary)',
            boxShadow: 'var(--shadow-md)',
            fontSize: 12,
            fontWeight: 600,
            cursor: 'pointer',
          }}
        >
          <span
            style={{
              width: 9,
              height: 9,
              borderRadius: '50%',
              background: prefs.preset === 'base' ? '#059669' : cur?.tokens.light['--accent-brand-fill'],
              display: 'inline-block',
            }}
          />
          {prefs.preset === 'base' ? '原生' : cur?.shortLabel}
        </button>
      </div>
    );
  };
}

export default defineClientPlugin({
  apply(ctx) {
    const controller = createSkinController(ctx.config as Record<string, unknown> | undefined);

    ctx.effect(() => {
      const meta = { id: 'app-skins', label: '主题与外观', group: 'extensions', icon: PaletteIcon };
      const offTab = ctx.slots.registerKeyed('app.settings.tab', 'app-skins', createSettingsTab(controller), {
        meta: meta as never,
        order: 1,
      });
      const offOverlay = ctx.slots.registerList('chat.overlay', createSwitcherWidget(controller), { order: 10 });

      const offs: Array<() => void> = [offTab, offOverlay];
      PACK_META.forEach((m, idx) => {
        offs.push(
          ctx.commands.register({
            id: `app-skins.theme.${m.id}`,
            label: m.tag && m.tag !== m.label ? `主题：${m.label} (${m.tag})` : `主题：${m.label}`,
            description: m.description,
            keywords: `主题 theme 皮肤 外观 ${m.id} ${m.tag.toLowerCase()} ${m.label}`,
            section: 'actions',
            order: 10 + idx,
            run: () => controller.setPreset(m.id),
          }),
        );
      });
      offs.push(
        ctx.commands.register({
          id: 'app-skins.theme.base',
          label: '主题：平台原生 base（完全还原原生界面）',
          description: '关闭全部插件皮肤覆盖，恢复平台原生外观',
          keywords: '主题 theme 原生 base 还原 默认',
          section: 'actions',
          order: 30,
          run: () => controller.setPreset('base'),
        }),
      );
      offs.push(
        ctx.commands.register({
          id: 'app-skins.theme.toggle-switcher',
          label: '主题：显示 / 隐藏悬浮换肤胶囊',
          description: '默认隐藏，按需开启右下角换肤胶囊',
          keywords: '主题 悬浮 换肤 胶囊 switcher',
          section: 'actions',
          order: 31,
          run: () => controller.update({ showSwitcher: !controller.getPrefs().showSwitcher }),
        }),
      );

      return () => {
        for (const off of offs) {
          try {
            off();
          } catch {
            // ignore disposer errors
          }
        }
      };
    });

    return () => {
      controller.dispose();
    };
  },
});
