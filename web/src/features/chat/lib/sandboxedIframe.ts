export interface ExtensionActionPayload {
  actionId: string;
  values?: Record<string, unknown>;
  selectedIds?: string[];
  customText?: string;
}

export const MAX_IFRAME_HTML_BYTES = 128 * 1024;
export const MIN_IFRAME_HEIGHT = 80;
export const MAX_IFRAME_HEIGHT = 640;
export const DEFAULT_IFRAME_HEIGHT = 220;

export const IFRAME_SANDBOX_ATTR = 'allow-scripts allow-forms';

/**
 * Strict CSP enforced inside every sandboxed `srcdoc` extension widget:
 * - Zero outbound HTTP/fetch/XHR/image/script requests (`default-src 'none'; connect-src 'none'; form-action 'none'`)
 * - Self-contained inline scripts/styles + data/blob images only.
 */
export const IFRAME_SANDBOX_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; form-action 'none'; frame-src 'none'; object-src 'none'; base-uri 'none';";

/**
 * Relaxed CSP for untrusted HTML attachment previews:
 * - Allows external images, stylesheets, and fonts (https:/http:).
 * - Still blocks external scripts, network fetch/XHR, form submissions, nested iframes, objects, and base-uri changes.
 */
export const PREVIEW_HTML_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline' https: http:; img-src data: blob: https: http:; font-src data: https: http:; connect-src 'none'; form-action 'none'; frame-src 'none'; object-src 'none'; base-uri 'none';";

export const SYNCED_THEME_CSS_VARS = [
  '--bg-canvas',
  '--bg-sidebar',
  '--bg-surface',
  '--bg-surface-2',
  '--bg-elevated',
  '--bg-hover',
  '--bg-active',
  '--bg-code',
  '--bg-code-header',
  '--text-primary',
  '--text-secondary',
  '--text-muted',
  '--text-code',
  '--text-code-muted',
  '--border-subtle',
  '--border-strong',
  '--border-code',
  '--accent-brand',
  '--accent-brand-fill',
  '--accent-brand-fg',
  '--accent-brand-soft',
  '--radius-xs',
  '--radius-sm',
  '--radius-md',
  '--radius-lg',
  '--radius-xl',
  '--radius-2xl',
] as const;

export interface IframeThemeSnapshot {
  theme: 'light' | 'dark';
  cssVars: Record<string, string>;
}

const FALLBACK_LIGHT_VARS: Record<string, string> = {
  '--bg-canvas': '#f5f3ee',
  '--bg-sidebar': '#edeae2',
  '--bg-surface': '#fcfbf8',
  '--bg-surface-2': '#efece6',
  '--bg-elevated': '#ffffff',
  '--bg-hover': 'rgba(24, 23, 21, 0.045)',
  '--bg-active': 'rgba(24, 23, 21, 0.08)',
  '--bg-code': '#191816',
  '--bg-code-header': '#22201d',
  '--text-primary': '#181715',
  '--text-secondary': '#57534e',
  '--text-muted': '#6c665e',
  '--text-code': '#e7e5e4',
  '--text-code-muted': '#a8a29e',
  '--border-subtle': 'rgba(24, 23, 21, 0.085)',
  '--border-strong': 'rgba(24, 23, 21, 0.17)',
  '--border-code': 'rgba(242, 240, 236, 0.12)',
  '--accent-brand': '#059669',
  '--accent-brand-fill': '#047857',
  '--accent-brand-fg': '#ffffff',
  '--accent-brand-soft': 'rgba(5, 150, 105, 0.11)',
  '--radius-xs': '4px',
  '--radius-sm': '6px',
  '--radius-md': '8px',
  '--radius-lg': '10px',
  '--radius-xl': '12px',
  '--radius-2xl': '12px',
};

