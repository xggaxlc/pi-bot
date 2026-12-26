import { defineKernelPlugin } from 'pi-bot/kernel';

/**
 * 主题与外观中心（内置插件）：统一管理浅色/深色与精选主题包（Theme Pack Registry）。
 * 服务端零副作用、零服务依赖；全部外观与交互在 client.tsx 中通过主题注册中心与 CSS 变量生效。
 */
export default defineKernelPlugin({
  name: 'app-skins',
  apply() {},
});
