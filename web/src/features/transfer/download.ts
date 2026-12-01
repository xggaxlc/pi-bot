/**
 * 把导出得到的 zip 交给浏览器下载（迁移页签里唯一碰 DOM 的辅助函数）。
 *
 * 为什么不用 `<a href="/api/bots/export">`：导出是 `POST` + JSON 请求体，不能是普通链接。
 * 这里只做 `Blob → Object URL → a[download]`，不判断内容、不发第二个请求。
 */
export function saveBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.rel = 'noopener';
  // 必须在文档里才能让部分浏览器（Safari）真的触发下载。
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  // 立刻 revoke 会把进行中的下载掐断，放到下一轮事件循环。
  setTimeout(() => URL.revokeObjectURL(url), 0);
}
