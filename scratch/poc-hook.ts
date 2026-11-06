import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { Harness, MemoryStorage, ToolTask, createRegistry, defineExtension, defineTool, hook } from '@earendil-works/pi-durable';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { obj, str } from '@earendil-works/pi-schema';
import path from 'node:path';
import os from 'node:os';

const ctx = BACKGROUND_CONTEXT;
const models = await ModelRuntime.create({ modelsPath: path.join(os.homedir(), '.pi', 'agent', 'models.json') } as never);

const echo = defineTool({
  name: 'echo',
  description: 'Echo text back.',
  parameters: obj({ text: str() }),
  execute: async (args) => { console.log('  echo execute', args.text); return { output: [{ type: 'text', text: `echo:${args.text}` }] }; },
});

let asked = 0;
const Guard = defineExtension({
  name: 'guard',
  hooks: [hook(ToolTask, { beforeTool: async (call) => {
    if (call.name !== 'echo') return undefined;
    asked++;
    console.log('  asking approval for', call.id, Date.now());
    const approved = await new Promise<boolean>((resolve) => setTimeout(() => { console.log('  timer fires'); resolve(true); }, 300));
    console.log('  approved', approved, Date.now());
    return undefined;
  } })],
});

const registry = createRegistry();
registry.install(Guard);
registry.install(defineExtension({ name: 'echo-ext', tools: [echo] }));

const harness = await Harness.open(new MemoryStorage(), {
  models, registry,
  onReport: (r) => console.warn('report', r.kind, String(r.error ?? '')),
}, ctx);
harness.resume();
const root = await harness.root(ctx, { agent: { model: { provider: 'magpie', modelId: 'remote-magpie/opencode-go/deepseek-v4.1-flash' } } });
console.log('submit', Date.now());
const sub = await root.submit({ type: 'input', content: '请调用 echo 工具（参数 text="hi"），然后告诉我工具返回了什么。' }, ctx);
const settled = await sub.wait(ctx);
console.log('settled', settled.status, 'asked=', asked);
await harness.close(ctx);
