/**
 * 全平台统一的凭据输入框（#454 的组合，抽成一个组件）。
 *
 * 为什么不直接用 `type="password"`：浏览器密码管理器只认 password 字段，一旦认出来就会往里填已保存的密码、
 * 或者建议一个随机强密码，`autocomplete="off"` 基本无效。所以凭据框一律 `type="text"` + `-webkit-text-security: disc`
 * 打码，再叠上 1Password / LastPass / Bitwarden 的忽略属性；不支持打码的浏览器（Firefox）由
 * `lib/secretInput` 退回 `type="password"`，宁可被密码管理器认出来，也不能把凭据显示成明文。
 *
 * 显隐按钮必须是可聚焦的普通按钮（`tabIndex={-1}` 会让键盘用户看不见自己输入的内容）。
 */

import React, { useState } from 'react';
import { Eye, EyeOff } from 'lucide-react';
import { useI18n } from '../lib/i18n';
import { isSecretVarReference, secretInputMaskStyle, secretInputType } from '../lib/secretInput';

export interface SecretInputProps {
  value: string;
  onChange: (value: string) => void;
  name?: string;
  id?: string;
  placeholder?: string;
  /** 输入框的无障碍名；有 `<label htmlFor>` 时可以省略。 */
  ariaLabel?: string;
  disabled?: boolean;
  /** 多行凭据（如整段 PEM）。目前没有调用方用到，保留给扩展表单。 */
  multiline?: boolean;
  rows?: number;
  maxLength?: number;
  /** 受控显隐；省略时组件内部维护显隐状态。 */
  revealed?: boolean;
  onRevealedChange?: (revealed: boolean) => void;
  /** 值形如 `${VAR}` 时明文显示（引用本身不是机密，真值在隔离凭据库里）。 */
  revealVarRefs?: boolean;
  /** 显隐按钮的无障碍名词：`显示{toggleLabel}` / `隐藏{toggleLabel}`。 */
  toggleLabel?: string;
  hideToggle?: boolean;
  /** 输入框自身的 class。 */
  className?: string;
  /** 外层 `relative` 容器的 class（栅格跨度、flex 布局等写在这里）。 */
  wrapperClassName?: string;
  toggleClassName?: string;
}

const DEFAULT_WRAPPER_CLASS = 'relative flex items-center';
const DEFAULT_TOGGLE_CLASS =
  'absolute right-2 top-1/2 -translate-y-1/2 p-1 rounded-md text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer disabled:opacity-55 disabled:cursor-not-allowed';

export const SecretInput: React.FC<SecretInputProps> = ({
  value,
  onChange,
  name,
  id,
  placeholder,
  ariaLabel,
  disabled = false,
  multiline = false,
  rows = 3,
  maxLength,
  revealed,
  onRevealedChange,
  revealVarRefs = false,
  toggleLabel,
  hideToggle = false,
  className,
  wrapperClassName = DEFAULT_WRAPPER_CLASS,
  toggleClassName = DEFAULT_TOGGLE_CLASS,
}) => {
  const { t } = useI18n();
  const resolvedToggleLabel = toggleLabel ?? t('dialogs.secretInput.defaultAria');
  const [innerRevealed, setInnerRevealed] = useState(false);
  const shown = revealed ?? innerRevealed;
  const varRef = revealVarRefs && isSecretVarReference(value);
  const hidden = !shown && !varRef;

  const toggle = () => {
    const next = !shown;
    if (revealed === undefined) setInnerRevealed(next);
    onRevealedChange?.(next);
  };

  // 密码管理器只认 type="password"：text + 打码是默认，打码不可用（Firefox）时才退回 password。
  const shared = {
    id,
    name,
    value,
    disabled,
    placeholder,
    'aria-label': ariaLabel,
    autoComplete: 'off' as const,
    autoCorrect: 'off' as const,
    autoCapitalize: 'off' as const,
    spellCheck: false,
    'data-1p-ignore': 'true',
    'data-lpignore': 'true',
    'data-bwignore': 'true',
    'data-secret-input': '',
    style: secretInputMaskStyle(hidden),
    className,
    onChange: (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
      onChange(event.target.value),
  };

  return (
    <div className={wrapperClassName}>
      {multiline ? (
        <textarea {...shared} rows={rows} maxLength={maxLength} />
      ) : (
        <input {...shared} type={secretInputType(hidden)} maxLength={maxLength} />
      )}
      {hideToggle ? null : (
        <button
          type="button"
          onClick={toggle}
          disabled={disabled}
          aria-pressed={shown}
          aria-label={t(shown ? 'dialogs.secretInput.hideWithLabel' : 'dialogs.secretInput.showWithLabel', { label: resolvedToggleLabel })}
          className={toggleClassName}
        >
          {shown ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
        </button>
      )}
    </div>
  );
};
