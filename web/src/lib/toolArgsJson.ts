/**
 * 工具入参对象的序列化文本 / 等值比较（memo 与 store 合并的热路径）。
 *
 * 背景（#567 P2）：`processGroupEqual`、`entriesEquivalent` 每帧都要回答「这条 entry 的参数变了没有」，
 * 原来的实现每次都对**同一个对象**重新 `JSON.stringify`——一个 2MB 的 `write` 入参会在每次渲染里被序列化
 * 若干遍。这里按对象身份把文本缓存进 `WeakMap`：对象不可变、身份稳定时只算一次；对象换了（新投影来的）
 * 自然重新算，缓存随对象被回收，不占额外生命周期。
 */
const jsonCache = new WeakMap<object, string>();

export function toolArgsJson(args?: Record<string, unknown>): string {
  if (!args) return '';
  const hit = jsonCache.get(args);
  if (hit !== undefined) return hit;
  let json = '';
  try {
    json = JSON.stringify(args) ?? '';
  } catch {
    json = '';
  }
  jsonCache.set(args, json);
  return json;
}

/**
 * 两个入参是否等价。序列化失败（循环引用等）时不敢判等：返回 `false` 让调用方重渲染，
 * 宁可多画一帧也不要把真变了的参数当没变。
 */
export function toolArgsEqual(
  a?: Record<string, unknown>,
  b?: Record<string, unknown>,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  const left = toolArgsJson(a);
  if (!left) return false;
  const right = toolArgsJson(b);
  if (!right) return false;
  return left === right;
}