const FALLBACK_DARK_VARS: Record<string, string> = {
  '--bg-canvas': '#111110',
  '--bg-sidebar': '#141311',
  '--bg-surface': '#181816',
  '--bg-surface-2': '#21201d',
  '--bg-elevated': '#252421',
  '--bg-hover': 'rgba(242, 240, 236, 0.06)',
  '--bg-active': 'rgba(242, 240, 236, 0.11)',
  '--bg-code': '#191816',
  '--bg-code-header': '#22201d',
  '--text-primary': '#f2f0ec',
  '--text-secondary': '#b5b0a8',
  '--text-muted': '#958f86',
  '--text-code': '#e7e5e4',
  '--text-code-muted': '#a8a29e',
  '--border-subtle': 'rgba(242, 240, 236, 0.09)',
  '--border-strong': 'rgba(242, 240, 236, 0.18)',
  '--border-code': 'rgba(242, 240, 236, 0.12)',
  '--accent-brand': '#10b981',
  '--accent-brand-fill': '#10b981',
  '--accent-brand-fg': '#051b11',
  '--accent-brand-soft': 'rgba(16, 185, 129, 0.15)',
  '--radius-xs': '4px',
  '--radius-sm': '6px',
  '--radius-md': '8px',
  '--radius-lg': '10px',
  '--radius-xl': '12px',
  '--radius-2xl': '12px',
};

const HEAD_PREFIX_RE = /^\s*(?:<!doctype\b[^>]*>\s*)?(?:<html\b(?:[^>"']|"[^"]*"|'[^']*')*>\s*)?<head\b(?:[^>"']|"[^"]*"|'[^']*')*>/i;
const HTML_PREFIX_RE = /^\s*(?:<!doctype\b[^>]*>\s*)?<html\b(?:[^>"']|"[^"]*"|'[^']*')*>/i;
/**
 * `<meta http-equiv="refresh">` (any case / quote / whitespace variant) lets sandboxed widget HTML navigate
 * its own frame away from the sanitized `srcdoc`. Such tags are stripped before wrapping.
 *
 * Residual risk: script-driven self-navigation (`location.href = …`) cannot be stripped statically. It is
 * contained at runtime instead — `SandboxedIframeBlock` counts `load` events and unmounts the frame as soon
 * as a second one fires (see `loadCountRef` / `navigatedAway` there).
 */
const META_REFRESH_RE =
  /<meta\b(?:[^>"']|"[^"]*"|'[^']*')*?\bhttp-equiv\s*=\s*(?:"\s*refresh\s*"|'\s*refresh\s*'|refresh\b)(?:[^>"']|"[^"]*"|'[^']*')*>/gi;

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_PAYLOAD_DEPTH = 8;
const MAX_PAYLOAD_KEYS = 64;
const MAX_SELECTED_IDS = 64;
const MAX_SELECTED_ID_LEN = 128;

export function utf8ByteLength(text: string): number {
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(text).length;
  }
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4;
      i += 1;
    } else bytes += 3;
  }
  return bytes;
}

export function clampIframeHeight(raw?: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return DEFAULT_IFRAME_HEIGHT;
  return Math.min(MAX_IFRAME_HEIGHT, Math.max(MIN_IFRAME_HEIGHT, Math.round(raw)));
}

/** Reads current host light/dark mode and CSS custom properties safely (SSR-safe). */
export function readDocumentThemeSnapshot(): IframeThemeSnapshot {
  if (typeof document === 'undefined' || typeof window === 'undefined') {
    return { theme: 'light', cssVars: { ...FALLBACK_LIGHT_VARS } };
  }
  const root = document.documentElement;
  const isDark =
    root.classList.contains('dark') ||
    root.dataset.theme === 'dark' ||
    (root.dataset.theme !== 'light' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-color-scheme: dark)').matches);
  const theme: 'light' | 'dark' = isDark ? 'dark' : 'light';
  const defaults = isDark ? FALLBACK_DARK_VARS : FALLBACK_LIGHT_VARS;
  const computed = window.getComputedStyle(root);
  const cssVars: Record<string, string> = {};
  for (const name of SYNCED_THEME_CSS_VARS) {
    const val = computed.getPropertyValue(name).trim();
    if (val) {
      cssVars[name] = val;
    } else if (defaults[name]) {
      cssVars[name] = defaults[name];
    }
  }
  return { theme, cssVars };
}

function escapeJsonForScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function buildCssVarDecls(cssVars: Record<string, string>): string {
  const lines: string[] = [];
  for (const [k, v] of Object.entries(cssVars)) {
    if (!/^--[a-zA-Z0-9_-]+$/.test(k)) continue;
    const cleanVal = String(v).replace(/[;<>{}]/g, '').trim();
    if (cleanVal) lines.push(`${k}: ${cleanVal};`);
  }
  return lines.join(' ');
}

