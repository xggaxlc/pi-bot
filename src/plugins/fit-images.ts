/**
 * `fit-images` 的扩展名。它不在 `PLUGIN_META` 里（不是可开关的插件）：图片压缩是落库前的最后一道处理，
 * 关掉它只会让坏图或超大图直接进对话。
 *
 * 位置由 `ThreadService.extensionsFor()` 决定：永远排在**所有**扩展之后（内置 + 用户功能扩展），
 * 因为只有排最后，前面所有 `afterTool` 追加或改写的图片才会经过它。
 */
export const FIT_IMAGES_EXTENSION = 'fit-images';
