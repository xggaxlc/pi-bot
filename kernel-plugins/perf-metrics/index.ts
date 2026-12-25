import { defineKernelPlugin } from 'pi-bot/kernel';

/**
 * Built-in `perf-metrics` Cordis kernel plugin.
 * All rendering lives in `client.tsx` via the `runtime.metrics` and `message.footer` UI slots.
 */
export default defineKernelPlugin({
  name: 'perf-metrics',
  apply() {},
});