function buildBridgeBootstrap(channel: string, theme: 'light' | 'dark', cssVars: Record<string, string>): string {
  const cspMeta = `<meta http-equiv="Content-Security-Policy" content="${IFRAME_SANDBOX_CSP}">`;
  const baseStyle = `<style id="pi-bot-sandbox-theme">:root{color-scheme:${theme};${buildCssVarDecls(cssVars)}}html,body{margin:0;padding:0;background:transparent;color:var(--text-primary,#181715);font-family:var(--font-sans,system-ui,-apple-system,sans-serif);font-size:13px;line-height:1.5;}*{box-sizing:border-box;}</style>`;
  const bridgeScript = `<script>(function(){var ch=${escapeJsonForScript(channel)};var listeners=[];function applyTheme(t,vars){var r=document.documentElement;if(t==='dark'||t==='light'){r.dataset.theme=t;r.style.colorScheme=t;api.theme=t;}if(vars&&typeof vars==='object'){for(var k in vars){if(Object.prototype.hasOwnProperty.call(vars,k)&&/^--[a-zA-Z0-9_-]+$/.test(k)){r.style.setProperty(k,String(vars[k]));}}}}var api={theme:${escapeJsonForScript(theme)},data:null,disabled:false,postAction:function(actionId,payload){if(typeof actionId!=='string'||!actionId.trim())return;var msg={type:'pi-bot:action',channel:ch,actionId:actionId.trim()};if(payload&&typeof payload==='object'){if(payload.values&&typeof payload.values==='object')msg.values=payload.values;if(Array.isArray(payload.selectedIds))msg.selectedIds=payload.selectedIds;if(typeof payload.customText==='string')msg.customText=payload.customText;}window.parent.postMessage(msg,'*');},resize:function(height){if(typeof height==='number'&&isFinite(height)){window.parent.postMessage({type:'pi-bot:resize',channel:ch,height:height},'*');}},onMessage:function(fn){if(typeof fn==='function')listeners.push(fn);return function(){var i=listeners.indexOf(fn);if(i>=0)listeners.splice(i,1);};},ready:function(){window.parent.postMessage({type:'pi-bot:ready',channel:ch},'*');}};window.addEventListener('message',function(ev){var d=ev.data;if(!d||typeof d!=='object'||d.channel!==ch)return;if(d.type==='pi-bot:init'||d.type==='pi-bot:theme'){applyTheme(d.theme,d.cssVars);}if(d.type==='pi-bot:init'||d.type==='pi-bot:update'){if('data' in d)api.data=d.data;if(typeof d.disabled==='boolean')api.disabled=d.disabled;}var clean={};for(var k in d){if(Object.prototype.hasOwnProperty.call(d,k)&&k!=='channel')clean[k]=d[k];}for(var i=0;i<listeners.length;i++){try{listeners[i](clean);}catch(_e){}}});window.piBot=api;if(document.readyState==='loading'){document.addEventListener('DOMContentLoaded',function(){api.ready();});}else{api.ready();}})();</script>`;
  return `${cspMeta}${baseStyle}${bridgeScript}`;
}

/**
 * Wraps self-contained extension HTML into a CSP-hardened `srcdoc` document with
 * theme CSS variables and a channel-authenticated `window.piBot` postMessage bridge.
 */
export function buildSandboxedSrcdoc(input: {
  html: string;
  channel: string;
  theme: 'light' | 'dark';
  cssVars: Record<string, string>;
}): string {
  const bootstrap = buildBridgeBootstrap(input.channel, input.theme, input.cssVars);
  const raw = input.html.replace(META_REFRESH_RE, '').trim();

  if (HEAD_PREFIX_RE.test(raw)) {
    return raw.replace(HEAD_PREFIX_RE, (match) => `${match}${bootstrap}`);
  }
  if (HTML_PREFIX_RE.test(raw)) {
    return raw.replace(HTML_PREFIX_RE, (match) => `${match}<head><meta charset="utf-8">${bootstrap}</head>`);
  }
  return `<!DOCTYPE html><html data-theme="${input.theme}"><head><meta charset="utf-8">${bootstrap}</head><body>${raw}</body></html>`;
}

