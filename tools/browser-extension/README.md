# pi-bot 浏览器扩展（MVP）

给 pi-bot 平台的 Bot 一双手：扩展连上平台后，Bot 可以对**当前标签组**里的页面取快照、
查找元素、点击、填写、选择下拉项、读取、滚动、导航、截图。写操作（click/fill/select/navigate/upload/close）
走平台既有工具审批。

## 安装（开发者模式加载已解压）

1. 打开 `chrome://extensions`，右上角开「开发者模式」。
2. 点「加载已解压的扩展程序」，选这个目录（仓库里是 `tools/browser-extension/`；
   日常使用建议拷一份到仓库外稳定路径，见测试验收记录）。
3. 固定 `key` 在 manifest 里，手动加载的扩展 ID 因此稳定（重装不变）。

## 连接平台（登录一次，任意 Bot 可用）

token 绑「浏览器资产」（这台浏览器的扩展安装），不再绑单个 Bot：登录一次后，
平台里任何 Bot 都能经中继使用已连接的资产。本机/远程浏览器一视同仁。

1. 点扩展图标打开 popup，最上面先填**名称**（必填，最多 30 字）。默认名由系统与浏览器自动生成
   （如 `macOS · Chrome`），可改成「办公室 Mac 的 Chrome」这类好认的名字；留空不会发起连接。
2. 填 pi-bot 地址（如 `http://127.0.0.1:3214` 或 `https://pi-bot.example.com`）和登录密码。
   没设访问密码的 pi-bot 密码留空。
3. 点「连接」；状态行显示「已连接 · 127.0.0.1:3214」即成功。密码只在这次请求里使用，不写 storage。
   名称会记在扩展本地：下次打开弹窗自动预填上次的名字。
4. 已连接时点状态行右侧「断开连接」只清本地令牌（instanceId 保留，下次登录复用同一条记录）。
5. 设置 → 浏览器 页显示浏览器名称（不显示 ID），可改名、撤销与下载安装包，不再有连接按钮。

公网地址必须用 `https://`；`http://` 只允许 loopback、私有网段或 `.local` 地址（局域网明文）。
同一浏览器重复登录会复用同一条资产记录（assetId 不变），旧 token 立即失效；新建时若名称
与已有活跃浏览器重复会自动加序号（`名称 2`、`名称 3`…）。在设置页改名后，弹窗再次登录不会把名字覆盖回去。

令牌只放在 WebSocket 子协议里（`pibot.token.<token>`），不再拼进连接地址的查询参数；
地址、日志和错误信息里都不会出现令牌明文。已连接的浏览器重新加载扩展后会自动用新方式重连，
**不需要重新登录**（token 未变）；平台侧旧 token 不受影响。

### 工作标签页（按对话隔离）

每个对话在扩展里有自己的工作标签页（作用域按对话隔离、互不覆盖），
在同一个 `pi-bot` 标签组内。直接对 Bot 说网址，`browser_navigate` 会为本对话
自动新建工作页；带 scope 的 Bot 命令要操作组外页面（显式 tabId 或当前活动页）时，
扩展会自动接管并归组，不需要在 popup 里手动点「接管」。

## 工具（Bot 侧）

`browser_snapshot` / `browser_find` / `browser_select` / `browser_click` / `browser_fill` /
`browser_upload` / `browser_read` / `browser_scroll` / `browser_navigate` / `browser_close` /
`browser_screenshot`（先 `tool_search` 再调）。

- 快照返回元素 uid 列表（tag/role、名称、type、是否禁用、是否在视口内，文件控件标 `[文件控件]`）、标签页列表与
  最近控制台报错。uid 一次给整页可交互元素编好（不受列表分页影响），但只在当次快照内有效：
  页面更新后拿旧 uid 操作会明确提示「页面已更新，请重新取快照」，不会误点到别的元素。
  列表按字符预算分页，超出时提示已列出多少、用 `offset` 继续（可选 `limit`）。快照里的浏览器行只显示名称。
- `browser_find` 按语义查找元素：`text`（可见文本包含，不区分大小写）/`role`（ARIA role，含 HTML 隐式 role）/
  `label`/`placeholder`/`testid` 至少给一个，可用 `scope`（某个元素 uid）限定范围，`limit` 默认 10、上限 50；
  返回 uid + role + 名称，零命中给相近候选。只读、不审批；不接受 CSS/XPath（避免任意选择器注入）。
- `browser_select` 给选择框选值：`uid` 指向原生 `select` 或 `role=combobox/listbox` 的自定义下拉，
  `label`/`value`/`index` 至少给一个（`label` 优先）。原生 `select` **不点 option**（系统弹层点不到），
  而是校验选项存在后设值、派发 `input`/`change` 并回读确认；自定义下拉点开后用真实鼠标点选项、
  回读触发器显示值，只高亮未提交会如实报；禁用项拒绝，找不到选项时列出当前可见选项。
- 多浏览器连接时，`browser_*` 工具的 `assetId` 参数填**浏览器名称**（忽略大小写与首尾空白；旧 assetId 仍兼容）；
  名称重复或找不到时，错误信息会列出当前已连接的浏览器名称，不会暴露内部 ID。
- 文件选择口（`input[type=file]`、关联 `<label>` 或 JS 调起 `input.click()`）在 Bot `browser_click` 前布防拦截，
  不弹出系统原生选择器，直接提示改用 `browser_upload`。
- 密码框（`type=password`）不进快照、不可读不可填；验证码（OTP/MFA）、银行卡号/CVV/有效期、
  证件号（SSN/身份证/护照）等敏感字段在快照里标 `[敏感]`、值显示为 `[已隐藏]`，`browser_fill` 跳过、
  `browser_read` 不读出；cookie/session 不上传。
- 控制台报错由 MAIN world 缓冲（上限 50 条/标签页），随快照一起回。
- `browser_close` 只关闭本对话 pi-bot 标签组内的工作页（省略 `tabId` 时关绑定的那一页）；用户自己的标签页永不关闭，
  目标页已不存在按「已经关闭」返回。

## 文件

- `manifest.json`：MV3 清单（固定 key；私钥在仓库外，不入库）
- `icons/`：平台 logo SVG 与 16/32/48/128 PNG 扩展图标
- `sw.js`：service worker（WebSocket 保活/重连、登录换令牌、tab 组、十一个工具的命令编排）
- `lib/logic.js`：纯逻辑（地址归一、令牌子协议、退避、快照序列化、敏感字段判定、文件选择口判定），有 node 单测
- `lib/cursor-motion.js`：虚拟光标弧线运动规划，有 node 单测
- `popup.html/css/js`：单列连接状态、按需停止按钮、连接表单（名称 + 地址 + 密码）
- `content.js`：全框架快照采集与 click 文件选择口一次性捕获拦截（ISOLATED world）
- `content/file-guard-main.js`：Bot click 短窗口内拦截 JS 调起的 `input.click()` / `showPicker()`（MAIN world）
- `content/console-main.js`：页面 console.error / window 错误缓冲（MAIN world）
- `content/console-bridge.js`：把缓冲转给 service worker（ISOLATED world）