/**
 * Wraps untrusted HTML attachment previews with `PREVIEW_HTML_CSP` (allowing external images,
 * stylesheets, and fonts while still blocking external scripts, network fetch/XHR, form
 * submissions, and nested iframes) and strips meta-refresh tags, without injecting the
 * `window.piBot` bridge or extension styles.
 */
export function buildPreviewHtmlSrcdoc(html: string): string {
  const cspMeta = `<meta http-equiv="Content-Security-Policy" content="${PREVIEW_HTML_CSP}">`;
  const raw = html.replace(META_REFRESH_RE, '').trim();

  if (HEAD_PREFIX_RE.test(raw)) {
    return raw.replace(HEAD_PREFIX_RE, (match) => `${match}${cspMeta}`);
  }
  if (HTML_PREFIX_RE.test(raw)) {
    return raw.replace(HTML_PREFIX_RE, (match) => `${match}<head><meta charset="utf-8">${cspMeta}</head>`);
  }
  return `<!DOCTYPE html><html><head><meta charset="utf-8">${cspMeta}</head><body>${raw}</body></html>`;
}

export type ParsedIframeMessage =
  | { type: 'pi-bot:ready' }
  | { type: 'pi-bot:resize'; height: number }
  | { type: 'pi-bot:action'; payload: ExtensionActionPayload };

function sanitizeNestedValue(raw: unknown, depth: number): unknown {
  if (depth > MAX_PAYLOAD_DEPTH) return undefined;
  if (raw === null || typeof raw === 'string' || typeof raw === 'boolean') return raw;
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : undefined;
  if (Array.isArray(raw)) {
    const out: unknown[] = [];
    for (let i = 0; i < raw.length && out.length < MAX_PAYLOAD_KEYS; i += 1) {
      const clean = sanitizeNestedValue(raw[i], depth + 1);
      if (clean !== undefined) out.push(clean);
    }
    return out;
  }
  if (typeof raw === 'object') {
    const out: Record<string, unknown> = {};
    let count = 0;
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (FORBIDDEN_KEYS.has(k)) continue;
      if (count >= MAX_PAYLOAD_KEYS) break;
      const clean = sanitizeNestedValue(v, depth + 1);
      if (clean !== undefined) {
        out[k] = clean;
        count += 1;
      }
    }
    return out;
  }
  return undefined;
}

function sanitizePlainRecord(raw: unknown): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, unknown> = {};
  let count = 0;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (FORBIDDEN_KEYS.has(k)) continue;
    if (count >= MAX_PAYLOAD_KEYS) break;
    const clean = sanitizeNestedValue(v, 1);
    if (clean !== undefined) {
      out[k] = clean;
      count += 1;
    }
  }
  return out;
}

/**
 * Strictly validates an inbound `postMessage` payload from a sandboxed extension iframe.
 * Rejects any message whose channel nonce does not match `expectedChannel`.
 */
export function parseIframeMessage(raw: unknown, expectedChannel: string): ParsedIframeMessage | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const msg = raw as Record<string, unknown>;
  if (msg.channel !== expectedChannel) return null;

  if (msg.type === 'pi-bot:ready') {
    return { type: 'pi-bot:ready' };
  }
  if (msg.type === 'pi-bot:resize') {
    if (typeof msg.height !== 'number' || !Number.isFinite(msg.height)) return null;
    return { type: 'pi-bot:resize', height: clampIframeHeight(msg.height) };
  }
  if (msg.type === 'pi-bot:action') {
    const actionId = typeof msg.actionId === 'string' ? msg.actionId.trim() : '';
    if (!actionId || actionId.length > 64) return null;
    const values = sanitizePlainRecord(msg.values);
    const selectedIds = Array.isArray(msg.selectedIds)
      ? msg.selectedIds
          .filter((x): x is string => typeof x === 'string' && x.length <= MAX_SELECTED_ID_LEN)
          .slice(0, MAX_SELECTED_IDS)
      : undefined;
    const customText = typeof msg.customText === 'string' ? msg.customText.slice(0, 4000) : undefined;
    return {
      type: 'pi-bot:action',
      payload: {
        actionId,
        ...(values ? { values } : {}),
        ...(selectedIds ? { selectedIds } : {}),
        ...(customText !== undefined ? { customText } : {}),
      },
    };
  }
  return null;
}
