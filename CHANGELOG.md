

## v0.58.1 — 2027-01-02

### 更新内容

- **架构守卫漏报修正**：外层同名 `createRequire` 工厂被遮蔽时，内层重新声明的真实加载器不再被漏计依赖边（#1278）。
- **README 日志示例修正**：中英文 README 的 `npm run bot logs -f` 改为 `npm run bot -- logs -f`，`-f` 不会再被 npm 吞掉、能正常跟踪新日志（#1279）。

- docs: use npm run bot -- logs -f in README examples (#1279) (#1280)
- fix(check-arch): restore require tracking when inner scope redeclares createRequire loader (#1278) (#1281)

## v0.58.0 — 2027-01-02

### 更新内容

- **底层 SDK 升级至 1.12.0**：模型运行时在重载、重建与关停时会正确释放旧实例——重载模型不再打断进行中的鉴权，关停时会等待凭据写入完成。
- **会话中止时排队消息的清理更准确**：改用上游的原子撤回结果，快照之后才到的排队消息也能找回。
- **bash / remote_bash 超时提示更具体**：主 shell 提前退出时，会说明它的退出码与运行时长。
- **README 重写**：中英文 README 精简重写，并刷新了界面截图。

- chore(deps): 升级 @earendil-works/* SDK 至 1.12.0 并落地 3 项底座优化 (#1277)
- docs: rewrite README and refresh v0.57.4 screenshots (#1276)

## v0.57.4 — 2027-01-02

### 更新内容

- **插件契约新增 `createPluginI18n`**：`pi-bot/client` 导出共享的多语言辅助，内置插件（飞书、桌面、Webhook、外部 MCP 工具）已统一改用它；`pi-bot/kernel` 收紧公开导出，不再暴露内部 host 工具值。
- **内部架构清理（不影响界面与用法）**：架构守卫基线清零（跨层违规 0、超长文件 0），`kernel-plugins/` 纳入架构检查，路由不再依赖整个 `Platform`，`src/kernel/` 与 `src/runtime/` 按功能域归档，超大文件拆分，三语 i18n 对等拆分，`scripts/check-arch.mjs` 拆成独立模块。
- **开发侧**：架构守卫修正对 `require` 遮蔽、`createRequire`、`switch` 判别式与带注释 tsconfig 的识别；全量测试入口与测试发现规则统一，不再误跑被排除的 fixtures。

- refactor: Wave 1-4 architecture cleanup (zero arch baseline, ACP bridge unify, route decoupling, dirs & i18n) (#1265)
- fix(check-arch): ignore shadowed require bindings and parse JSONC tsconfig (#1268)
- refactor: Wave 5-8 architecture cleanup (zero arch baseline, ChatArea props, ACP watchdog, Platform types & SDK) (#1269)
- fix(check-arch): track createRequire loaders and switch discriminant scope (#1272)
- fix(test): unify full-test entry discovery with listTestFiles (#1273)
- fix(check-arch): track shadowing of createRequire factory and module namespace bindings (#1275)

## v0.57.3 — 2027-01-01

### 更新内容

- 统一全站下拉框样式：修好 ACP 编辑弹窗高级设置里下拉箭头贴着边框的问题，全站与插件里的下拉都改用同一套样式（箭头位置、尺寸、聚焦样式一致），长选项不再把页面撑出横向滚动
- 手机端顶栏与侧栏 Bot 头像垂直居中修正，顺带修好侧栏状态圆点悬空、窄轨按钮被撑成长方形的问题
- 任务/分身详情弹窗顶部改版：头像与 Bot 名字同一行，状态、模型/思考等级、上下文用量、任务号等信息另起整行铺满、不再缩进
- 跨版本插件重载更稳：页面未刷新而插件已更新时，缺新共享组件的插件会提前报错并在页面提示刷新（不会自动刷新）；只用到旧组件的插件不受影响，继续正常加载

- fix(web): vertically center mobile chat header bot avatar (#1257)
- fix(web): align handoff dialog avatar on title row and span metadata full width (#1258)
- fix(web): unify all select controls onto shared ui/Select (#1259)
- feat(plugins): unify kernel-plugin selects via pi-bot/client Select (#1260)
- fix(plugins): detect stale host shared exports and prompt manual refresh (#1262)
- fix(plugins): validate shared module exports per used binding (#1264)

## v0.57.2 — 2026-12-31

### 更新内容

- **一键更新插件更稳了**：更新时不会再覆盖你还没应用的草稿；仓库里版本标签和同名分支指向不同提交时，会真的按标签那个版本更新；包内实际版本不比已装版本新时会拒绝并说明原因，不再把降级或同版本当成更新成功；更新中途加载失败但文件已换成新版本时，卡片会立刻收起「有新版本」按钮，失败与回滚提示仍保留。
- **修好编辑 Bot 弹窗页签栏的抖动**：从「更多」菜单里选中标题较短的插件页签时，可见页签数不再来回切换。
- fix(kernel): resolve GitHub plugin update follow-ups (#1250-#1253) (#1256)
- fix(web): 修复编辑 Bot 页签栏选中短标题收纳项时可见数量震荡 (#1254) (#1255)

## v0.57.1 — 2026-12-31

### 更新内容

- **备份空间不够时不再误删唯一可用的旧备份**：校验失败的备份会被记下来，不再占用保护名额并优先清理；没有校验标记时改为保守处理，空间真的不够就中止升级并提示手动清理，不拿来历不明的备份开刀。
- **「导入前备份」里还有没认出来的东西就不自动删**：清理前检查目录，发现子目录、软链接等不在列表里的内容就拒绝删除并提示手动清理，备份列表里会标出「含未识别内容」。
- **修复双目录部署升级校验失败后回滚不彻底的问题**：会自动回滚并重新构建前端、同步到部署目录；回滚没成功时会如实报失败，并给出重新构建和同步的手动恢复步骤。
- **修复升级时间轴提前给「安装依赖」打勾的问题**：根目录和 `web/` 都需要安装依赖时，等全部装完才显示成功。
- **修复侧栏「动态」面板的三处小问题**：当前正在看的 Bot 还有未读时，行里如实显示未读与待处理；多个标签页同时开着时删 Bot 不再冲掉别的标签页的最近访问时间；面板一直开着时「最近活跃」的 24 小时窗口会随时间推移。
- fix(upgrade,backup): harden backup space guard, import dir deletion, rollback sync, and deps timeline (#1249)
- fix(web): fix sidebar activity unread, multi-tab prune, and 24h window clock (#1248)

## v0.57.0 — 2026-12-31

### 更新内容

- **编辑 Bot 弹窗的页签不再挤丢**：插件页签变多时，放不下的会收进「更多」菜单里，键盘可上下选择、Esc 只关菜单不关弹窗；桌面端弹窗也从 44rem 放宽到 52rem，手机端抽屉不变。
- **从 GitHub 导入的插件支持检查更新、一键更新**：仓库有新版本时插件卡片会显示「有新版本 x.y.z」和「更新」按钮，点一下按最新 tag 安装，装前自动备份旧版、失败可回滚，开关与配置保持不变；以前从 GitHub 导入的插件需要重新导入一次才会有更新入口。
- feat(web): EditBotModal 页签栏溢出收进「更多」菜单，弹窗桌面宽度放宽到 52rem (#1246)
- feat(kernel-plugins): GitHub 来源插件按最新 tag 检查更新并一键更新 (#1247)

## v0.56.0 — 2026-12-31

### 更新内容

- **Claude（cc-remote）升到 v0.2.1-beansmile.3**：内置的 cc-remote 远程连接程序更新到 v0.2.1-beansmile.3，六个平台的安装包与校验值同步更新。
- **侧栏新增「全部 / 动态」切换**：侧栏搜索框下方多了「全部 / 动态」两档切换。「动态」把智能体分成待处理（待审批 / 等待答复 / 未读）、运行中和最近活跃三组，Bot 多或分组折叠时也能一眼看到谁在等你。
- **安全模式统一成四档**：安全等级统一为「只读 / 严格 / 标准 / YOLO（全开）」四档，在输入框旁就能一键切换，对 Claude 等外接 Bot 同样生效。
- **cc-remote 设置页写明当前版本，可一键切换**：顶部常驻状态条会写清「正在使用 vX，新版 vY 已安装，还没切换」或「正在使用 vY（最新）」，可以一键切换；切换失败会显示自检出的真实原因，并说明当前仍在用哪个版本。
- **工作台「订阅额度」支持 Claude**：Claude（cc-remote）也能在工作台查看订阅剩余额度，样式与原来的 Antigravity 一致。
- **修复：外接 Bot 的跟进提醒条和待办不用再切走切回才看得到**：运行中的外接 Bot 会实时带上待办和跟进提醒，提醒取消、触发或待办清空后界面也会立刻消失，不会残留。
- **改代码或 review 前先读仓库规则**：所有 Bot（含外接 Bot）在某个仓库改代码或做 review 前，会先读目标仓库的 AGENTS.md / CLAUDE.md；外接 Bot 的旧对话需要开新话题才生效。
- chore(cc-remote): pin managed binary to v0.2.1-beansmile.3 (#1236)
- feat(web): 侧栏新增「全部 / 动态」面板切换（待处理 / 运行中 / 最近活跃） (#1237)
- feat(security,acp,web): 统一四档安全模式（含只读与 YOLO）、输入框快捷切换与 ACP 权限收口 (#1238)
- feat(cc-remote): 顶部常驻版本状态条与一键安全切换 (#1239)
- feat(prompt): 提醒原生与 ACP 会话改代码或 review 前先读目标仓库 AGENTS.md / CLAUDE.md (#1243)
- fix(acp,live): ACP 实时帧统一补齐 todos / followUps / backgroundJobs (#1244)
- feat(acp): read subscription quota via ACP quota/status capability (#1245)

## v0.55.0 — 2026-12-31

### 更新内容

- **Bot 头像换成新图案**：20 个内置 Bot 图标全部重绘为极简的纯色剪影加镂空胶囊眼，原有图标选项不变，之前选好的头像不用重选。
- **新增「无边框」头像风格**：外观设置里的「头像图标风格」多了「无边框」一项，平台默认外观默认用它；气泡对话、极速工作台、原生桌面等 8 套主题的外框保持原样，想用回实底也可以选「实底」。
- **头像跟着状态有轻微动效**：Bot 运行或等待处理时头像会轻轻动一下。平台默认外观只在运行或等待处理时动，其它主题行为不变；想关掉可以在外观设置里关闭动画。
- **浅色下偏淡的颜色自动加深**：浅色背景上对比度不够的头像颜色（如绿、粉、橙）会自动加深一档，其余颜色和深色背景不变。
- **外部智能体（ACP）的 Bot 能把长命令放后台**：接入 ACP 的 Bot 在主对话和任务会话里可以把本机长命令放到后台运行，主对话里完成后会自动唤醒它继续。
- **所有 ACP 会话都能用待办清单**：可以读、写、更新待办，未完成的待办每轮都会提醒。
- feat(acp): add platform background jobs and todo tools (#1234)
- feat(web): 无框纯色剪影 + 镂空胶囊眼 Bot 头像与微动效 (#1235)

## v0.54.0 — 2026-12-30

### 更新内容

- **插件可以直接填 GitHub 地址安装**：设置里的「上传插件」改名为「导入插件」，除上传 zip 外，还能填公开 GitHub 地址安装，支持仓库首页、指定分支 / tag / 完整 commit，以及仓库内的子目录（地址带 `/tree/<分支或标签>/<子目录>`）；只支持公开仓库，整仓下载上限 64 MiB，上传 zip 的 4 MiB 上限不变。
- **安装前先看来源**：预览里会显示来源仓库、版本和 commit，校验与试运行照旧可用。
- feat(kernel-plugins): add public GitHub URL import source (#1233)

## v0.53.1 — 2026-12-30

### 更新内容

- **直聊 Claude / Codex 的上下文压缩显示更准确**：和 Claude（cc-remote）、Codex 直接对话时，上下文压缩这一步现在显示为「压缩上下文」，不再误标成「更新执行步骤」。只对新消息生效，旧记录保持不变。
- fix(acp): map context compaction tool calls to acp_compact (#1232)

## v0.53.0 — 2026-12-30

### 更新内容

- **升级更快、过程可见**：升级时把备份校验放到后台，与拉取代码、构建并行进行，并去掉启动时一处多余的数据库查询；升级日志里能看到每一步的耗时和出错的步骤。提速从再下一次升级起生效（这次升级跑的仍是旧版升级程序）。
- **备份可以自己管了**：「数据」设置页新增备份管理，可查看、清理旧备份，并调整保留份数。备份前会先检查磁盘空间，不够时先清旧备份，仍然不够则中止升级（代码不动、服务不重启）；每日备份空间不足时则改为精简备份或跳过这一轮。
- **默认备份份数下调**：升级备份默认 5 份 → 1 份，每日备份默认 7 份 → 3 份。没改过设置的用户，旧备份会按新份数清理，想留更多可在「数据」页调整。每日备份在装上新版后的下一次每日备份成功时清理；升级备份在再下一次升级时清理（这次升级跑的仍是旧版升级程序）。
- **定时任务卡片显示实际生效的模型与思考等级**：任务本身没单独指定时，也能看到实际会用哪个模型、哪个思考等级，以及来源是「任务指定 / 跟随 Bot / 跟随全局」；任务详情弹窗同步显示。
- **单步工具行样式统一**：聊天里的单步工具/思考行去掉灰底，与多步汇总行保持一致。
- feat(backup): add backup retention settings, space guard, and management UI (#1226)
- perf(upgrade): parallelize backup verify, speed up checks, and add upgrade log UI (#1225)
- feat(web): 定时任务卡片显示实际执行的模型与思考等级 (#1223)
- fix(ui): remove pill background from single-step process rows (#1227)

## v0.52.0 — 2026-12-30

### 更新内容

- **备用模型改为下拉选择**：编辑 Bot 的「模型与运行」页签里，备用模型不再手打 `provider/modelId`，改为从模型目录按供应商分组下拉选择，第一项是「不启用」；不在目录里的旧值会保留显示并标出，不会被悄悄清空。
- **备用模型写入与解析修正**：用接口创建或更新 Bot 时，对象形式（`{ provider, modelId }`）的备用模型会先校验目录再保存（不在目录返回 400），不再出现返回成功却清空原配置的情况；切换备用模型时字符串引用先按完整 `provider/modelId` 匹配，找不到才退回按模型 ID 匹配，避免落到别的供应商的同 ID 模型上。
- **排队回合的上下文用量不再串轮**：同一 ACP 会话连续排队的请求，后一轮如果还没上报用量就失败或取消，不再把上一轮的上下文用量写进这一轮的记录；本轮上报过的用量照常保存。
- **工具搜索的精确匹配排序**：两个只有大小写不同的工具都已加载时，按精确名称搜索会优先提示大小写完全一致的那个（`limit` 较小也不会指错）。
- feat(web): 备用模型改为从模型目录下拉选择 (#1222)
- fix(bots): 对象形式备用模型校验并转换（POST/PATCH）(#1215) (#1218)
- fix(models): 字符串模型引用先匹配完整 provider/id，再退回裸 ID (#1220) (#1221)
- fix(acp): 排队回合未上报用量时失败记录不再沿用上一轮用量 (#1214) (#1219)
- fix(tools): tool_search 精确搜索优先大小写完全匹配 (#1216) (#1217)

## v0.51.1 — 2026-12-29

### 更新内容

- **手机端弹窗左侧对齐**：任务/分身详情弹窗与历史话题弹窗在手机上，续行内容不再比标题缩进错位，左右对齐一致。
- **内置 cc-remote 升级到 v0.2.1-beansmile.2**：内置远程连接程序更新到新版（六个平台的二进制及 SHA-256 校验值同步更新）。
- **cc-remote 升级后需手动生效**：升级平台后，要在 cc-remote 设置页点「安装」，再点「保存并切换」，新版 cc-remote 才会生效。
- fix(ui): align continuation rows in handoff and topic history dialogs on mobile (#1212)
- chore(cc-remote): pin managed binary to v0.2.1-beansmile.2 (#1213)

## v0.51.0 — 2026-12-29

### 更新内容

- **外部智能体（ACP）上下文用量不再回退**：工单或分身在回合中自行中止、工具失败后直接结束或异常中断时，本轮已上报的上下文用量会一并保存，重读会话时显示的用量与本轮一致。
- **ACP 工具一步返回时不再丢输出**：工具首帧直接完成或失败（或读文件直接带回结果）时，正文与失败信息都会保留，与先「进行中」再完成的结果一致；首帧即工具时首字耗时照常记录。
- **定时任务与分身指定模型更严格**：显式传 `provider` + `modelId` 时严格按这两个字段精确匹配模型目录，不再回退到裸 ID 匹配，避免悄悄落到别的供应商的同名模型上；找不到会明确报错。
- **创建/更新 Bot 时同样校验模型**：用 `{ provider, modelId }` 对象形式指定模型且不在模型目录中时返回 400，不再把不存在的模型存进 Bot 配置（字符串形式与前端的原有行为不变）。
- **工具搜索精确名优先**：按完整名称搜索延迟工具时，已加载的仅大小写不同的同名工具不会再挡住目标工具；`tool_search` 在已加载和延迟两份列表里都优先找大小写完全一致的匹配。
- **审批卡能分清空行和「只有一个空格的行」**：文件审批的改动对比里，纯空白行会显示可见符号（空格 `␣`、Tab `⇥` 等）和文字说明并支持读屏，真空白行保持空白，能一眼看出是加了还是删了空格；写入预览同步生效。
- **Webhook 升级后旧数据自动迁移**：启用 Webhook 内置插件时，会自动把旧版 `bot.db` 里的端点、HMAC 密钥与待处理（pending）事件一次性迁入插件存储（幂等、不修改旧数据；仅在插件库里还没有端点时触发；在途处理中与历史已完成/失败事件不迁移；插件未对某 Bot 启用时其事件保持待投递）。迁移后端点 ID 与密钥沿用原值，但外部回调地址前缀已是 `/api/webhooks/p/webhooks/in/<id>`。
- fix(acp): persist context usage on agent abort and error replies (#1203) (#1206)
- fix(schedule): match structured model refs strictly by provider and modelId (#1193) (#1207)
- fix(tools): prefer exact-case matches in tool_search fast path (#1194) (#1208)
- fix(web): 文件审批 diff 区分空行与纯空白行 (#1204) (#1205)
- fix(webhooks): 支持一次性迁移旧核心表里的端点、密钥与待处理事件 (#1192) (#1210)
- fix(acp): 工具首帧即终态时保留输出正文 (#1195) (#1209)
- fix(bots): 创建/更新 Bot 时校验对象形式 model 引用是否在模型目录中 (#1211)

## v0.50.0 — 2026-12-29

### 更新内容

- **操作反馈更及时**：SSE 连接断开重连时顶部显示重连提示（短暂抖动不闪烁）；删除、移动、置顶、克隆 Bot 或分组、停止会话等操作失败时会弹出失败原因提示；命令面板里可以直接开关侧栏与右侧面板。
- **审批卡直接看文件改动**：文件写入、编辑的审批卡现在显示文件路径（远程工具带机器标记）与逐行改动对比（新增、删除、上下文），内容较长时默认折叠可展开；写入类卡片标为「写入内容」。
- **停止 Swarm 时各成员同时停止**：不再逐个等待，一个成员响应慢也不会拖住其它成员。
- **侧栏徽标改为「待审批」优先**：同一个 Bot 同时有待审批和未读时优先显示待审批；折叠侧栏的轨道上也会显示徽标，未读数保留在提示文字里。
- **触屏笔记本不再被当成手机**：是否为移动端改按粗指针（以触摸为主的屏幕）或移动系统判断，Windows 触屏笔记本恢复桌面布局，手机与平板行为不变。
- **内核插件前端加载更快**：插件前端脚本已压缩（内置插件合计体积约减 31%），并按内容 hash 长期缓存，插件更新后自动换新地址。
- **减少密钥文件写盘**：bash 执行时密钥的最近使用时间最多每 5 分钟写一次盘，不再每条命令都重写。
- **启动回填修复与启动耗时日志**：修复每次启动都会出现的 `backfilling thread docs failed` 警告（索引中已不存在的旧会话会被跳过，不再让整批回填回滚）；启动日志新增 `boot timing:` 一行，列出各启动步骤耗时，方便定位启动慢在哪一步。
- **外部智能体（ACP）报错更清楚**：工具参数填错（例如远程文件工具漏填机器）时把真实原因回传给智能体，让它改正后继续执行；智能体自己中止时不再记成「已取消」，改为记失败并写明原因（被平台安全规则拦截时会写明是哪个工具）。
- **反向代理后的来源识别更可靠**：`X-Forwarded-For` 改为从右往左取第一个非本机地址，客户端伪造 IP 无法绕过登录失败限流或冒充本机查看健康检查详情；命令行探活跟随 `PI_BOT_HOST`。（取舍：如果本机反代前面还有一层未还原访客真实 IP 的 CDN 或远端代理，经它进来的请求会共用一个登录限流计数。）
- fix(security): 反代后的来源地址不再采信客户端自报值，探活跟随 PI_BOT_HOST (#1197)
- fix(boot): skip missing conversations in thread doc backfill and add boot timing (#1198)
- fix(acp): 包装调用参数填错时回传真实原因，智能体自行中止不再记成已取消 (#1200)
- fix/perf: sidebar approval priority, touch laptop check, plugin bundle minify/cache, secret write throttle (#1199)
- feat(web): add SSE reconnecting hint, action error toast, and command palette toggles (#1201)
- feat: 审批卡文件改动对比与 Swarm 成员并行停止 (#1202)

## v0.49.1 — 2026-12-29

### 更新内容

- **加强 Webhook 通知的防注入保护**：外部 issue 或 PR 标题里的特殊标签现在会被安全转义并中和 `<note>` 标签，避免在消息摘要里被伪装成系统提示。
- **修复访问密码可被绕过限流的问题**：带 `Authorization: Bearer` 的密码校验请求（包括受保护接口、登录状态、改密码和健康检查接口以及 WebSocket 握手）现在统一计入登录失败限流并记录告警日志，连续失败超限后不再执行密码哈希计算。正常浏览器的 Cookie 登录不受影响。
- **拒绝异常挂起的 WebSocket 连接**：未匹配到任何 WebSocket 服务路径的连接请求现在会立即关闭，不再无限期占用连接资源。
- **`/health` 健康检查公网信息脱敏**：未通过身份验证的外部访问只返回 `{ "status": "ok" }`，不再暴露版本号、内部任务与定时计划详情；本机访问保持完整信息。新增 `PI_BOT_HOST` 环境变量可指定监听地址，响应默认补充基础安全头。
- fix(security): 加固 Webhook 摘要防注入、Bearer 限流、WS 升级拒绝与健康检查脱敏 (#1196)

## v0.49.0 — 2026-12-29

### 更新内容

- **定时任务支持单独指定模型与思考等级**：新建或编辑定时任务时可以给它单独选模型和思考档位（不选则继续跟随 Bot 默认）；外部 ACP Bot 的定时任务同样支持指定模型与档位。指定的模型下线或凭据失效时，任务不会悄悄换回别的模型执行，而是明确提醒并跳过本次执行，方便你调整模型或恢复跟随默认。
- **命令行长输出自动保存完整内容并保留首尾**：命令输出超过长度上限时，不再只保留最后一段，而是同时保留开头与结尾，并把完整输出保存到系统临时目录供随时读取。
- **「Webhook 收件箱」改为内置插件（默认关闭）**：Webhook 收件箱从核心内置功能迁移为内置插件「Webhook 收件箱」，默认关闭。不用 Webhook 的 Bot 不再挂载相关接口和页面入口；开启后可在对应 Bot 的设置页里创建和管理接入地址、轮换密钥、查看最近事件。外部 ACP Bot 收到一批 Webhook 事件处理完后会自动接着处理下一批。
- **修复分身失败只显示「没有产出文本」**：子分身执行失败时，改为显示真实失败原因（如模型渠道鉴权失败、额度耗尽等），不再统一兜底为「没有产出文本」。
- **改进外部智能体（ACP）执行记录**：外部 ACP Bot 调用工具失败时会如实标记为失败并保留完整输出，不再把工具名或错误信息丢失、改写。
- **精简工具加载并避免误调必被拒的工具**：通过 `tool_search` 按精确名称查找工具时只加载匹配的那一个工具；定时任务、分身等会话会自动从可用工具表中移除在该场景下必定被拒绝的工具，减少无效调用。
- **修复路径含全角空格时文件工具读写错位**：修复工作目录或路径包含全角空格（或部分特殊空格）时，远端搜索、读取、写入、编辑指向不同目录、以及写入提示路径与实际落盘位置不一致的问题（关联 #1183）。
- feat(bash): save full output and keep both ends when truncated (#1188)
- feat(schedule): 支持定时任务独立配置模型与思考等级 (#1186)
- feat(webhooks): migrate webhook inbox into default-disabled built-in kernel plugin (#1191)
- fix(files): 修复路径含全角空格时远端搜索与读写错位 (#1183) (#1184)
- fix(work): show the real failure reason for failed subagents (#1185)
- fix(acp): record external tool failures, output and names accurately (#1187)
- fix(tools): load exact tool matches only and remove refused tools per session (#1189)

## v0.48.1 — 2026-12-28

### 更新内容

- **放宽远程机器文件工具（`remote_read` / `remote_grep` / `remote_glob` / `remote_edit` / `remote_write`）限制**：
  - 不再限制在默认目录内：工作目录（`cwd`）只是默认目录，相对路径仍从它开始解析；绝对路径、`..` 跳出目录、指向目录外的软链接现在都可以访问。
  - 移除了机器设置里的「允许远程文件写入」开关：添加机器后即可读写，**以前关闭过写入开关的机器升级后会变成可写**（在配置里写过的 `allowFileWrite: false` 会被静默忽略；标记为「只读」的机器仍然拒写）。
  - 敏感文件名单收窄：现在只拦截确定存密钥的文件（SSH 私钥、GPG 私钥、`.git-credentials`、`.netrc`、`.aws/credentials`、`/etc/shadow` 等）；`.env`、`.npmrc`、`*.pem`、`*.key` 等文件不再拦截。SSH 私钥在 `.ssh/` 目录内同时拦截常见后缀变体，其他目录只认四个标准私钥文件名。
  - 拒绝原因更明确：外部智能体（ACP）会话里，远程文件工具被拒绝时会显示真实的拒绝原因，不再统一提示「用户拒绝了权限」。
  - 安全提醒：远程文件工具属于防误操作保护，不是系统沙箱；敏感内容建议用机器上的文件权限控制。
- **修复全局插件覆盖安装未启用的问题**：覆盖安装「全局插件」（`platformWide`）时尊重显式传入的启用参数，不再被旧的「停用」范围覆盖导致插件安装后仍处于停用状态。
- fix(kernel): respect explicit enable when overwriting platformWide plugins (#1181)
- fix(remote-files): relax cwd boundary, remove allowFileWrite, narrow secret list (#1182)

## v0.48.0 — 2026-12-28

### 更新内容

- **新增 5 个远程机器文件工具**：`remote_read`（读文件）、`remote_grep`（搜内容）、`remote_glob`（找文件）、`remote_edit`（局部改）、`remote_write`（写文件），原生 Bot 和外部 ACP Bot 都能使用。工具默认收起，可通过 `tool_search` 找到。
  - 仅限访问该机器在设置里登记的工作目录（`cwd`）内的文件，`..` 越界、软链接跳出和敏感文件（私钥、`.env`、凭据目录等）都会被拒绝。
  - 机器设置新增「允许远程文件写入」开关（默认开启，只管 `remote_edit` / `remote_write`；标记为「只读」的机器始终拒写）。这是防误操作保护，不是沙箱，`remote_bash` 仍可修改对应账号有权限的任何文件。
  - 升级提醒：默认安全策略下，「工作区内读写」属于放行档，定时任务等后台会话与本地写文件一样可以直接调用这两个写工具；如需限制，可在机器上关闭「允许远程文件写入」或设为「只读」，或在 Bot 安全规则里把 `fs.write.inside` 改为需审批/拒绝。
- **修复任务卡状态显示**：聊天里的任务卡遇到缺失或不认识的状态时，不再误显示为「排队中」，而是不画状态徽标。
- feat(remote): add 5 remote file tools wrapping codingTools (#1180)
- fix(web): stop showing unknown task card statuses as queued (#1178)

## v0.47.1 — 2026-12-28

### 更新内容

- **凭据支持保存全空格的值**：聊天里的凭据卡和 Bot 凭据设置不再拦纯空格密码（空值和少于 4 个字符仍会拒绝）。全是空格的值在命令输出里不会打码，输入框下方会有提示。
- **记忆归属指引更清楚**：明确全局共享记忆只放与具体项目无关的用户偏好（如称呼、语言、汇报方式），项目相关的决定和习惯写进各 Bot 自己的记忆，减少跨项目串味。
- **状态徽标不再把未知状态当成「进行中」**：遇到不认识的状态时不渲染徽标，不再错误显示蓝色闪动的「进行中」。
- feat(memory): clarify when to write user vs bot memory (#1173)
- fix(web): do not show unknown work status as running (#1176)
- fix(secrets): allow whitespace-only credentials (#1177)

## v0.47.0 — 2026-12-28

### 更新内容

- **「主题与外观」「cc-remote 远端智能体」「外部 MCP 工具」「电脑桌面」改为全局插件**：卡片不再显示智能体范围，只保留启停开关；插件清单新增可选字段 `platformWide`。
- **插件范围与配置界面修复**：修复插件范围选「指定智能体」后设置里的插件页签消失的问题；统一插件配置的下拉框和输入框样式。
- **修复 Swarm 抽屉遮罩**：修复启用外观皮肤插件时，打开 Swarm 抽屉左侧整片实心灰、看不到聊天的问题。
- fix(kernel-plugins): add platformWide flag, fix settings tab scope, align config controls (#1170)
- fix(web): move SwarmDrawer dialog role to aside panel so backdrop stays translucent (#1171)

## v0.46.2 — 2026-12-28

### 更新内容

- 向正在运行的 ACP 外部智能体任务或分身插话后，会提示它「答完继续干」，减少刚回答完插话就被误标为完成的情况（平台完成判定本身未改动，尚未用真实 ACP 分身实测）
- 修复聊天中工具步骤的圆点位置，使其居中压在竖线上
- 设置页分组调整：「扩展管理」与各插件的设置页统一归入「功能扩展」组，原「能力与扩展」改名为「能力与接入」

- fix(work): tell ACP task/subagent sessions to keep working after an interjection (#1168)
- fix(ui): center step dots on the track line and group extension settings together (#1169)

## v0.46.1 — 2026-12-28

### 更新内容

- 修复 cc-remote 插件保存期间的新输入被清空、自检结果显示旧目标、冲突后手动刷新仍展示旧表单的问题；手动刷新现在同步未修改的字段、保留本地编辑并给出提示
- 修复 cc-remote 插件在安装轮询或切换语言时，手动刷新结果被并发请求顶掉、旧错误提示不消失、隐藏路径被误报未保存编辑的问题
- 修复外部 MCP 工具箱 memory_search 的 limit 说明与实际条数不一致：每类来源各自最多返回整数 1–30 条（scope 为 all 时最多 2 倍），小数或越界参数直接给出明确提示，不再报数据库错误
- 开发侧：CI 测试改为 6 个分片并新增汇总检查、缓存固定版本 ripgrep；放宽一处冷启动测试超时

- ci(test): 6 test shards, always() test-gate summary job, cached sha256-pinned ripgrep (#1162)
- test(cc-remote): widen preflight lock-release doctor timeout for cold start (#1163)
- fix(kernel-plugins): 修 #1164 cc-remote 草稿同步 + #1165 memory_search limit 契约 (#1166)
- fix(cc-remote): isolate draft sync seq, clear stale errors, ignore hidden customCommand (#1167)

## v0.46.0 — 2026-12-27

### 更新内容

- 新增内置插件「外部 MCP 工具」（默认停用）：启用后，已授权客户端默认可用 12 个读取类工具，可直接读取浏览器当前页面、技能、Bot 记忆和历史对话；7 个写入、执行类工具默认关闭、需逐个开启；已保存过的设置保持不变（本地文件工具在添加目录白名单前仍拒绝）。
- 新增内置插件「cc-remote 远端智能体」（默认停用）：一键安装、自动配置 ACP 并自检，同时显示远端 Claude 是否已登录；保存配置会关闭该引擎正在运行的会话（真实下载、SSH 自检与更换远端机器后的旧会话恢复尚未在真机验证）。
- 设置页调整：「外部接入」并入「外部 MCP 工具」；「主题与外观」移到「功能扩展」。
- 开发侧：发版准备复用 master CI 结果、加速并拆分飞书慢测试，修复两个不稳定测试。
- feat(mcp): 新增 ctx.externalMcp 原语与内置外部 MCP 工具箱插件（默认停用） (#1151)
- feat(cc-remote): 新增内核 ACP 智能体配置接口与内置 cc-remote 插件 (#1156)
- perf(test): 加速并拆分最慢的 7 个飞书 E2E 测试文件 (#1158)
- chore(ci): 测试改在空 HOME 下运行，发版准备复用 master CI 结果 (#1157)
- feat(cc-remote): 自检后显示远端 Claude 登录状态 (#1160)
- feat(external-mcp-tools): 合并外部接入卡片、默认开启只读工具并整理设置导航 (#1159)
- test(ci): 修复两个不稳定测试（发版准备超时断言与飞书 WS 连接竞态） (#1161)

## v0.45.5 — 2026-12-27

### 更新内容
- 修复 Swarm 详情面板打开时背景遮罩没有模糊、与其它弹窗不一致的问题；同时让全局轻量模糊遮罩档位真正生效
- 内核插件写门禁加固：写入操作按插件独立加锁并纳入路由校验，草稿应用与回滚更精确；启动阶段仅构建一次插件服务实例，内核与扩展共用同一份
- 修复内核插件备份满额时回滚到旧备份失败会丢失目标备份的问题；修复全量重载期间并发卸载另一插件后，已卸载插件又以报错记录出现在列表里的问题
- 修复客户端插件全部卸载后仍残留界面注册项、重载时样式丢失或混入的问题；修复分段样式首段加载后中断并立即同地址重载时只剩后半段样式的问题
- 修复浏览器禁止本地存储时启动页面停在 Loading 的问题；修复导出备份遇到 401 未跳转登录的问题
- 修复浏览器扩展悬停命令参数错误导致悬停失败的问题（浏览器扩展需更新至 0.3.3）
- 内部：pi-bot/client 契约导出收敛为单一常量、ACP 审批等待共享统一、/api/events 抽离路由、receipt-outbox 存储层迁回 src/db、work_items SQL 下沉与工具参数单源、7 个服务显式 state 拆解、kernel-plugins 开启 tsc 类型检查与 d.ts 守卫加固等
- fix(browser-ext): 修复 hover 命令传参错误导致悬停失败 (#1118)
- chore(scripts): 为 scripts 下 TypeScript 脚本接入类型检查 (#1119)
- chore(lint): 将 oxlint correctness 升级为 error 并清零存量告警 (#1120)
- fix(web): 补全共享契约导出并修复导出备份 401 未跳登录 (#1121)
- fix(scripts): 补齐本地选测对插件扩展与脚本的域映射 (#1122)
- chore(web): 开启 tsconfig noUnused 检查并清理无用声明 (#1123)
- chore(ci): check:static 纳入 docs-links 与测试分区，CI static-checks 统一跑 check:static (#1124)
- fix(runtime): 启动只构建一次 PluginServices，extensions 与内核共用同一实例 (#1125)
- chore(arch): 将 server.ts 纳入禁引 cli 守卫并收紧行数基线 (#1126)
- docs: 同步开发与插件文档口径并清理重复解析器自测 (#1127)
- fix(kernel): 加固内核插件写门禁（按插件锁/路由纳管）与 applyDraft/rollback 精确回滚 (#1128)
- refactor(contracts): 将 pi-bot/client 导出清单收敛为单一契约常量 (#1129)
- refactor(acp): 合并审批等待轮询为共享 awaitApprovalDecision (#1130)
- refactor(routes): 将 /api/events 从 server.ts 抽到 routes/events.ts (#1131)
- chore: 清理死代码与多余测试参数 (#1132)
- chore(types): 为 kernel-plugins 开启 tsc 类型检查（独立类型桥，覆盖全部 4 个内置插件） (#1133)
- refactor(db): 将 receipt-outbox 存储层迁回 src/db (#1134)
- fix(web): 本地存储被禁时启动不再卡在 Loading (#1114) (#1135)
- fix(web): 修复客户端插件卸载残留注册与重载 CSS 丢失/混入 (#1115, #1116) (#1136)
- refactor(thread-query): 用显式 state 拆解 ThreadQueryInternal，去掉 as unknown as 强转 (#1137)
- refactor(conversation-queue): 用显式 state 拆解 ConversationQueueInternal，去掉 as unknown as 强转 (#1138)
- refactor(work): 用显式 state 拆解 WorkServiceInternal，去掉 as unknown as 强转 (#1139)
- fix(test): 五方一致性测试改用 AST 解析并补齐 pi-bot/client 默认导出类型 (#1140)
- refactor(threads): 用显式 state 拆解 ThreadServiceInternal，去掉 as unknown as 强转 (#1141)
- refactor(acp-manager): 用显式 state 拆解 AcpClientManagerInternal，去掉 as unknown as 强转 (#1142)
- test(kernel-client): 加固 pi-bot/client d.ts 守卫（P2-1/2/3） (#1143)
- refactor(conversation-service): 用显式 state 拆解 ConversationServiceInternal，去掉 as unknown as 强转 (#1144)
- refactor(acp-direct-chat): 用显式 state 拆解 AcpDirectChatRunnerInternal，去掉 as unknown as 强转 (#1145)
- refactor: 波 2 收尾批（D2 work_items SQL 下沉 + G1 工具参数单源 + F ACP 投递窄口） (#1146)
- test(kernel-client): d.ts 守卫递归扫描 module 块并拒绝嵌套块逃逸 (#1147)
- test(kernel-client): d.ts 守卫拒绝块外顶层语句与三斜线引用（#1147 合后复审 P2 跟修） (#1152)
- fix(web): 统一弹窗遮罩模糊（SwarmDrawer 用 backdrop-blur-sm + 补 tailwind backdropBlur.xs） (#1153)
- fix: 修 #1148/#1149/#1150（内核回滚满额备份、全量重载并发卸载、客户端分段 CSS 立即重载） (#1154)
- fix/test: 跟修复审低成本的 3 条 P2（2-arg CSS、work-status 守卫、d.ts 守卫残余） (#1155)

## v0.45.4 — 2026-12-27

### 更新内容
- 根治用户短句气泡（如「继续」）在部分风格下被挤成多行的问题：短文本完整单行显示，长文本与链接正常换行
- 彻底解决刷新或重启服务后界面样式短暂闪烁、跳变的问题：首次进入与重连恢复期间展示与当前外观一致的加载页，外观样式就绪后再完整呈现聊天界面
- 修复首次使用未手动选过外观、以及加载异常回落到基础外观时的主题跳变与动效不一致问题；默认外观「气泡对话」未就绪前不会误用基础外观提前亮屏
- 修复重新登录与插件重载重叠时插件样式可能互相覆盖或丢失的隐患，保证界面样式干净稳定
- 修复检查新版本时同步执行网络拉取阻塞服务端的问题：更新检查改为异步执行，服务刚重启或网络较慢时不再卡住页面加载、聊天记录与实时消息
- fix(ui): 根治用户气泡短文本折行与主题首屏闪烁（统一皮肤 CSS + 启动 Loading）(#1111)
- fix(ui): 收口首装/异常场景主题启动闸门与压缩器边界（#1111 复审跟进）(#1112)
- fix(update): 检查更新改用异步 git 子进程，避免 git fetch 冻结服务端事件循环 (#1113)
- fix(ui): 收口插件跨代 CSS 归属隔离与异常回落动效一致性 (#1117)

## v0.45.3 — 2026-12-27

### 更新内容
- 修复短句用户消息气泡末尾字符被挤到下一行的问题，短文本完整单行显示，长文本与链接正常换行
- 修复单行且未标语言的代码块显示成「黑底框里套浅灰小标签」的问题，统一为带复制按钮的完整代码块，句中行内代码样式保持不变
- 手机窄屏下排队消息正文独占首行完整展示，状态与「编辑 / 干预 / 打断 / 取消」按钮移到下方一行右对齐，不再把正文挤成只剩两三个字
- 聊天模型选择器与「聊天菜单显示模型」列表对同名模型补充渠道或完整 ID 区分信息，覆盖同组内带前缀与裸 ID 同名的情况
- 插件草稿预览测试校验草稿版本指纹并全程串行锁定草稿，避免误测其他窗口刚上传的新草稿或出现测试结果与代码不对应
- 插件回滚忽略迟到的旧请求响应；安装后列表刷新或备份拉取失败时禁用旧回滚目标并提供重试入口，避免误回滚到过期版本
- 修复桌面设置跨分组切换后缩窄窗口时，手机标题与分段标签不同步的问题
- 修复多标签页之间外观偏好互相覆盖的问题；原生风格启动后保留头像形状偏好，默认悬浮开关配置读取恢复正常

## v0.45.2 — 2026-12-27

### 更新内容
- 聊天选择卡去掉选项之间多余的灰底与叠层，选中项直接高亮显示，不再出现大卡片套小卡片的双层边框
- 设置-安全页收紧「安全级别预设」标题下方的大片留白，保存状态移至标题右侧显示；「后台会话审批策略」选中项改为浅主题色底、描边与对勾标识
- 设置-模型厂商的「聊天菜单显示模型」列表右侧补充渠道前缀徽标，同一厂商下不同渠道的同名模型可直接区分
- 跟进提醒工具参数补充 500 字符上限说明，超长报错时返回实际字符数

## v0.45.1 — 2026-12-26

### 更新内容
- 跟进提醒触发时改为轻量提醒卡片，默认展示摘要并支持展开与收起，历史提醒同步适配
- 模型选择器不再重复拼接渠道括号后缀，模型名称更简洁，同名模型在右侧以徽标区分渠道
- 统一工具调用详情放大窗口的底色层级，多步骤汇总行改为轻量展示（工具输出与参数保持原样显示）
- 主题面板中「跟随」按钮文案调整为「默认」
- 插件卸载的回收目录独立存放，自动迁移旧目录并定期清理满 7 天的残留，卸载确认文案同步修正

## v0.45.0 — 2026-12-26

### 更新内容

- **界面与主题体系全面升级（App 化）**：
  - 新增内置「主题与外观中心」插件：提供气泡对话（iMessage）、极速工作台（Linear）、原生桌面（macOS）与暖调纸墨、极简纯白、深海蔚蓝、暮光紫韵、轻盈叙事共 8 套界面风格，统一支持浅色 / 深色 / 自动明暗切换，并可在设置内微调头像风格、移动端全宽排版与动画效果（灵动 / 轻柔 / 关闭）。
  - 废弃原通用设置与命令面板中的旧内置主题预设切换入口，外观统一只保留浅色 / 深色 / 自动，具体风格在「外观与通用 → 主题与外观」中选择。
  - 主题加载改为首屏快照预置与插件注册中心接管，刷新或冷启动时不再出现先白后换肤的闪烁；支持主题包自定义 Bot 头像图标风格。
- **移动端与设置中心体验重构**：
  - 设置页归为外观与通用、模型与运行、能力与扩展、环境与安全、数据与用量 5 个分组，原有各设置页链接保持不变；手机端改为「分组列表 → 组内详情」的两级页面导航。
  - 各设置页的插件、技能、模板、厂商、MCP 等列表统一为一致的浮起卡片样式。
  - 手机端聊天默认采用更宽敞的排版（助手回复全宽展示、收紧工具缩进），长模型名单独设置的清除按钮在窄屏也能完整显示。
- **非内置插件支持快捷卸载**：设置「功能扩展」中，非内置插件卡片上直接提供删除按钮，确认后卸载并移入回收目录（内置插件仍受保护仅支持启停）。
- **插件 ZIP 安装与依赖引导完善**：支持插件 ZIP 上传安装与导出备份（#1074）；覆盖安装前校验草稿版本避免误装旧预览，修复回滚目标不刷新、`package-lock.json` 计入文件配额、缺依赖误报等问题（#1075、#1082、#1083）。
- 补充 v0.44.0 飞书管理接口路径迁移对照文档（#1082）。

## v0.44.0 — 2026-12-26

### 更新内容

- 新增：飞书群接入搬出核心，成为内置插件「飞书」；原有群绑定、消息记录与凭据在升级后首次启动时自动迁移，功能与接口保持不变（#1066）。
- 新增：内核插件通用能力补强——生命周期与维护钩子、安全附件与出站文件、双向可靠渠道原语、ACP 提示词与工具元数据声明、前端插件 SDK 补充（二维码组件、工具标签注册、设置页图标等）（#1066）。
- 改进：修正 Swarm 若干问题——重连后迷你卡状态、退回重交后的交接计数、协调者心跳、看板预算、依赖重载提示（#1065）。
- 修复：Swarm 重连时已待命成员未同步到迷你卡（#1068）；退回→重交→通过后再派活时，旧审核结论被显示成成员新消息（#1069）。
- 修复：内核插件经草稿升级同路径 ESM 依赖后首次安装漏报需重启（#1067）；「功能扩展」页顶部多出一条分隔线和空白（#1070）。
- 注意（升级自动迁移）：机器人数据库结构升级到 v25（飞书迁出核心），旧飞书数据与凭据在升级后首次启动时幂等迁移；自动完成，无需手动处理。

- fix(swarm,kernel): resolve issues #1059-#1064 (#1065)
- feat(kernel): add generic plugin primitives and migrate Feishu to a built-in plugin (#1066)
- fix(swarm): avoid backfilling stale reject verdict onto latestSeq (#1069) (#1071)
- fix(web): drop stray top border and margin on kernel plugins section (#1070)
- fix(kernel): report restartRequired after draft dependency swap drops node_modules (#1067) (#1072)
- fix(swarm): sync closed mini-cards when member state changes (#1068) (#1073)

## v0.43.0 — 2026-12-26

### 更新内容

- 新增：Swarm 总览改为协作流程图，能看到成员交接关系和实时动态（#1048）。
- 新增：Swarm 成员可以给出评审结论（通过 / 不通过），板面和卡片会显示评审状态，成员卡住时自动提醒，活跃的 Swarm 卡片带精简流程图（#1056）。
- 新增：Swarm 主对话会收到进度快照，支持成员直接交接和并行复用规则，并显示协调者、成员的模型、思考等级与任务摘要（#1043、#1046）。
- 新增：远程桌面改成内置插件「电脑桌面」，默认启用，原有桌面密码与环境变量设置继续有效（#1047）。
- 改进：Swarm 的消息投递改为两层送达（发给自己的全文、其余一行摘要），并去掉过期唤醒，减少重复和空转（#1057）。
- 改进：修正 Swarm 若干显示问题——决定卡计入进度快照、实时列表不再丢失任务摘要、流程图里跨角色父子成员不再被误标为父级丢失、首次历史未加载完成时不再显示为确定进度、进度快照提示指向可用的查询方式（#1050–#1054）。
- 新增：插件系统支持通用 WebSocket、媒体编码、为插件单独安装 npm 依赖，以及工作台面板和命令入口（#1047）。
- 修复：中文标点后的加粗、斜体等 Markdown 强调能正常渲染（#1044）；触屏设备不再显示无效的键盘快捷键提示（#1045）。
- 修复：插件发布和回滚更稳（备份保留最旧一份可回滚、配置校验通过才切换、写入失败自动恢复旧代码），插件频道消息能送到 ACP Bot 且失败有回执，设置草稿切换分页不丢失（#1049）。
- 修复：远程桌面相关的未认证请求可导致平台进程退出的问题（#1047）。
- 注意（升级自动迁移）：机器人数据库结构升级到 v24（Swarm 消息增加评审结论字段与索引），启动时自动完成且可重复执行，无需手动处理。
- 注意（不兼容变更）：`pi-bot desktop` 命令和 doctor 里的桌面检查已移除，桌面相关设置改在插件里；旧的桌面密码文件会自动迁移（#1047）。
- 注意：Swarm 提示词和技能说明有改动，需新会话或重置后生效。

- feat(swarm): DM progress snapshot, direct member handoff, and parallel reuse rules (#1043)
- fix(web): support CJK-friendly emphasis in markdown rendering (#1044)
- fix(web): hide invalid keyboard hints on touch devices (#1045)
- feat(swarm): show coordinator model/thinking and member task summaries (#1046)
- feat(kernel): strengthen plugin primitives and migrate remote desktop to a built-in plugin (#1047)
- feat(swarm): collaboration flowchart overview and live member activity (#1048)
- fix(kernel): harden plugin publish, rollback, channel delivery and settings drafts (#1049)
- ci(test): split fast/slow tiers, weight shards by CI timings, and bound test timeouts (#1055)
- feat(swarm): structured verdicts, idle alerts, mini-flow cards, and bypass arc fix (#1056)
- fix(swarm): eliminate stale wakes, add two-tier delivery, and align review state/UI (#1057)
- fix(swarm): fix decision count, live summary, cross-role tree, unknown history, and snapshot hint (#1058)

## v0.42.0 — 2026-12-25

### 更新内容

- 新增：内核插件系统（#1025、#1029）。插件可以增加工具、接口、定时任务和界面，Bot 也能自己写插件；标准安全档下发布需要批准，开放档直接放行。
- 新增：插件加载或卸载超时会跳过，不再拖住平台启动；手动放进目录的新插件默认停用（#1034）。
- 注意（不兼容变更）：旧的 v1 功能扩展体系已移除（#1036）。`~/.pi-bot/extensions/` 下的旧扩展不再加载，扩展文件和 `extensions.db` 原样保留；Git 导入、zip 导入导出和聊天交互卡片随之移除。
- 注意（不兼容变更）：性能指标的设置会自动迁移；旧的逐条消息性能记录不迁移，新消息照常记录。
- 注意（不兼容变更）：插件与平台在同一进程里运行，拥有平台的全部权限，请只安装信任的插件；平台因插件起不来时，用 `PI_BOT_SAFE_MODE=1` 启动。
- 修复：ACP 恢复会话超时放宽到 180 秒，空闲 60 分钟才关闭，最多保留 12 个热会话，恢复慢时有提示（#1033）。
- 修复：Bot 详情加载失败时保存不再清空人设（#1023 / #1028）。
- 修复：外部 MCP 恢复提示正确保存和匹配（#1022 / #1027）。
- 修复：飞书绑定时并发 @ 不丢消息，主动发送超长内容会明确报错（#1020、#1021 / #1031）。
- 修复：浏览器扩展上传文件相关修复，扩展版本 0.3.2，需要另行更新扩展（#1024、#1026、#1030）。
- 修复：升级前备份和每日备份纳入插件设置库与消息性能库（#1036）。
- 文档：补充后台审批建议说明（#1035）。

- fix(browser-ext): hint when failing extension call is outdated (#1024)
- fix(browser-ext): cleared upload inputs, captured transient file pickers, honest drop results (ext 0.3.1) (#1026)
- feat(kernel): Cordis-powered composable plugin microkernel (#1025)
- fix(web): avoid wiping soul when bot detail load fails (#1023) (#1028)
- fix(acp): persist external MCP recovery note and match latest notice across kinds (#1027)
- fix(feishu): recover concurrent owner @ on bind and reject overlong proactive sends (#1020, #1021) (#1031)
- feat(kernel): migrate perf-metrics to built-in kernel plugin and rewrite plugin-author skill (#1029)
- fix(browser-ext): address PR #1026 upload review findings (ext 0.3.2) (#1030)
- fix(acp): separate 180s session/load timeout, enlarge warm pool, and add slow-load hint (#1033)
- fix(kernel): bound plugin lifecycle timeouts, fence late effects, and default new plugins disabled (#1034)
- docs: clarify background approval advice, link READMEs to trust model (#1032) (#1035)
- refactor: remove legacy v1 extensions and isolate entry telemetry DB (#1036)

## v0.41.0 — 2026-12-25

### 更新内容

- 新增：飞书群接入。在 Bot 编辑窗口的「飞书」分区扫码即可接入，可以新建飞书应用，也可以选择已有的应用；一个应用接一个 Bot，绑定一个内部群。
- 新增：在群里 @ 机器人即可对话，与网页主对话共用上下文；原生 Bot 与 ACP Bot 都支持。
- 新增：支持群消息里的图片，也可以引用机器人的回复继续追问；机器人还能主动往绑定的群发文字和图片。
- 新增：默认只有主人能 @ 机器人；可以打开「群成员都能 @ 机器人」，打开前会给出风险提示。审批卡会显示是谁在飞书里发起的。
- 飞书消息在网页上以正常消息气泡显示，长文自动折叠。
- 改进：安全检查改为只拦明确写出平台密钥路径的命令，不再因通配符等误拦；被平台规则拦截时会在对话里说明。
- 注意：数据库结构从 21 升到 22，只新增表和字段，升级前自动备份；界面不支持降级。暂不支持外部群、文件和音视频。

- feat(feishu): connect a bot to a Feishu group (#998)
- fix(secrets): 凭据路径硬规则改为「确定命中才拦，拿不准放行」 (#1015)
- fix(feishu): keep member messages on flaky group checks; key feishu_send dedup by call (#1016)
- feat(feishu): 扫码可选已有应用；应用已被其他 Bot 绑定时给出明确提示 (#1018)
- feat(feishu): render group messages as right-aligned collapsible bubbles (#1019)

## v0.40.82 — 2026-12-25

### 更新内容

- 修复：ACP Bot 通过平台 `remote_bash` 远程执行的命令不再被本机凭据目录检查误拦（只对已配置启用的机器生效）。这条修复只覆盖平台的 `remote_bash`；智能体用自己本机 shell 跑的命令（如自己 `ssh` 到别的机器）照旧按本机命令检查，仍可能被拦。
- 修复：ACP 智能体最后一个工具调用失败后直接结束，不再显示「已完成」，改为标失败并说明原因。
- 修复：浅克隆的部署更新时先自动补全 Git 历史再判断快进，不再误报「无法安全快进」。
- 修复：ACP 旧格式模型 id 的显示名按名称推断并匹配唯一同名条目，不再误报「当前不可用」。
- 修复：重启后相同的 MCP 挂载提示不再重复弹出。

- fix: 修复 5 处误报（remote_bash 误拦 / 假完成 / 浅克隆更新 / 模型名推断 / MCP 提示去重） (#1011)

## v0.40.81 — 2026-12-25

### 更新内容

- 修复：Bot 编辑器首次读设置失败后只改名字保存，不会再清空已有的并发 / 思考 / 工具显示覆盖；读取失败时设置区有提示。
- 修复：ACP 模型菜单「账号默认模型」行的思考档位按默认模型给，不再沿用当前显式模型的档位。
- 修复：记忆撤销覆盖已有的空主题时，不再把主题文件和索引一起删掉。
- 修复：ACP 用量上报蛇形 `input_tokens` / `output_tokens` 时正确入账（带缓存字段时不再只剩缓存数）。
- 修复：模型偶发「空收尾」（只有思考、没有正文也没有工具调用）时，回执不再回翻旧进度文本当结果；分身 / 任务会先自动续一次（只续一次），仍空则标失败并另附过程进度；ACP 被取消记为已取消。

- fix(web): Bot 编辑器设置读取失败后保存不再清空已有覆盖 (#1002) (#1006)
- fix(web): ACP 账号默认模型行按默认模型展示思考档位 (#1005) (#1008)
- fix(memory): keep an empty topic file when undoing an overwrite (#1003) (#1007)
- fix(acp): count snake-case input_tokens/output_tokens in usage normalization (#1004) (#1009)
- fix(work,session): handle empty final turns, round bounds, and auto-continue once (#1010)

## v0.40.80 — 2026-12-25

### 更新内容

- 新增：ACP Bot 可以用平台管理工具管理 Bot 和群组（新建、改配置、分组等，照平台权限策略走）。
- 新增：Swarm 的 ACP 成员默认继承主 Bot 的 ACP 引擎，并支持按成员指定/切换模型与思考等级。
- 新增：外部 MCP 服务器经 ACP 原生下发给外部智能体（HTTP 优先、失败降级）；外部智能体发起的 elicitation 提问接入平台提问通道。
- 新增：记忆工具 `memory` 增加 history / undo 两个动作，可以查看修改历史并撤销。
- 改进：历史会话检索不再只留每个会话最近 2000 段——取消裁剪并一次性补回此前被裁掉的历史（首次启动时后台回填，不挡启动）。
- 改进：ACP 权限判定统一按真实路径规范化、算不清即拒绝，并新增 workspace_edits 权限档；shell 命令里的凭据目录路径同样硬拒。
- 改进：ACP 用量统一成 complete / partial / unavailable 三态；协议帧日志分级、stderr 脱敏；未消费的 session/update 变体留痕。
- 改进：浏览器扩展的点击定位（无标记可点元素的文本兜底、坐标点击、分组失败降级、number 填值替换）。
- 修复：ACP Bot 选好的模型会自己变（含续用分身与 Swarm 成员）；ACP Bot 派任务后多出一个空的协作任务按钮（每个派活只出一张卡）。
- 修复：ACP Bot 发送文件的单轮次数限制按轮正确计算（轮内展示类条目不再误重置配额）。
- 修复：回收站里的 Bot id 视为仍被占用（同 id 新建会被拒、自动生成会避开）；到期清理与恢复互斥；旧版本遗留的同 id 状态不再误删较新 Bot 的数据。
- 修复：读不到附件时给出提示不再静默；Bot 编辑器设置读取失败时并发默认值兜底；切 Bot 时附件菜单不再留着旧草稿。

- fix(web): getFile 读取失败给出提示 + Bot 编辑器并发默认兜底（#988 #989） (#990)
- feat(acp): 协议帧日志分级 + stderr 脱敏
- feat(acp): 用量归一化统一入口 + complete/partial/unavailable 三态（A7）
- feat(acp): 权限判定统一 realpath 规范化、算不清即拒绝，并新增 workspace_edits 档
- feat(acp): 轮次结果带出用量三态，落账口与告警共用同一次判定（A7）
- feat(acp): 未消费 session/update 变体留痕 + cancel 等 prompt 入队（A3+A14）
- feat(acp): 接住外部 agent 的 elicitation/create 并复用 MCP 提问通道
- docs: 新增 primitives.md（新功能先归到已有原语，附 AGENTS.md 指针）
- refactor(acp): 拆分 prompt.ts 满足 800 行棘轮（无行为变更）
- docs: 新增 trust-model.md（不是沙箱：防什么、不防什么，附 AGENTS.md 指针）
- refactor(acp): unconsumed-update 直接取 logger，避免 acp/ 反向依赖 acp/manager/
- test(acp): acp-elicitation 的测试登记进空 HOME 清单
- fix(security): shell 命令里的凭据目录路径同样硬拒（ACP 第二批 3a）
- feat(memory): memory 工具补 history / undo 两个动作（ACP 第二批 3b）
- fix(browser-ext): 文本兜底定位无标记可点元素 + 坐标点击 + 分组失败降级 + number 填值替换
- feat(acp): 外部 MCP 服务器经 session/new 原生下发（http 优先，失败降级）
- fix(acp): 独立 review 第一批改造并就地修复
- feat(swarm,acp): default ACP bots to inherit engine and allow per-member model/thinking overrides
- fix: resolve 7 P1 and P2 findings from v0.40.79..bc7bbe14 review
- fix(acp): harden external MCP dispatch policy and elicitation guards
- fix(ext,web): resolve Slice C2 review findings (v0.3.0)
- fix(acp): resolve wave 1 runtime review findings (Slice B1)
- fix(memory,swarm,acp): address Slice C1 review findings
- fix(security): harden path normalization, shell secrets scan, and permission gates
- fix(web): forward draftKey to ComposerAttachMenu to drop stale picks on bot switch
- fix(prompts): restore 'Bot ' in memory tool description for acp-first-class contract
- fix(web): 检查器统一叫「分身」，归档卡片不再重复显示同一个状态
- fix(acp): delete/move 的散文字段不再当路径；子模块 .git/modules hooks 也拦住
- fix(acp): elicitation 正文里的普通英文不再被误判成凭据索取
- docs(trust-model): 去掉 workspace_edits 那一格重复的「策略 deny 仍优先」
- feat(acp): bridge the platform tool for bot and group management
- test: register acp-platform-admin in the empty-HOME manifest
- fix(acp): keep the selected model when the agent model list shifts (#993)
- fix(acp): keep subagent and swarm models when the agent model list shifts (#994)
- feat(memory): remove the 2000-chunk recall cap and backfill pruned history (#995)
- fix(acp): show one card per dispatched task (#996)
- fix(acp): reset the send_file round quota at ACP input entries (#997)
- fix(send_file): stop display-only entries from resetting the round quota (#999)
- fix(trash): keep trashed bot ids reserved and never purge a newer bot's data (#1000)
- fix(acp): canonicalise HOME before comparing in isBroadWorkspaceRoot (#1001)

## v0.40.79 — 2026-12-24

### 更新内容

- 手机/平板的聊天输入区：点 `+` 改为弹出来源菜单——**选择文件 / 选择图片 / 拍照**，桌面端仍是单击直开。选择文件在 HTTPS 或 PWA 下直接拉起系统文件管理器，避开安卓 Chrome 把通用文件选择器误映射成「拍照/录像」的问题；通过局域网 HTTP 访问时回退到普通选择器，并放行无扩展名、代码等非媒体文件。
- 单个 Bot 同时执行任务数（`runtime.concurrency`）默认值由 2 上调到 6，仍可在全局设置或单个 Bot 上调整。
- 内置编码技能重写：`fast-coding` 补齐先证后改、两轮失败熔断、长命令后台托管与安全审批边界；`subagent-coding` 改为「直做 / 分身 / 跨 Bot / Swarm」四档路由，补并发波次、异步收尾禁轮询、原生与外部智能体查模型的区别、`spec` 要素模板。技能索引新增「匹配到技能先读全文再按步骤做」的引导。

- fix(web): add mobile attachment picker menu with system file chooser (#985)
- fix(web): 附件菜单异步回退保手势 + 清空 input value + 隐藏 input 无障碍（#985 复审） (#986)
- feat(runtime,skills): 将单 Bot 默认并发上限调至 6 并优化内置编码技能 (#987)

## v0.40.78 — 2026-12-23

### 更新内容

- 修复切换 Bot 时聊天窗口滚动位置漂移、贴底位置跳偏或误脱离跟随的问题；切换加载期间不再误触发自动加载更早消息。
- 外部 ACP 智能体的分身现在可以在调用 `spawn_subagent` 时按次指定模型和思考等级（按目标模型支持的档位自动对齐；续用分身不传则继承上一轮），切到不支持思考等级的模型会自动清掉旧档，跨智能体指定会被拒绝。

- fix(web): fix chat scroll position drift when switching bots (#983)
- feat(acp,subagent): 支持 ACP 分身按次指定模型与思考等级 (#984)

## v0.40.77 — 2026-12-23

### 更新内容

- 修复 ACP 排队消息在重启后丢失：Webhook 事件、跟进提醒、凭据卡回答在 Bot 忙时先落盘待执行记录，升级或重启后按顺序恢复执行一次，状态不再显示「已处理」却没有内容。
- 修复直接发送的插话在等待期间点「新话题」后，被补发到新话题开启新一轮（现在按取消收尾，不再落进新会话）。
- 队列里平台生成的消息（决定卡回答、Webhook、提醒等）现在可以撤回了：文字保持只读，但多了撤回按钮，开跑前可以清掉过时的排队项。

- fix(acp): 排队唤醒持久化重启恢复 + 直接 steer 重置后不落新话题（#979 #980） (#981)
- fix(web): allow cancelling system-origin queued messages (#982)

## v0.40.76 — 2026-12-22

### 更新内容

- ACP 直连对话：文字和工具调用按发生顺序交错显示（不再把工具全堆在一起）；工具卡能正确显示失败状态和耗时（之前永远显示成功、耗时 0）。
- 修复取消/中断：被取消的回合不再显示成「已完成」；任务、分身和定时任务取消后正确收尾、不再卡「运行中」，也不会把上一轮的文本当成本轮结果。
- 修复 cc-remote 的多段工具调用、遥测与权限判定、steering 竞态和会话持久化；连续发消息打断/排队更稳，清空队列后 steer 不再失效，编辑重放 `/skill:` 会重新展开。
- ACP Bot 新增平台能力：浏览器扩展工具（截图、点击、填表、上传等，写操作走审批）、凭据卡与 `secret_bash`、Skills 调用、Webhook/FollowUp 唤醒、外部 MCP 透传；`secret_bash` 不再把平台私有环境变量漏给外部智能体。
- ACP Bot 接入记忆：提示词注入 `<memory-guide>`，会话重置/压缩时自动蒸馏记忆。
- 聊天输入：@ 提及只认带 `@` 的 Bot 名；粘贴和拖拽多张图片不再丢图或重复上传。

- feat(acp): interleave direct-chat text and tool entries in order (#966)
- fix(acp): address #966 interleave review findings (#967)
- fix(web): require leading @ for bot mentions (#968)
- fix(acp,web): 修复 cc-remote 遥测/权限/steering/会话持久化与多图拖拽丢图 (#969)
- fix(acp): guard in-flight steering against clearQueue and resetSession (#970)
- fix(web): deduplicate pasted clipboard images across items and files (#971)
- fix(web): reuse attachmentFileKey in extractDroppedFiles (#972)
- fix(acp,work): treat resolved cancelled turns as cancelled for subagents (#973)
- fix(work,session): 取消/中断不再卡 running 或被当成完成（#973 跟修） (#975)
- feat(acp): 通过平台 MCP 桥开放浏览器扩展工具与审批门禁 (#974)
- feat(acp): 补齐凭据卡/secret_bash、Skills、Webhook、FollowUp 与外部 MCP 透传 (#977)
- feat(acp,memory): inject memory-guide and enable distillation for ACP bots (#976)
- fix(acp): 修未发版批次复审 6 项（工具卡 failed/耗时、取消工具误记成功、secret_bash env、steer 守卫、clearQueue 清零、编辑重放展开） (#978)

## v0.40.75 — 2026-12-22

### 更新内容

- 聊天正文里的 `@Bot` 现在会显示为可点击的 Bot 标签，点一下切到对应 Bot（之前只是普通文字）；代码块、链接和图片里的 `@` 不会被误转。
- Swarm 历史修复：首次加载首页时打开旧聊天卡片会让归档总数多算 1；首页范围外的旧「运行中」Swarm 完成后计数会漂移或被重复计入，重置确认和 Swarm 区块也可能看不到它。

- fix(web): swarm archive count on early detail load + render @bot mentions (#961, #962) (#963)
- fix(web): drop old active swarms on page-1 refresh and precompile bot mention matcher (#963) (#964)
- fix(web): keep old active swarms without double counting (#964 review) (#965)

## v0.40.74 — 2026-12-21

### 更新内容

- 系统提示词与开发者视图：提示词分段字符占比各项加总严格等于总字符、占比合计 100%；超过 6 项固定折叠为「其他」并可点开查看明细；`acp_run` 与浏览器抓包工具描述补回安全口径（前台审批可能被自动放行、敏感头默认隐藏但请求内容仍为明文）；远程机器描述按字符边界截断不再切坏 emoji；补边界测试与 ACP 提示词标签中文名。
- Swarm：明确 Swarm 创建后由主对话立刻添加首批成员，协调者工作会话在首次被唤起时才创建，不再空等。

- fix(prompt): address #958 review follow-ups (P2 batch) (#959)
- fix(swarm): clarify post-create main-chat add handoff and lazy swc session (#960)

## v0.40.73 — 2026-12-21

### 更新内容

- 系统提示词瘦身：精简延迟加载的浏览器工具摘要；ACP 智能体清单改为单行、只列 ID（有显示名时附在括号内）；任务会话等非协作会话不再注入同伴 Bot 列表；远程机器列表去掉重复名称与默认工作目录，描述过长自动截断，启用机器超过 12 台时降级为仅列 ID。
- 开发者视图：系统提示词预览新增分段字符占比，按顶层分段与 instructions 子段统计字符数并降序展示，超过 6 项折叠为「其他」，悬停可看明细。

- fix(web): align process summary duration vertically (#957)
- feat(prompt): P0 system prompt slimming and P2 breakdown observability (#958)

## v0.40.72 — 2026-12-21

### 更新内容

- 安全与稳定性加固：服务端未预期异常统一返回通用提示（详细错误只写服务端日志）；上传、表单与 JSON 请求体改为边读边限流（chunked 传输同样受限）；网络抓取解压后超过上限直接中断报错；远程 SSH 文件工具的路径校验改用目标系统 POSIX 规则（`~` 或非绝对根目录一律判为工作区外）；zip 导入拒绝符号链接条目（含 macOS 归档与伪造属性）；记忆与历史检索中的 `%`、`_` 不再当通配符；`X-Forwarded-Proto` / `X-Forwarded-Host` 仅在同机回环反向代理时采信；优雅退出忽略重复信号并带超时强制退出兜底；扩展表达式对非有限数值做保护。
- HTML 附件预览：预览 iframe 注入沙箱 CSP 并剔除页面里的 meta refresh 跳转；允许外链图片、样式与字体，禁止外链脚本、网络请求、表单提交与嵌套 iframe。
- 前端稳定性：接口返回 401 时统一回到登录态（覆盖决定卡、凭据卡、扩展卡片与 SSE 断线探测）；聊天消息列表加错误边界，单条消息渲染异常不再拖垮整页，且切换会话自动重置；修复 @ Bot 提及匹配（支持名字含特殊字符、不再误伤单词内部）、头像变化不刷新、切换会话时转录回写的竞态，以及若干无障碍与依赖项细节。

- fix: security and stability hardening from full-repo audit (#955)
- fix(web): relax HTML attachment preview CSP for external assets (#956)

## v0.40.71 — 2026-12-21

### 更新内容

- Swarm 历史与卡片：工作台的 Swarm 历史区改用与其他分区一致的历史归档样式（「查看历史 Swarm（N 条）」），并支持真分页——首屏 50 条，底部「加载更多」继续取下一页；工作台的 Swarm 卡片（进行中主卡与历史卡）补齐信息：绝对时间（进行中显示开始时间、已结束显示结束时间）、目标或收口摘要、成员与自动唤醒预算、截止时间与「查看详情」入口；主对话里的 Swarm 卡片也补上时间。
- 修复：Swarm 历史在后台刷新首页与「加载更多」重叠时归档计数重复；斜杠菜单选 `/new`、`/stop` 后取消确认不再清空已有正文，确认后只移除开头的斜杠命令词、保留后面的正文（`/schedule`、`/settings` 同样保留光标后的内容）。

- feat(swarm): unify history archive UI and add cursor pagination (#950)
- feat(swarm): enrich workbench and chat card details with timestamps (#951)
- fix(web): prevent swarm pagination double-counting and preserve draft on slash cancel (#954)

## v0.40.70 — 2026-12-20

### 更新内容

- Swarm 协调者改用独立工作会话（原生与 ACP 直连 Bot）：协调者在隐藏工作会话里跑板面循环，主对话只留 Swarm 卡片、决定卡与结构化通知条；默认由协调者自主决策；暂停/收口会中止协调者回合并停掉成员后台作业；新增协调者记录入口、失败提示与「重试唤醒」接口和按钮。
- Swarm 收口与停滞提醒：协调者收口后自动向主对话投递通知并唤醒主 Bot 总结（手动关闭或主对话直接关闭不重复唤醒）；停滞巡检分两级——先只在板面提醒协调者，持续无实质进展或协调者连续失败才升级通知主对话并唤醒主 Bot。
- Swarm 协作与界面：支持可配置的层级分裂（新增深度与每成员下级上限设置，默认预算上调为 48 成员 / 8 并发 / 160 自动唤醒 / 400 条板面消息）；成员树状视图、总览/对话/轨迹消息页、成员分组状态、暂停原因、截止时间、预算、收口结论、成员切模型、urgent 开关与三语 i18n；成员工具权限进一步收紧，修复消息板增量游标与并发收口竞态。
- 其他：MCP 确认过期改为按服务端时间判断；`/skill:swarm` 说明与系统提示词更新需新会话或重置后生效。
- 界面体验：斜杠/技能徽章内联进用户气泡；已有正文时把光标移到开头补输 `/` 也能弹出斜杠命令菜单并保留后面的正文；分身/任务控制台与排队消息编辑的 Enter 行为与主对话统一（移动端 Enter 换行，桌面端 Enter 发送 / Shift+Enter 换行）；工作台的 Swarm 分区现在和其他分区一样可以折叠（记住折叠状态），已结束的 Swarm 不再占主卡片，全部归入「历史 Swarm」。

- fix: Swarm 消息板补洞、并发收口原子化与 MCP 确认时钟偏差 (#929 #930 #931) (#932)
- feat(swarm): 重做 Swarm 抽屉总览、对话/轨迹消息页与成员分组状态 (#933)
- feat(swarm): 可配置层级分裂、默认预算上调与成员树状视图 (#934)
- fix(swarm): 成员终止按钮图标从骷髅换为用户叉（UserX） (#935)
- fix(swarm): review 高价值低成本修复批次（A–I） (#936)
- feat(swarm): 前端体验补齐批次（暂停原因/截止/预算/收口结论/切模型/urgent/记录刷新等） (#937)
- feat(swarm): 协调者独立工作会话 Phase 1（原生后端核心） (#938)
- feat(swarm): 协调者独立工作会话 Phase 2（ACP 直连 Bot 协调者兼容） (#939)
- feat(swarm): 协调者独立工作会话 Phase 3（UI：协调者记录入口 + 结构化通知条 + 失败防盲区） (#940)
- docs(swarm): 同步 SKILL.md 到协调者独立工作会话行为 (#941)
- fix(swarm): 协调者工作会话 P2 清理（通知口径/UI 防呆/i18n/pause 停后台作业/工具描述） (#942)
- fix(swarm): 收窄协调者工具描述真正生效 + 暂停停整窝后台作业（PR #942 评审收尾） (#943)
- feat(swarm): 止血修复、能力护栏收紧、去遗留契约与协作体验闭环 (#944)
- fix(test): 为 runtime-lock 注入时钟与 sleep 修复 CI 抖动 (#945)
- fix(swarm): 收敛审查 P1/P2 问题并补齐收口回执唤醒、两级停滞升级与重试唤醒 (#946)
- fix(swarm): address PR #946 independent review findings (#947)
- fix(web): 斜杠徽章内联进气泡、光标处斜杠菜单、移动端 Enter 策略统一 (#948)
- fix(swarm): make SwarmSection collapsible and keep terminal swarms in history (#949)

## v0.40.69 — 2026-12-19

### 更新内容

- 简化 Swarm 协作：去掉创建时的环境选择与受管 worktree / 仓库绑定参数，所有成员统一继承协调者的工作目录；需要并行的文件隔离改由协调者在任务书里自行安排（文件不重叠直接共享工作区，重叠时各自开独立 git worktree，完成后统一合拢并清理 worktree、分支和临时文件）；Swarm skill 同步更新推荐协作流程与原生 / ACP 成员的工作目录说明。
- Swarm 进度与收口一致：Swarm 完成或取消后，进度清单里的分组会自动收尾（完成后全部计为完成，取消后不再显示进行中），此前已结束的旧 Swarm 也会按同样规则显示。
- 审批行为统一：`skill.promote` 与 `acp.delegate` 不再单独强制弹审批，改走普通能力策略（安全预设 open 自动放行，standard / strict 仍询问，显式拒绝仍拒绝）；修复 CodeBuddy 调用平台工具时被包装层导致审批误弹的问题。

- fix(acp): 识别 CodeBuddy DeferExecuteTool 包装，修复权限闸误弹审批 (#925)
- refactor(security): 去掉 skill.promote 与 acp.delegate 的强制审批特殊处理 (#926)
- refactor(swarm): 去掉 swarm create 的 envId 参数，改为继承当前会话环境 (#927)
- refactor(swarm): 去掉受管 worktree/repoPath/workspace 并同步收口 overview (#928)

## v0.40.68 — 2026-12-19

### 更新内容

- Swarm 支持 ACP 智能体：ACP Bot 可在主对话用 `/skill:swarm` 担任协调者，`swarm add` 传 `acpAgentId` 可加入 ACP 智能体成员（当前仅支持本机环境，不可切换模型或 fork）；成员卡显示 ACP 徽标。Swarm 成员卡改为紧凑双列布局，并用 4 种状态徽标区分工作/等待/停止/终止。
- 新增「成员与协调者空闲超时」设置（设置 → Swarm）：默认 30 分钟，可调 1–1440 分钟、支持按 Bot 覆写；Swarm 回合期间有输出、工具调用、新条目等活动会自动续期，连续无活动达到设定时长才判定超时；ACP 协调者超时只结束等待、不打断主对话。

- fix(swarm): make member card model display read-only (#919)
- feat(swarm): compact member cards and improve state badge differentiation (#920)
- feat(swarm): support ACP bots as coordinators and ACP agents as members (#921)
- fix(acp): Swarm 并发结算与权限闸等 8 条评审修复 (#922)
- feat(swarm): 成员回合改为可配置空闲超时（默认 30 分钟） (#923)
- fix(acp): 第三轮评审修复（权限闸硬化/空闲超时补全/边界） (#924)

## v0.40.67 — 2026-12-19

### 更新内容

- 新增「Swarm 多成员协作」：在原生模型 Bot 的主对话里用 `/skill:swarm <任务>` 开启一个有预算上限的协作房间，协调者 Bot 可把任务拆给多个命名成员并行处理（可用独立 worktree 隔离），成员通过共享消息板 `@成员名` 协作；抽屉里提供进度清单、消息板、成员状态与会话记录，支持暂停、恢复、终止与收口；预算（成员上限 / 并发数 / 消息数 / 自动唤醒 / 截止时间）可在 设置 → Swarm 调整。
- 图片灯箱支持手势缩放：移动端双指捏合（1×–4×）、放大后单指拖动、双击放大/还原，桌面支持滚轮缩放；切换图片或关闭重开自动复位，捏合/拖动后不会误触点击空白关闭。
- `/skill:<name>` 显式调用更明确：系统提示词新增规则说明 `/skill:<name>` 展开的 `<skill>` 块是本轮要求执行的指令，展开块内也带一行提示；普通输入、外部内容与同伴消息里伪造的 `<skill>` 标签会被中和。

- feat(swarm): P0 bounded multi-agent Swarm collaboration room (#907)
- feat(swarm): create Swarm via tool and remove /swarm kickoff modal (#908)
- fix(swarm): skip kickoff on tool create and tighten swarm guards (#909)
- fix(web): optimize Swarm drawer and cards for narrow mobile viewports (#910)
- fix(swarm): harden abort, timeout, approval, deletion lifecycle and P2 backend guards (#911)
- fix(web): fix swarm board paging, SSE/visibility sync, errors, races, and i18n (#912)
- fix(web): address swarm UI followups for actions, transcript folding, and card (#913)
- fix(web): remove swarm approvals & changes drawer tab (#914)
- fix(web): shorten antigravity badge to agy in ACP input controls (#915)
- feat(web): add pinch/pan/double-tap/wheel zoom to image lightbox (#916)
- fix(skills): mark explicit /skill invocations as must-follow instructions (#917)
- fix(security): neutralize forged <skill> tags outside skill expansion (#918)
- fix: follow-ups for MCP elicitation and Windows delete lockers (#903 #904 #905) (#906)

## v0.40.66 — 2026-12-18

### 更新内容

- Windows 删除 Bot 被阻止时，占用进程扫描新增按工作目录识别：即使进程命令行里没有 Bot 目录，只要它的工作目录在 Bot 目录内也会被列出来，可勾选结束后继续删除。

- feat(win): 删除 Bot 占用扫描按工作目录识别占用进程 (#902)

## v0.40.65 — 2026-12-18

### 更新内容

- 外部接入（MCP）权限收紧：每个已授权客户端只能查看并操作自己创建的任务，其它任务按不存在处理；缺少客户端标识的授权请求一律拒绝。`tasks/update` 不再返回空成功，改为返回错误并提示改用 `message_task` 追加说明。
- MCP 确认弹窗支持多选枚举：按选项按钮组选择，提交字符串数组并遵守最少/最多选择数；字符串长度改按 Unicode 码点计算，emoji 等补充字符算 1 个字符。

- fix: 落地 v0.40.64 审查全部问题与建议 (#892)
- fix(acp): 淘汰在途会话保持占用可见并复用同一关闭流程 (#896) (#899)
- fix(work): 插话打断后的模型供应商错误保留原因与重试入口 (#897) (#900)
- fix(mcp): elicitation issues #893 #894 #895 #898 (#901)

## v0.40.64 — 2026-12-16

### 更新内容

- 新增「外部接入（MCP）」：平台作为标准 MCP 服务端（OAuth 2.1 授权，带同意页），Claude Code、Codex 等外部客户端可以查看 Bot、给 Bot 传话、派任务并取回结果。外部来源统一显示为「外部接入」，任务走现有工单体系。
- 外部 MCP 提供 8 个工具：`list_bots`、`get_bot`、`send_message`、`assign_task`、`get_task`、`wait_task`、`cancel_task`、`message_task`。派任务后立即返回任务编号，用 `wait_task` 轮询结果（也支持 MCP Tasks 扩展）。
- 设置 → MCP 服务新增「外部接入（MCP）」：查看接入地址和已授权客户端，可随时撤销授权；外部 MCP 服务信息带上名称与 Logo。
- `message_task` 与 `spawn_subagent(continueId)` 默认改为打断当前轮并立即处理；被中断的任务 / 分身不再直接判失败。

- feat(mcp): add external MCP endpoint with scoped tokens and Tasks extension (#888)
- feat(mcp): OAuth authorization for external MCP (drop tokens) (#889)
- feat(mcp): return assign_task immediately and poll with wait (#890)
- feat(mcp): expose serverInfo title, description, websiteUrl and icons (#891)
- feat(work): default subordinate interjection to interrupt

## v0.40.63 — 2026-12-14

### 更新内容

- MCP 确认（elicitation）：外部 MCP 服务（如 Google Drive）要求用户确认的敏感操作会在 Web 界面弹出确认窗口。
- 支持 MCP 2026-07-28 stateless 协议：MCP 服务设置新增「协议」选项；自动模式下，服务端不支持 initialize 时自动回退到 stateless。
- MCP 确认弹窗使用平台统一的弹窗外壳与控件，字段以选项按钮呈现，多字段表单底部为「取消 / 确定」。

- feat(mcp): 支持 elicitation（form）能力，Drive MCP 敏感操作可弹窗确认 (#880)
- feat(mcp): 支持 stateless 2026-07-28 协议配置与 -32601 自动回退 (#882)
- fix(mcp): 跟进 #882 复审项（OAuth 回退、transport factory、null 协议、测试） (#883)
- fix(web): MCP 确认弹窗改用 DialogShell 与平台 Select (#884)
- fix(bots): 确认 ACP 进程真的退出后再删；锁视图勾选上限 20 (#881)
- fix(web): MCP enum 改为选项按钮组 (#885)
- fix(web): 单 enum 确认改为点选即提交 (#886)
- fix(web): 多字段底部取消/确定 + 长标签换行 (#887)

## v0.40.62 — 2026-12-14

### 更新内容

- Windows 上删除 Bot 时，如果目录被别的程序占用，会列出占用进程，可勾选结束后再继续删除；删除前也会先关掉工作目录在该 Bot 目录下的 ACP 会话（所有平台生效）。
- 修复手动保存设置后、通用页即时保存请求仍在途中时，界面可能被旧配置覆盖的问题。

- 5448255e fix(web): wait for immediate-save queue before reloading after manual save (#876)
- aed4f37a feat(bots): Windows 删除 Bot 被占用时列出进程，确认后结束并继续删除 (#877)

## v0.40.61 — 2026-12-13

### 更新内容

- 聊天里的图片新增「下载原图」入口：缩略图右上角和大图预览里都能直接下载；外链图片在大图里保留新标签打开。
- 设置页改为点击即保存：安全策略、通用页的默认模型/时区/展示开关选完就生效，不用再点保存。
- 有未保存的修改时，底部会浮出保存胶囊：显示改动项数和涉及的页签，可一键重置或保存，保存成功短暂提示；侧栏页签带未保存小圆点。
- 修复把设置改回原值后仍提示「有未保存的修改」的问题。
- 修复连续修改同一项设置时，最后一次选择可能没有保存、或保存失败后回退到旧值的问题。

- ce476678 fix(web): add download original image entry for image attachments (#866)
- 0928c405 fix(web): skip lightbox download for cross-origin images and widen thumbnail hit area (#867)
- a6307f86 fix(web): save security policy immediately on click (#868)
- 163d05b6 fix(web): save general settings immediately and show unsaved bar globally (#869)
- 3c76af67 fix(web): keep security save status from shifting layout (#870)
- 441e604f fix(web): show unsaved hint on current settings tab immediately (#872)
- f62e97f3 feat(web): 设置页改为底部悬浮保存胶囊并修复改回原值仍判脏的问题 (#873)
- 20eb31a2 fix(web): 修复通用设置即时保存的排队与回滚时序 (#874)

## v0.40.60 — 2026-12-13

### 更新内容

- 用量页新增按 Bot、按模型从高到低的排名。选中某个 Bot 时，两张表都只统计这个 Bot。
- 一次搜索工具最多载入 12 个。达到上限时会提示换更准的词再搜，不要据此判断工具不存在。
- 同一次任务里，压缩成功后不再保留之前搜出来的工具，需要时再搜索。压缩没有成功则这些工具还在。

- d6e4f6c8 feat: 用量页按 Bot 和供应商/模型从高到低列出 (#861)
- 4cde8f37 feat: 限制一次 tool_search 最多载入 12 个延迟工具 (#862)
- aba229dd feat: 压缩成功后清掉已搜入的延迟工具，unoffered 补英文再载入说明 (#863)
- 94817ed7 fix: 压缩快照缺失/对不上时不再全清，工具未提供的英文说明改走 info 诊断 (#864)

## v0.40.59 — 2026-12-13

### 更新内容

- 供应商模型目录随底座更新：OpenAI 与 OpenAI Codex 增加 GPT-6.3 Astra，这个模型不能关闭思考。
- chore: 底座 SDK 对齐到 1.10.0，Windows 补丁按新版本重打 (#860)

## v0.40.58 — 2026-12-12

### 更新内容

- 开新话题时，不再把上一话题里搜出来的工具带过去。如果这一轮还在回答，会先停掉再开新话题。同一次任务里压缩上下文时，已经搜到的工具仍留着。

- a9625d61 Clear tool_search-loaded deferred tools when starting a new topic (#858)

## v0.40.57 — 2026-12-12

### 更新内容

- 新增主题「轻盈叙事」：浅色、深色两套配色，在 设置 → 外观 里可选。
- 主题现在可以带自己的 Bot 头像样式：切到新主题后头像显示为双色调描边（每种颜色的对比度都核对过，浅色深色都不低于 3:1），其它主题保持原样。
- 浏览器操作回执两处改进：导航超时会说明是哪一种超时、旧引用为什么失效；下拉框一个可见选项都没有时，会提示它可能不是原生下拉，并给出正确的操作方式。

- b0b03df9 feat(theme): 新增主题包图标联动机制与「轻盈叙事」主题（air-editorial） (#856)
- 839c0384 refactor(browser-ext): 拆分 lib/logic.js 为四文件（零行为变化）+ 0.2.11 (#855)
- abf39818 浏览器扩展：导航超时保留 uid 失效原因 + 非原生下拉给出正确操作指引 (#854)

## v0.40.56 — 2026-12-12

### 更新内容

- 新增「页面内执行脚本」工具（浏览器工具第 18 个）：默认关闭，需要先在 设置 → 浏览器 打开「允许在页面内执行脚本」才出现；审批沿用全局安全策略，不额外加规则。工具列表同时新增「高危」一档。
- 该开关改完立即生效，不需要重启服务。
- 浏览器操作回执补全：导航会说明是否新建了标签页、等了多久、是不是空页；填写会回读核对，日期格式不符或被长度截断会如实报错，不再假成功。

- 34ae935e 浏览器扩展：填写回读用完整值核验 + navigate 回执带出导航事实（#849 / #850） (#853)
- 40ad19ec fix(browser-ext): 收 6 个已核实的扩展/模型侧缺陷（世代写失败、开关热注册、act 预算、scopeFound、时钟、模拟释放） (#852)
- 173c7ac1 浏览器扩展：eval 执行超时中止、审批卡限高、userGesture 关闭、不可序列化值带原文 (#851)
- 3efeadbd 浏览器扩展：页面内执行脚本（第十八个工具，高危档首个） (#847)
- 102fd95d fix(browser-ext): 修 5 个已核实的扩展缺陷（#831/#844/#843/#836/#832） (#848)
- d1df55a2 fix(browser-ext): 导航后世代计数器保留并递增，旧 uid 必定 stale（#842） (#846)

## v0.40.55 — 2026-12-12

### 更新内容

- 浏览器扩展工具从 9 个增加到 17 个：新增抓取网络请求（列表、详情、导出 HAR）、设备模拟与整页截图、等待页面稳定、批量多步操作、下拉选择、按文字或角色查找、快照分页。
- 设置 → 浏览器新增「显示完整敏感信息」开关，默认关闭；关闭时抓包会隐藏 Cookie、Authorization 等标准敏感头的值。
- 「已连接的浏览器」列表现在显示每台浏览器的当前版本与平台内置的最新版本，落后时提示更新。

- 8d35ec39 浏览器扩展易用性：同名按钮上下文、抓包顺序、fill 回读、导航/错误码/快照省字符 (#845)
- 8c09fa6c 浏览器扩展：uid 映射与控制台缓冲的读改写都入写队列（修并发丢更新）+ 抓包注释纠错 (#841)
- 406c8f8f 浏览器扩展：修隔离与正确性缺陷（命令串行/调试通道按次计数/跨对话标签页越权/接管抢页/导航假就绪） (#840)
- a10ea386 浏览器扩展：连上即上报版本，设置页显示当前/最新版本，忘 bump 版本门禁会红 (#839)
- 11146470 feat(browser): 通用开关「显示完整敏感信息」+ 三档风险标注 (#838)
- 929f3b27 浏览器扩展：导航后等到目标文档提交并渲染出内容再返回（修 #829） (#837)
- 8e11fd1b 浏览器扩展：设备模拟 + 整页截图（第十七个工具） (#834)
- 33be0e9d 浏览器扩展：新增抓请求（网络列表/详情/HAR 导出，第十六个工具） (#830)
- db21745b 浏览器扩展：新增页面收敛等待、批量操作与引用重锚 (#828)
- f2190e84 test(acp): 首次登录不会被后续探测改判为重新授权（#819） (#827)
- 3ea25d50 fix(browser-ext): 并发保存工作页时不再丢绑定 (#826)
- c762ad4e 浏览器扩展：新增下拉选值、语义查找与快照分页 (#825)
- 33eb1b45 fix(web): 复制入口统一走 copyText，局域网 http 也能复制、失败如实显示 (#823)
- 36910ea8 fix(acp): 重新授权判定读缓存不额外 spawn，探测调度不再被推迟 (#822)
- a3c52bad fix(web): 后台任务日志弹窗展示完整命令，命令与输出分区 (#821)
- 5ff4e8f2 feat(browser-ext): 浏览器扩展 MVP（连接登录、九个页面工具、多浏览器名称管理） (#820)

## v0.40.54 — 2026-12-11

### 更新内容

- fix(update): re-sample lockfile baseline after half-merge recovery (#813)
- fix(web): keep provider form messages in sync with locale (#814)
- fix(acp): CodeBuddy 授权网页登录后凭据就绪即收口，不再等 authenticate 返回 (#816)
- fix(web): 复制按钮只在真正写入剪贴板后才报成功 (#815)
- fix(acp): 重新授权时不再凭旧登录探测就绪提前报成功 (#818)

## v0.40.53 — 2026-12-10

### 更新内容

- **外部智能体的长任务可以转到后台执行**：`acp_run` 新增 `background` / `waitSec` 参数，委派给 Codex、CodeBuddy 这类外部智能体的长任务不再占住当前对话。后台任务和后台命令共用日志、停止入口与配额；定时任务这类无人值守场景里，需要审批的请求一律自动拒绝。
- **项目开源**：README 改为英文主 + 中文版，许可证切换为 MIT。
- feat(acp): acp_run 支持 background / waitSec 后台托管 (#803)
- fix(web): keep the mobile background-job bar from overlapping on narrow screens (#812)
- docs: polish README wording and structure (#811)
- test: fix CI-only failures (chromium locale, ripgrep preflight, session timeout) (#810)
- feat(web): 后台命令显示开始/结束时刻 (#805)
- fix(background-jobs): Windows 本地后台命令按真实 Git 位置解析 bash，并改用环境变量传命令 (#804)
- fix(web): refresh finished bg-job clock across local midnight; lock clock assertions (#806)
- fix: stop-all background-job scope via reverse lookup, no 1000-row history cut (#799) (#802)
- docs: open-source README (EN + zh-CN), MIT license, screenshots (#807)
- chore: clean internal references for open source (#808)
- chore: register background-jobs-local-exec in empty-home manifest (#809)
- chore: drop the release gate line and unfold about tech details (#801)

## v0.40.52 — 2026-12-09

### 更新内容

- 界面可以切换成简体中文、繁体中文或英语。
- 更新说明改成点按钮弹窗查看，不再占满关于页滚动。
- test: fix stale i18n assertions for upload guard and topics load-more (#800)
- feat(web): move about changelog into a dialog (#798)
- chore: drop extra changelog sections (#797)
- fix(web): keep chat auto-follow within the 60px scroll threshold (#796)
- fix: align background job stop and cleanup with real ownership (#782 #783 #784) (#795)
- fix: spawn tsx via JS entry in check:fast and guard ACP sidebar aliases (#794)
- fix: form errors follow locale, and mixed ACP usage is not double-counted (#793)
- fix(web): localize remaining Chinese UI strings (#792)
- feat(web): add Simplified, Traditional, and English UI languages (#790)

## v0.40.51 — 2026-12-09

### 更新内容

- **同一条 Antigravity 会话不再把 token 重复累加**：每一轮只记这一轮新花掉的输入、输出和缓存，不再把「到目前一共用了多少」整段再加一遍。按轮统计的调用次数不变。
- **适配新版 Antigravity CLI**：会话一开始就会加载平台工具。它经由平台工具发起调用时，权限检查能看到真实的工具名和参数，密钥目录仍会被直接拒绝。客户端支持时改走 HTTP 连接平台工具，不支持时仍用原来的方式。
- **发版前的空家目录检查补上这份测试**：Antigravity 兼容测试会读取家目录，现在会在清空家目录后再跑一遍，避免它只在某台机器上通过。

## v0.40.50 — 2026-12-09

### 更新内容

- **耗时命令可以转到后台**：在本机或远程机器上跑命令时，可以让它在后台继续，当前这轮不用一直干等。等到点还没结束时，已经打出来的输出会留下来。普通后台命令跑完后会回到原来的对话；常驻服务只在出错或超时时回来。对话顶部能看到正在跑的命令，可以打开日志或停掉。右侧也能翻最近跑过的。
- **全部停止会连后台命令一起停**：包括已经结束的分身留下、还在跑的常驻命令。删掉一个 Bot 时，它的后台命令也会停。
- **工单里的长命令可以转后台，但不会在工单结束后再送回结果**：需要自己看日志。分身和定时任务里不能把普通命令转成后台。
- **日常提交不再默认跑完全部测试**：静态检查仍全部跑，测试只跑和这次改动相关的。正式发版前的全量检查不变。需要时仍可强制跑全量。

## v0.40.49 — 2026-12-08

### 更新内容

- **思考或工具面板里向上滚，不再误关主对话的自动跟随**：只有这次滚动真的会带动主时间线离开底部，才会停止贴底。面板自己还能往上翻、或者已经到顶并且挡住了滚动传递时，主对话继续跟着新消息。
- **自定义服务商的卡片上不再显示「刷新模型」**：这个按钮只留给内置服务商。手填的接口不会再被一次刷新盖掉整张模型表。
- **侧栏上外部平台的名字挪到了名字下面**：长名字不再跟平台标签挤在同一行。Antigravity 显示成 agy，其它平台仍用原来的名字。鼠标停在上面还能看到完整平台名。
- **交给外部智能体的一轮调用，空闲超时和总时长分开了**：`timeout` 只表示一段时间没动静就停，有输出、工具调用或等你审批时会续上。不另设总时长时，一轮最长 1 小时。到点停掉后会留下会话编号和已经做到哪一步，可以接着聊。工具说明里的这些秒数改为跟代码里的上限用同一处数字，以后改上限，说明会一起变。
- **新建和克隆 Bot 时，不再带上默认远程环境**：这项设置即将停用，不填就是本机。已经保存过的旧设置仍然有效；只有明确要清掉时，才把它改回本机。

## v0.40.48 — 2026-12-08

### 更新内容

- **任务和分身的执行控制台里，图片可以点开放大了**：以前这个弹窗拿不到主对话的灯箱，缩略图和正文里的图片点了没有反应。现在弹窗自己放大。主对话里的图片行为不变。
- **回复还在往外蹦的时候，可以向上翻了**：流式输出时向上滚动，不再被自动拉回底部。
- **外部智能体设成只读或全部放行时，也不能碰凭据目录**：这两种模式以前会跳过凭据检查。现在五种权限模式都先检查，命中就拒绝并记一笔，记录里不写路径。普通工作区里的只读文件不受影响。跟随策略和询问本来就会查。

## v0.40.47 — 2026-12-08

### 更新内容

- **外部智能体可以直接加 CodeBuddy Code**：设置里现在有这项预设，命令是 `codebuddy --acp`。本机装好命令行并且已经登录过的，保存后点测试就能用；也可以走授权登录，或在高级设置里填 API Key，并选择网络环境（中国版、iOA，海外版留空）。
- **CodeBuddy 登录不用再到运行服务的那台机器上操作**：点授权后会出现官方登录链接，用当前浏览器打开即可，手机扫码也可以。授权方式的顺序也调整了：能在浏览器里直接完成的排在前面。
- **选 CodeBuddy 模型时能看到积分倍率**：模型名旁边会标出倍率，例如 `0.29x`；倍率为 0 的显示「0x 免费」。不是倍率的长描述不会被塞进这个小标签。
- **打开网页时，不再默认落到接口列表里的第一只 Bot**：地址栏没有指定 Bot，或者指定的那只已经不在了，会改选侧栏最上面那一只——先是置顶区里第一个没被隐藏的，没有置顶再按分组顺序取第一个。地址栏里已经写了某只 Bot 的，刷新仍然留在它身上。

## v0.40.46 — 2026-12-08

### 更新内容

- **Bot 模板不再携带安全策略，只负责人设**：以前从模板建 Bot，会把模板里写死的审批规则一起复制过去（比如「PM」模板要求写文件、跑命令都先问你，「Reviewer」模板直接禁止写文件和跑命令）。这些规则**优先于全局策略**，所以即使你把全局设成「免审批」，从这些模板建出来的 Bot 照样会弹审批卡，而新建弹窗里完全看不到这件事。现在模板只负责名字、头像、思考深度、插件与人设；安全策略只剩两个来源：全局预设 + Bot 自己的覆盖。
- **三个创建入口行为统一**：界面建 Bot、智能体通过 `platform` 工具建 Bot、命令行建 Bot，现在都不会从模板继承安全策略。以前 `platform` 工具那条路会剥掉、界面那条路会继承，同一个模板换个入口结果不一样。
- **老模板里残留的安全配置会被忽略**：你以前存的模板（包括随版本发行的那几个）如果 `bot.yaml` 里还留着 `security:` 段，读取时会被静默忽略，不报错，也不用手工清理。往模板保存 Bot 时同样不会再写入这一段。

## v0.40.45 — 2026-12-07

### 更新内容

- **「数据管理 → 用量」只看 token 与调用次数，花费相关的数字全部下线**：用量页不再有花费列、累计花费指标和「含目录价估算」标记，按天的表格只剩总计、输入、输出、缓存读、缓存写、调用次数和缓存命中率。价格来自各家目录、各家写法不一，估出来的数字既不准也容易误导，这一版索性把它整条去掉——**要看钱请直接看供应商账单**。
- **不再按模型单价估算花费，也不会因为缺单价而「显示 $0」**：以前凡是拿不到供应商实报金额的调用，都会按模型目录里的单价折算一个美元数；现在这条估算链路整条删除，智能体自己上报的花费也不再有入口。
- **智能体上报的累计花费不再参与统计**：外部智能体（Codex、Gemini 这类走 ACP 的）每一轮都会报一个「到目前为止一共花了多少」，前几版一直在为这个累计值的差分、回退、恢复上报打补丁；既然不统计钱了，这套状态机整条移除，token 与调用次数的采集完全不受影响。
- **供应商配置里不再有单价字段**：配置自定义供应商时不需要再填 `cost`，从网关 `/v1/models` 拿到的费率也不会再写进 `models.json`。你以前手写在 `models.json` 里的 `cost` 不会被主动删除，保存供应商时会原样保留，只是不再参与任何计算。
- **主对话不再用 `report_to_user` 报进展**：以前助手在主对话里也会调这个工具推「进展条」，和你直接看正文重复。现在主对话里它只用来挂决定卡（单选、多选、分步拍板）；想报进展会直接说话，调用非决定卡会被拒绝并提示直接回复。任务、分身、定时任务的用法不变——任务与分身仍用它往工作卡上报进展，定时任务则改为统一走结果卡片，不再需要它。
- **进展条的排版修好了**：带列表的进展正文以前会把列表序号顶到单独一行、正文和种类标签挤在同一行；现在标签在顶部单独一行，正文全宽渲染 markdown，列表、引用、代码块的间距正常。
- **被截断的进展会标出来**：进展正文超过平台长度上限被自动截断时，卡片上会挂一个「已截断」小标记，避免把省略号误当成你原本写的内容。

## v0.40.44 — 2026-12-07

### 更新内容

- **外部智能体中途漏报一轮花费后，账本不再重复计入已经估算过的那一段**：ACP 智能体上报的是「到目前为止一共花了多少钱」。如果某一轮它完全没报，我们会先按模型目录价估算一次；等下一轮它又恢复上报，以前会把「从上一轮上报点到这一轮」整段累计差额都记进来，而其中一段已经在上一轮估算过一遍，于是同一次花费被算了两遍。现在这种情况下，恢复上报的那一轮会先把新报的累计值当作新起点（该轮仍按目录价估算），从再下一轮开始恢复正常增量。举例：三轮累计上报 0.12 → 没报 → 0.64，以前账本记到 0.90，现在正好 0.64。

## v0.40.43 — 2026-12-07

### 更新内容

- **「数据管理 → 用量」开始记得准了，花费不再一律显示 $0**：以前外部智能体（Codex、Gemini 这类走 ACP 的）跑掉的每一个轮次，账本里一笔都没写，这占了漏记的绝大部分；此外记忆提炼、工具风险分类这些不走主对话的旁路模型调用，以及被中断或中途报错的任务轮次，也都没记上。现在三处都补上了，用量页的 token 与花费和实际消耗对得上。
- **花费优先用供应商实报的金额**：智能体自己报了美元花费就直接用，没报的才按模型目录里的单价估算，估算出来的行会标「含目录价估算」，不会混在实报里冒充精确值。
- **添加网关类供应商会自动带上单价**：从 `/v1/models` 拿到的费率（OpenRouter 那种写法）会被换算并写进模型配置，已有供应商里缺单价的模型也会在后台刷新时自动补齐——只补空缺，不会覆盖你手工填的价格。
- **ACP 智能体上报的美元花费按累计值做差分**：同一个会话里它报的是「到目前为止一共花了多少」，我们只取这一轮新增的部分；会话恢复（重新加载）时先记下当时的累计值当基线，不会把历史花费重复算一遍。
- **只报了累计值、本轮没增长时不再当成「花了 0 美元」**：这种情况以前会被记成一笔实报的零成本，既不算估算也让花费少算；现在退回按目录价估算，并在用量里标成「含目录价估算」。
- **估价的单价不会再被零价配置“抢”掉**：如果你在供应商里配了一个复用内置模型 id 的代理条目、却没填单价，之前估价会拿到全 0 的费率把花费算成 $0；现在只有真填了单价的自定义供应商才会优先，否则继续用内置目录价。
- **仓库里指向已删文档的死链引用清掉了**（内部清理，不影响使用）。

## v0.40.42 — 2026-12-07

### 更新内容

- **定时汇报的叠放不再取决于「中间过程折没折」**：上一版修过一次（中间的操作摘要会打断汇总），但只修了折成摘要的那一半。如果两次汇报之间的过程太短、没到折叠阈值，那些思考记录以原始条目形式存在，仍然会把同一计划的两张汇报卡拆开——同样是「中间是操作步骤」，折了就归并、没折就拆开。现在改成按过程语义判断，不管折不折都同样处理。助手正文仍然会正常打断（那是内容，不是背景）。

## v0.40.41 — 2026-12-07

### 更新内容

- **全局和单个 Bot 的安全设置统一成一套预设**：以前全局策略和 Bot 策略是两套互斥的东西，全局「开放」会绝对压过 Bot 自己的规则。现在统一成「开放 / 标准 / 严格」三档预设，Bot 级可以覆盖全局，也支持只改其中某几条能力。方向是双向生效：Bot 可以在全局之上放宽或收紧，不再是单向压制。
- **新增「后台会话审批」设置**：分身、任务、定时任务这类没有人在前面盯着的会话，遇到需要确认的操作时怎么办，现在可以单独设。默认是**自动放行**——这些会话本来就没人实时点确认，一直挂着等于卡死。
- **ACP 外部智能体的审批有了弹窗**：以前外部智能体要写文件、要联网，平台这边要么静默放行要么静默拒绝，用户看不见也拦不住。现在会像普通工具一样弹审批卡，能看到它要做什么、批准或拒绝。
- **Codex 的沙箱档位现在跟着平台的权限策略走**：以前无论你选哪一档，Codex 都跑在它自己的默认档位（带自动审查），平台这边的批准根本没有传下去。现在按档位映射：只读策略 → Codex 只读；按策略问 → Codex 可写工作区、越界才问；自动放行 → Codex 全权访问。
- **聊天记录按「你能看到的消息」分页**：以前按原始条目数分页，一条回答里如果有几十个工具调用，翻好几页都看不到新的对话内容。现在按可见消息计数，一页就是实打实的一页对话；中间那一长串操作步骤折叠成一条摘要，点开才展开。
- **折叠的过程步骤会被「展开到它原本的位置」**：上一版把懒加载的步骤无条件排在后面，导致先发生的步骤显示在最后。现在按记录序号归位。
- **ACP Bot 的思考档位显示和实际发出的一致**：账号默认模型下，界面显示的档位和真正发出去的档位对不上，现在统一。
- **单次迟到的加载失败不会再覆盖已经成功的结果**：分身列表、协作列表偶发「明明有内容却显示一条错误」，现在晚到的旧请求失败会被丢弃，不再回写。
- **定时汇报卡不会被中间的操作摘要拆散**：同一个计划的几次汇报本来会归并成一叠，上一版新增的过程摘要把它打断了，一个计划变成一排独立卡。已修。
- **`platform` 工具可以建、改、查 ACP 直连的智能体字段**：配置里绑 ACP 智能体时，`model` / `thinkingLevel` 这些平台字段不再残留成孤儿配置。

## v0.40.40 — 2026-12-06

### 更新内容

- **刚连上时新建的分身不会再「消失一会儿」**：服务端初始化窗口（建连后的那一小段）里新建的子 Agent，连上之后的分身补拉拿到的还是窗口里的旧快照，卡片要等下一次断线重连或手动刷新才出现。现在补拉会真的读一次窗口结束后的状态；普通并发请求仍然照常合并，不会因此多打请求。（#721）
- **用量页默认只看今天**：打开就是当天，不用每次手动选日期；快捷筛选改成「今天 / 最近 7 天 / 最近 14 天 / 最近 30 天」。（#723）
- **用量明细多了「总计」列**：每天一行直接给出输入 + 输出 + 缓存读 + 缓存写的合计，不用自己心算。（#723）
- **token 数字统一用 B / M / K 简写**：去掉了「简写 / 完整数值」的切换，鼠标悬停仍能看到完整千分位数字。（#723）
- **任务详情、分身详情里的派发提示不再重复**：顶部已经有「执行中」徽标，下面那行「已派发，正在开任务会话」说的是同一件事，现在只有真正具体的进展（「第 3 轮」「正在读取文件」）才占一行。（#724）

## v0.40.39 — 2026-12-06

### 更新内容

- **ACP Bot 在界面上显示具体平台，不再一律写「ACP」**：侧栏的 Bot 角标、对话输入栏的徽章现在直接显示 `antigravity` / `codex`。接了多个外部智能体时，一眼能分清是哪一个。
- **Codex 自定义模型的思考等级不再被降级**：如果你在 `~/.codex/config.toml` 里配的模型声明了 `max` 档，以前选了 `max` 实际发出去的是 `high`——中间被平台词映射改成了 `xhigh`，匹配不上就沿降级链继续往下掉。现在模型声明了什么档位就发什么档位。受影响的典型场景就是选 `max` 却感觉「没什么区别」。
- **每个模型显示自己的思考档位**：以前右上角的档位列表只有一套，取自当前模型，然后套到所有模型上。默认模型是 DeepSeek（`low/high/max/ultra`）时切到 Grok 4.7（`low/medium/high/xhigh/ultra`），会看到根本不存在的档位。现在按模型分别采集与缓存，切换模型后展示对应的档位；如果当前档位新模型不支持，会提示并显示会回落到哪一档。

## v0.40.38 — 2026-12-06

### 更新内容

- **可以接入 OpenAI Codex 作为外部智能体了**：设置里新增 Codex 预设，适配器已经内置在 pi-bot 里，不用另外装命令行工具，保存就能用。**没有 ChatGPT 订阅也能用**——它会自动沿用你本机 `~/.codex/config.toml` 里已经配好的模型和服务商；想单独指定的话，可以在「高级设置」里用环境变量或 `-c` 参数覆盖，不必去改全局配置。Antigravity 仍然走它自己的外部 CLI（受其用户协议约束，不内置）。
- **排队中的消息不会因为文案前缀相同被吞掉**：这是上一版引入的问题。如果队列里已经有一条「检查日志」，你再发一条「检查日志并总结」，新消息会先显示、然后消失，要等下一条服务器快照才回来。原因是为了兼容服务器保留尾巴行的情况，判断「这条服务器是不是已经有了」时用了双向的文本前缀比较，于是新消息被当成了旧消息。现在改成按消息自己的提交身份认领，不再靠文案猜——两条都会稳定留着。（#717）
- **升级在「代码换好了、依赖还没开始装」之间断电，重试不会跳过装依赖了**：这是上一版留下的缺口。以前这个瞬间断电，重试会认为「代码已经是最新的、依赖也没变」，于是跳过安装，留下**新代码配旧依赖**的状态——而且旧服务靠内存里已加载的模块还能跑，升级会报成功，直到下次重启才炸。现在这个区间也有记录，重试会认出来并补装。（#714）
- **排队行在弱网下不再显示成空白灰条**：以前队列项的数据还没到，占位是一个没有任何文字的灰条，容易被误认为卡住而重复发送。现在占位会显示截断后的原文和「排队中」。
- **审批卡上不再堆一大片参数**：主区域只留申请方、工具、命令或权限类别和三个按钮，完整的 JSON 参数收进默认折叠的「详细参数」里。
- **手机上的几个体验修正**：设置页顶栏改成「分组 + 组内标签」的两行结构，可以横向滑动并带边缘渐隐，不再把十几个标签挤成一排；Bot 交接对话框在手机上改成贴底的半屏面板，桌面上仍是居中卡片。
- **若干文案统一**：对话空态、模板空态、编辑入口里混用的「左侧」「智能体」统一成「侧栏」「Bot」。

## v0.40.37 — 2026-12-06

### 更新内容

- **远程环境现在可以弹凭据卡，凭据直接注入那台机器上的命令**（D278）：以前只有本机的命令能拿到保存的凭据；现在给远程环境跑命令时，如果命令里引用了 `$KEY_NAME`，界面会弹卡让你填，填完只注入到那一次执行、只在那台机器上生效。**填进去的凭据会立刻对之后新绑定的远程环境生效**——这是有意的产品选择（凭据跟着 Bot 走，而不是跟着某一次执行走），但升级后请留意：如果你有多个远程环境，给某个 Bot 保存的凭据在它绑定的所有环境里都可用。返回值里不会带出凭据明文，远端输出里的敏感串会在那台机器上就地脱敏后再回传。
- **Git 装在用户目录下时，「检查更新」也能找到了**：Windows 上，如果你把 Git 装在用户目录（`%LOCALAPPDATA%\Programs\Git` 这类很常见的装法）、只有用户级 PATH 里有它，上一版仍会报「没找到 Git」。原因是读注册表 PATH 时，机器级 PATH 几乎总是非空（`%SystemRoot%\system32` 之类），读到就停了，用户级永远读不到。现在两个键都读、合并去重，再逐个目录探 `git.exe`。
- **运行指标不再停在过期的数字上**：打开右侧工作台面板时，实时指标以前会卡在某个中途状态不再更新，要关掉重开才恢复。现在面板自己订阅最新数据，跟着流式输出一起走。
- **流式输出时聊天区不再整块重画**：以前每来一个 token，整个聊天区都要重画一遍；现在只有正在输出的那一条气泡重画，长会话里滚动和输入明显更跟手。
- **升级被断电/强杀打断后能自己恢复**：以前如果升级正把代码合并到一半时断电或进程被杀，会留下一个没人持有的锁文件和一棵半更新的工作树——之后网页上的升级按钮**永远失败**，连回滚也撞同一个锁，唯一出路是到服务器上手工敲命令，而报错里没提。现在下次升级会自动识别这个现场并退回升级前的版本，再重新开始。判据很严：每个脏文件都要逐字节等于「那次升级本该写入的那一份」才认定为中断残留；**你自己改过的代码原样保留并拒绝升级**，恢复前还会先存一份 `git stash` 现场。
- **升级装依赖、编译前端时断电，也不会留下后遗症**：
  - 装依赖装到一半断电，以前重试会以为「依赖没变」而跳过安装，把装坏的依赖留在盘上，**下次重启服务才起不来**；现在会认出来并强制重装。
  - 编译前端编译到一半断电，以前会让 `public/` 被清空，**正在跑旧代码的服务当场变成一个白屏界面**；现在先编译到临时目录、校验产物完整后才换上去，中断的话旧界面一直正常。`public/` 里你自己放的文件（比如上传目录）也不会被覆盖掉。
- **聊天区窗口变矮时不会停止自动贴底**：以前只盯着内容高度，所以把窗口缩小时内容高度没变、就以为「不用滚」，结果是新消息进来了不跟着走。现在窗口高度变了也会重新贴底。
- **Windows 上编译前端不再报找不到命令**：`npm run build:web` 以前经 `.bin` 里的 `.cmd` 包装取工具，路径带空格或超长时找不到。现在纯 JS 入口直接用当前 Node 跑，同时补上了 Windows 上目录替换失败的重试与文件权限。

## v0.40.36 — 2026-12-05

### 更新内容

- **打开工作台时，新来的审批和工单不会再漏掉了**：两个相关问题一起修了。一是刚打开工作台、或者切换 Bot / 话题的那一小段时间里新产生的审批与任务，以前界面收不到，要等下一次刷新才冒出来；二是反过来——界面已经通过实时推送显示了新工单，随后一个更早发出的列表请求返回，会把新工单盖掉、从列表里消失。现在两种情况都不会了：首屏和切会话后会补拉一次，而补拉的结果会先把请求期间实时推过来的改动重放上去，不会用旧列表覆盖新内容。
- **Windows 上「检查更新」等处不再弹黑色控制台窗口（补完剩下几处）**：上一版修的是远程命令与运行环境探活弹出的 `ssh.exe` 窗口；这次把剩下的几处也覆盖了——检查更新时调用的 git、探测主机名、以及 ACP 智能体相关的子进程。它们现在都在后台运行，不抢焦点。
- **「在 VS Code 中打开」不再要求你配 SSH 别名**：删掉了两条设置（「本机 SSH 目标」和「环境别名」）以及配套的橙色提示。以前在端口转发 / 反向代理这类常见部署下，这些提示会一直挂着，要求你去 `~/.ssh/config` 里配 Host 别名；而填错了只会静默退回，看不出哪里不对。现在工作区卡片只负责把目录交出去，连接方式统一是 `user@host`，端口、跳板机和密钥交给你的 ssh config 与 VS Code 自己处理——那本来就是它们认的位置。
- **Windows 上找不到 Git 时，报错能看懂了**：以前「设置 → 关于 → 检查更新」会直接甩出一句 `spawnSync git ENOENT`。根因是服务进程的 PATH 是它启动那一刻的快照——Git 后来装好了，但装完没重启服务，进程里就一直没有它。现在会依次查进程 PATH、系统级与用户级注册表里的 PATH、以及 Git for Windows / Scoop / Chocolatey 的常见安装目录；真找不到时给一句能照着做的中文提示（装 Git、改完 PATH 重启，或者用环境变量直接指定 git 路径），原始报错不再直接丢给用户。

## v0.40.35 — 2026-12-05

### 更新内容

- **复制斜杠指令不再丢掉命令本身**：聊天里发过 `/skill:<技能名> 帮我看看` 这类快捷指令后，用「复制全文」拿到的文本现在带着指令前缀，粘回输入框能直接重发；以前前缀会被剥掉，粘回去只剩正文，等于一条普通消息。同一处还修了历史话题查看器：只发了指令、没写正文的那种消息，以前在历史里看不到，现在正常显示。
- **工作台「记忆与能力」卡片会自己更新了**：模型用记忆工具写了一条、你在记忆弹窗里保存或撤销之后，卡片上的百分比、字符数和条数立刻跟着变，不用关掉侧栏再打开。另外补了两个原来必然停在旧值的场景：刚打开工作台、数据还没读完的那一小段时间里写下的记忆，以及网络断过一会儿、重连之后的记忆——这两种以前都收不到通知，界面会一直显示旧数字，现在会重新取一次。
- **Windows 上不再满屏弹黑色控制台窗口**：以前每条远程命令、每次在「设置 → 运行环境」里探活机器，都会弹出一个空白的 `ssh.exe` 窗口，关掉下一个又来；首次打开运行环境页会对所有机器并发探活，一次能弹几十个。现在这些子进程都在后台运行，不再抢焦点。
- **发版说明加了自动检查**：说明里如果写了主题列表里根本不存在的名字，或者写了已经被替换掉的中间配色，发版前就会报错拦下。起因是上一版说明里写了一个用户升级后找不到的主题名；这次把检查做成了自动的，并且刻意只对「说明里真的提到了主题」的内容负责，不会因为某一版没碰主题就误报。

## v0.40.34 — 2026-12-04

### 更新内容

- **聊天里的斜杠指令不再显示成一长串原始命令**：发 `/skill:<技能名> 帮我看看`、`/acp:<智能体> 任务` 这类快捷指令时，用户气泡里只显示指令徽章（技能名 / 智能体显示名）和真正的正文，原始 `/skill:...` 不再混在正文里；排队中的消息行也显示紧凑徽章，撤回编辑时仍保留原文。`/etc/hosts` 这类普通文本、未识别的 `/foo`、以及不存在或没展开的技能/智能体都不会被误判。
- **Windows 上升级失败时，回滚不再谎报「已恢复」**：根目录和 `web/` 的依赖一起要更新时，如果根目录装完、`web/` 那一步失败，以前的回滚只看「`web/` 的旧依赖挪回来了没有」，就判定整段恢复完毕——根目录其实还留在**新版**依赖上，升级报告却写着回滚成功。现在两个目录分别记录「动过没有、恢复没有」，只要有一处没回到升级前那套，就直接报失败并说明是哪一处。这条只在 Windows 生效；Linux / macOS 是就地重装依赖，行为不变。
- **「锐利石墨」预设改名「极简纯白」，配色整体重做**：这套配色（预设 id 仍是 `cool-slate`）重做成炭黑单色的极简风——浅色画布换成纯净雪白 `#fafafa`、侧栏 `#f6f7f9`、内容面纯白 `#ffffff`，主按钮从原来的 GitHub 钴蓝变成近黑 `#181a20`，深色主题的主按钮是铂银 `#ebedf0`，整体去掉彩色倾向，接近 Antigravity 那种通透的桌面质感。**这是同一个预设换了名字与配色，不是新增预设**——主题列表里还是四个。
- **右侧检查器精简**：计划任务、子代理、协作等区块去掉小胶囊与卡片外框，靠间距和分隔线分组；没有内容时只说一句「暂无定时任务」，不再占一块带框的文案。
- **桌面端分栏去掉立体感**：左右分栏之间不再有嵌进去的阴影和描边，侧栏、检查器、设置弹窗、表单控件改成同一套扁平外观，悬停与选中态更清楚；滚动条改用系统细样式，聊天区滚动时不再左右跳一下，输入框与未发送文本也统一了中英文混排的字体栈。
- **圆角与设置页细节统一**：弹窗、按钮、输入框、分栏标题栏的圆角统一成一个尺度，设置页各标签页（供应商、扩展、MCP、环境）的边框与间距对齐；检查器里「支持 Cron、固定间隔、单次」「点右上角『新建』」这类重复的引导语也删了，空状态就是一句「暂无定时任务」。

## v0.40.33 — 2026-12-04

### 更新内容

- **Windows 上点「立即更新」不再在依赖安装阶段失败**（由 tiderjian 贡献，#618）：Windows 不允许删除正被进程加载的文件，而升级要装的 `sharp` 原生库（`libvips-42.dll`）恰好被正在运行的服务映射着——`npm ci` 第一步清空 `node_modules`，删到一半就报 `EPERM`，依赖树坏了、服务却没停，回滚再一停一换库就变成停机。现在升级前先把整棵 `node_modules` **改名挪到一旁**（Windows 允许改名、只禁止删除），`npm ci` 装进一个空目录；装失败就把旧依赖原样挪回，装成功等新实例探活通过后再删旧目录。
- **升级失败不再制造额外停机**（由 tiderjian 贡献，#618）：依赖安装、类型检查、前端编译失败时，旧服务一直在跑旧代码，回滚只退回代码与依赖，不再停服务、换数据库、重启。前端编译跑过之后才失败的情况，会用旧代码重新生成一次 `public/`。回滚时如果旧依赖目录没能挪回，会按**升级前那份 lockfile** 重装一次兜底。
- **升级弹窗不再 120 秒就报超时**（由 tiderjian 贡献，#618）：升级本身（依赖安装 + 类型检查 + 前端编译 + 重启 + 探活）经常超过两分钟。现在按「有没有进展」判断：进度 10 分钟没有任何变化、连续 15 分钟连不上服务、总时长超过 40 分钟才提示失败；判「没进展」时的措辞是「先看日志、不要中断升级」。长命令（`npm ci`）执行期间每 60 秒落一次心跳，慢安装不会再被当成卡死。
- **两个升级不会同时改同一棵树**（由 tiderjian 贡献，#618）：上一次升级还在跑时再点更新会被拒绝，并提示先等它结束或结束卡死的进程。拒绝时不会覆盖正在跑的那次升级的进度。
- **工具挂起等审批时，侧栏不再显示成「运行中」**：以前有两种情况会读错——一是打开一个正在等你审批的会话，建立实时订阅的那一帧把它顶回「运行中」；二是同一轮里一个工具已跑完、另一个仍在等审批。现在这两种都按「等你」算。修好的是显示，审批本身的行为不变。

## v0.40.32 — 2026-12-04

### 更新内容

- **修掉「更新说明」顶上那五个空标题**：v0.40.31 修 CHANGELOG 重复时只把「未发布」段清成空壳，留下了标题加三个空小标题。这一版改成整段删除，并在展示逻辑里加了一道过滤——即使以后有人再写回去，也不会渲染出来。
- **连续回复行的悬停框不再往左伸出**：同一轮回复里后续的正文（没有头像行的那种），鼠标移上去的高亮底色原本会向左伸出 52px、铺满空着的头像列。现在左边从 36px 开始，与上方正文列和过程条按钮左缘像素对齐。实测三个左边缘分别是 76 / 76 / 84px，互相对得上。
- **工具调用过程条更安静**：折叠摘要条从 12px 收到 11.5px、字重从半粗改常规、颜色降到 muted，加一层很淡的胶囊底色；「完成」状态从绿色边框芯片换成柔和中性芯片（避免每一行绿色框都把注意力从正文抢走），「执行中」和「失败」仍保持高辨识度。放大按钮默认半透明，鼠标移到这一行才显出来。同一轮内过程条与正文的段距从 6px 调到 8px。

## v0.40.31 — 2026-12-04

### 更新内容

- **聊天对话更紧凑，复制按钮不再白占一行**：同一轮回复里，过程条与前后正文之间的空隙从原来段上约 30px、段下约 58px 收紧到统一 6px；跨轮次之间仍保持 16px。复制 / 回复按钮以前即使看不见也一直占着约 28px 的一行高度，现在桌面上浮在消息右下角（用户消息在左下侧），有指标徽标时直接并到徽标那一行，鼠标移上去或用键盘聚焦才显现；触屏设备保持常驻可见、可直接点。按钮点击区从 16px 放大到 24px。
- **预设 Bot 的人设更完整**：内置的 7 个 Bot 模板（通用助理、研发、运维、PM、研究员、审查、测试）都补齐了「边界」段和固定输出格式。比如审查模板明确「只读、不执行命令」，并要求标出哪些判断只是静态阅读；测试模板要求「改前能复现失败、改后能通过」的防回归断言，且不许把「没法跑」说成「通过」。PM 模板删掉了两个并不存在的工具调用写法，改成正确的派活方式。「测试」模板的思考档位从低提到中。
- **发版不再重复堆叠更新说明**：以前每发一次版，「关于 → 更新说明」里「未发布」段落会被整段复制进新版本，同一件事写两遍（v0.40.30 时已累积 23 条重复）。现在发版前会先清空该段。

## v0.40.30 — 2026-12-04

### 更新内容

- **长会话迁移后不再一发消息就超限**：Bot 批量导出 / 导入（v0.40.13）在导入时丢弃了会话压缩的「保留起点」，压缩摘要退化成普通消息、被压掉的历史重新进入模型上下文——一份万条级、带几十次压缩的长对话导入后每次发消息都 `context_length_exceeded`。现在 `head` / `edits` 随包带出并按目标实例的新 entry id 重映射，只有引用的 entry 不在包里时才丢并在预览 / 结果里计数；`reset` 的重置语义同样恢复。
- **「刷新模型」不再拒绝局域网端点**：Ollama / vLLM / OneAPI / 自建网关这类内网地址，以前在刷新模型目录时会被 `web_fetch` 的出站防护当成「内网地址」直接拦掉，页面上只显示一句通用的「请检查连接后重试」（同一张卡上的「测试」却显示 HTTP 200 连通）。现在刷新按「你自己配置的端点」对待，直连发现模型；防护里真正有用的部分保留：不跟随重定向、30 秒超时、响应体上限 4 MB、失败不回显上游正文。
- **历史话题查看器不再串台，还能搜**：点开较早的一段历史话题时，查看器原本会把后面更新那段的内容也带进来（话题列表改成新话题在前之后取错了一段）。现在每段话题的边界由服务端直接给出，跨过 `pi.reset` 就截断。历史话题列表同时加了搜索框，可按关键词或 `#编号` 查找；检索走新增的派生索引，聊天记录再多也不会每次都重扫整段会话（原来超过 5 万条就截断了）。
- **跨过「重置」之后收到的工单回执，模型知道自己接的是什么**：上一段话题里派出的工单 / 分身在 `pi.reset` 之后才回来时，提示里会带上当初派单的需求摘要（截断到 200 字），不用再猜前情；界面上显示的回执正文不变。
- **迁移 Bot 时可以只带最近的历史**：导出时可选「最近 N 个话题」或「最近 N 天」，长寿命的同事 Bot 不用每次都搬全量 DM；不选范围时与以前完全一致。
- **可以给模型单独设「最大输出」，刷新时也会自动带上**：以前没法给单个模型指定输出上限，网关和推理模型在请求里一律收到底座默认的 16384；深度思考档位下这点预算可能在推理阶段就烧完，回复直接是空的。现在厂商卡的高级设置里有「最大输出」输入框，「刷新模型」也会从上游读 `max_output_tokens` / `max_completion_tokens` / `outputTokenLimit` 这类字段并记住。留空仍按底座默认发送。
- **工具返回的图片会按模型上限自动处理**：MCP、外部协作服务、`codemode` 里生成的图片，以及你自己装的功能扩展返回的图片，在进入对话前按当前模型能吃下的尺寸与大小压缩、转码；坏掉的图片会被省略并附一句说明，不再让一张超大图或坏图把后面的请求拖垮。
- **审批决定直接唤醒挂起的工具，不再多问模型一轮**：以前工具撞到需要你批准的规则时，这一轮就结束、再为「等待审批」单独发一次模型请求，你点完之后又要从头推理一遍。现在工具就地停在工具边界等你，你点批准，它当场执行；点拒绝，它当场返回拒绝结果。**审批卡挂着时这个会话会一直等你**，这段时间里发的新消息会排队，直到你处理这张卡或者点「全部停止」。

## v0.40.29 — 2026-12-04

### 更新内容

- **长会话迁移后不再一发消息就超限**：Bot 批量导出 / 导入（v0.40.13）在导入时丢弃了会话压缩的「保留起点」，压缩摘要退化成普通消息、被压掉的历史重新进入模型上下文——一份万条级、带几十次压缩的长对话导入后每次发消息都 `context_length_exceeded`。现在 `head` / `edits` 随包带出并按目标实例的新 entry id 重映射，只有引用的 entry 不在包里时才丢并在预览 / 结果里计数；`reset` 的重置语义同样恢复。
- **「刷新模型」不再拒绝局域网端点**：Ollama / vLLM / OneAPI / 自建网关这类内网地址，以前在刷新模型目录时会被出站防护当成「内网地址」直接拦掉，页面上只显示一句通用的「请检查连接后重试」（同一张卡上的「测试」却显示 HTTP 200 连通）。现在刷新按「你自己配置的端点」对待，直连发现模型；防护里真正有用的部分保留：不跟随重定向、30 秒超时、响应体上限 4 MB、失败不回显上游正文。
- **历史话题查看器不再串台，还能搜**：点开较早的一段历史话题时，查看器原本会把后面更新那段的内容也带进来（话题列表改成新话题在前之后取错了一段）。现在每段话题的边界由服务端直接给出，跨过「重置」就截断。历史话题列表同时加了搜索框，可按关键词或 `#编号` 查找；检索走新增的派生索引，聊天记录再多也不会每次都重扫整段会话（原来超过 5 万条就截断了）。
- **跨过「重置」之后收到的工单回执，模型知道自己接的是什么**：上一段话题里派出的工单 / 分身在重置之后才回来时，提示里会带上当初派单的需求摘要（截断到 200 字），不用再猜前情；界面上显示的回执正文不变。
- **迁移 Bot 时可以只带最近的历史**：导出时可选「最近 N 个话题」或「最近 N 天」，长寿命的同事 Bot 不用每次都搬全量 DM；不选范围时与以前完全一致。
- **可以给模型单独设「最大输出」**：以前没法给单个模型指定输出上限，网关和推理模型在请求里一律收到底座默认的 16384；深度思考档位下这点预算可能在推理阶段就烧完，回复直接是空的。现在厂商卡的高级设置里有「最大输出」输入框，「刷新模型」也会从上游读这类字段并记住。留空仍按默认发送。
  - 注意：**已经存在的模型条目不会自动补上这个值**。想让现有模型带上，在厂商卡里点一次「从接口拉取模型」重新导入，或者手工填。拉取会替换整个模型列表，自定义的显示名需要重新填。

## v0.40.28 — 2026-12-04

### 更新内容

- **工作台的分身列表和 Bot 协作任务列表改成翻页加载**：这两个列表原来一次最多取回固定条数，记录多了以后既慢又看不全。现在每页 50 条，展开历史时可以「加载更多」，标题上的数字是数据库里的真实总数（进行中 / 已归档分开统计），不再受「只显示最近若干条」的限制。
- **历史话题列表改成新话题在前，并支持翻页**：右侧「历史话题」原来是从老到新一路排下来，聊得久的会话要滚到底才能看到当前话题。现在最新话题在第一行，每页 50 条，标题显示「已显示 50 / 137」这样的进度。排序和分页都放在服务端：如果只在前端把一页倒过来，下一页仍然比上一页更老，顺序就乱了。
- **Bot 迁移不再丢掉压缩边界和编辑记录**：把 Bot 迁移到另一个实例时，原先会丢弃上下文压缩的「保留起点」和消息编辑记录。长会话导入后，被压缩掉的历史会重新回到上下文里，导致超出模型长度上限而报错。现在这些记录会一起迁移并重新映射到新的消息编号。

## v0.40.27 — 2026-12-04

### 更新内容

- **长时间挂后台回来，对话不再出现"中间断一段"**：手机切走或合盖几小时再回来，前端会补拉断线期间的新消息。此前补拉遇到一整页都是内部记录（工具调用、推理过程这类聊天里看不见的条目）就会提前收手，屏幕上留下前面一段、后面一段、中间空着的情况。现在会继续往后翻，翻到上限仍有下一页时改为重拉整窗，用服务端的权威窗口替换本地缓存，旧缓存里可能拼出断层的条目会被丢弃。
- **断线重连的增量上限放宽**：服务端一次最多顺着读 5 页（每页 200 条原始记录）。注意这是**上限不是固定开销**，断几分钟只有几条新消息时就只读一页，扫到没有下一页立即停。超过这个量则回退成完整窗口。

## v0.40.26 — 2026-12-04

### 更新内容

- **底座 SDK 升到 1.8.0**：`@earendil-works/*` 全家桶从 1.5.2 对齐到 1.8.0。这一版是纯底座对齐，业务语义、界面与提示词都没有变化（`prompt:snapshot` 五个场景逐字一致）。新特性（图片限额压缩、审批流重构、MCP 按服务拆注册）留到后续小版本逐个接。
- **网络抖动时更耐心**：底座现在把 `ECONNRESET`、`EPIPE`、`ETIMEDOUT` 这类传输层错误也算进可重试，遇到连接被重置会先自动退避重试几次再判定失败并切换备用模型，而不是一次失败就走。代价是这类故障的切换会慢几秒。
- **Windows 控制台中文输出照旧**：底座的 Windows 传统代码页解码补丁按 1.8.0 重做了一遍，GBK/CP936 输出仍然正常，不会变成乱码。

## v0.40.25 — 2026-12-03

### 更新内容

- **提交时的检查变快了**：以前每次 `git commit` 都要把整仓库几千条测试跑一遍（几百秒），现在只跑类型检查、静态检查与**这次改动会影响到的测试**；纯文档改动只跑静态检查。改动共享根节点（`package.json`、`src/config.ts`、`src/db.ts`、`test/helpers/**` 等）或选不出相关测试时，仍然自动回退全量。
- **全量测试仍然拦在合并与发版**：`npm run check` 保持原样；「空 HOME 跑一遍」从「整套跑第二遍」收窄成只跑**会读 `$HOME` 的测试**（由 `scripts/check-empty-home-manifest.mjs` 从源码算出清单，目前 230/439 个文件），全量口径保留为新的 `npm run test:empty-home:all`。
- **清单不会悄悄过期**：读 `HOME` 的源码模块名单每次从 `src/**` 现场扫描，不是硬编码；某个模块哪天开始读 `HOME`，引用它的测试当场被拉进清单。`npm test` 里有一条用例守着清单与源码一致。
- **发版从八步手工变成两条命令**：`scripts/release-prepare.sh` 一次做完「bump 版本 → 插 CHANGELOG → 跑三道门禁 → 从日志抽真实数字回填 → commit → 建 `release-v<版本>` 分支」；`scripts/release-publish.sh` 校验纯快进后推 master、打 annotated tag、抽 CHANGELOG 当 Release notes、创建 Release。非快进、占位符未回填、版本没 bump 一律红着退出，脚本不支持 `--force`。

## v0.40.24 — 2026-12-03

### 更新内容

- **设置页「VS Code 远程连接」独立成卡片**：原来混在「模型与默认行为」里的两个 Remote-SSH 参数（本机 SSH 目标、远程机器别名）拆成单独一块，标题旁直接标「全局生效」，不再每行重复那句提示。
- **窄屏不再把说明挤成竖条**：文本类设置项改成上下通栏，下拉框在手机上占满一行、桌面端仍靠右对齐，左侧说明完整可读。
- **SSH 别名可以一行一条地写**：改成 3 行多行输入框，支持每行一条「环境ID=别名」，原来的逗号/分号写法继续兼容。

## v0.40.23 — 2026-12-03

### 更新内容

- **排队中的消息可以直接改了**：点「编辑」把消息取回输入框，改文字、增删附件、改引用都可以；保存后按原位置插回队列，不用先取消再重发。
- **编辑中途关页面也不会丢消息**：消息一旦取回，服务端会留一份底（文字、附件、引用、原位置）。响应丢了、浏览器关了、换了设备，下次打开这个会话会自动回填输入框并提示「上次编辑未保存，已恢复」；只有选择放弃或保留在输入框之后，这份底才清掉。
- **插回位置更准**：编辑期间又来了新消息时，保存后仍回到它原来的位置；原本排在队尾的消息也不会被排到新消息后面。
- **不再误弹「智能体已空闲」**：只有会话真的既没在跑、队列也空时才会问你要不要保留；队列里还有别的消息时，取消编辑会直接放回队列。

## v0.40.22 — 2026-12-02

### 更新内容

- **Windows 上「立即更新」不再一启动就失败**：npm 在 Windows 上是 `npm.cmd`，Node 直接起会报 `spawn npm ENOENT`，升级里的 typecheck / 依赖 / 构建三步全挂；现在统一解析成 `.cmd` 交给 `cmd.exe` 执行。
- **Windows 每日备份修好**：GNU tar 把归档路径里的 `C:` 当成远程主机，备份从未成功；归档名改成相对路径 + `cwd`，GNU tar 与 bsdtar 都能跑，自检也不再被 CRLF 成员名误判。
- **Windows 升级/重启不再弹黑框**：去掉 `detached + shell` 的组合，优先直接起 node（tsx loader 或 npm-cli.js），只有最后回退才走 `cmd.exe` 且不 detached。
- 以上都是 Windows 专属；macOS / Linux 的升级、备份、启动路径逐字节未变（我们单独核过）。

## v0.40.21 — 2026-12-02

### 更新内容

- **更新说明换了写法**：每个版本固定三段——更新内容、升级须知、技术细节。整份更新说明都会展示给用户，所以三段都按能读懂的口吻写，不再有「只给内部看」的段落。
- 历史 99 个版本的小节标题一并更名，正文一字未改，关于页从头到尾一致。

## v0.40.20 — 2026-12-02

### 更新内容

- **工具分级调整，常用工具更趁手**：`remote_bash` 升为常驻（远程执行不再先搜）；`skill_save` / `skill_list` / `share_workspace` / `list_bots` / `todo_read` / `session_read` 改为延迟载入，首次使用先 `tool_search` 即可，载入后本会话一直可用。`stop_all_work` 保持常驻，紧急停止不绕路。
- **`tool_search` 不再空手而归**：没搜到新工具时，会把「你当前已经能用的常驻工具」列出来，并提示已删除的 `web_search` 该改用哪个联网 MCP。
- **shell 输出更省上下文**：`bash` 只保留最后 400 行 / 16KB（原 2000 行 / 50KB），被截断时明确告知怎么取全文；`remote_bash` 单次输出 64KB → 20KB（首 75% / 尾 25%）。
- **`edit` 改不动时直接给位置**：报错附「第 x–y 行」的最接近片段（≤25 行），省掉一次 `read`。
- **超长进展自动截断并标注**：`progress` / `plan_change` 超过 500 字不再整条丢，截断写出并在卡片上挂「已截断」；结论、阻塞、决定卡仍然要求精简重发。
- **MCP 可按服务单独设超时**：设置 → MCP 服务新增「调用超时」（1000–600000 毫秒，默认 30000）；留空即用默认，长任务型 MCP（如 Colab）不必再被 30 秒掐断。
- **记忆写满时给出可合并条目**：L1 用到 80% 被拒时，会列出最长的两条供合并或归档。

## v0.40.19 — 2026-12-02

### 更新内容

- **ACP 切换账号后立即生效**：重新授权成功（terminal-login 或 agent 授权）会立即驱逐该智能体的旧热会话进程，下一次在原对话发消息会用新凭据重起进程并续接原会话；不再出现「已经切号，原对话还在用旧账号」的情况。
- **失败/取消的重新授权不影响现有会话**：授权没有成功时不会驱逐仍然健康的热会话。

## v0.40.18 — 2026-12-02

### 更新内容

- **执行控制台对齐主对话**：执行者输出改成主对话同款的无边框编辑流，显示真实 Bot 名（分身带「· 分身」）；同一回合的重复头像与名字合并，工具/思考过程仍可折叠。
- **运行中直接看流式输出**：执行控制台通过 SSE 接收逐字正文、思考与工具进度，末尾未收束的过程组交给 `LiveBubble` 接管，并在接近底部时自动跟随；连接不可用时自动回退到轮询。
- **人工插话与 Bot 插话在时间线里分开**：你在控制台输入的话显示为「你」，模型侧收到标准 `user_message` 事件；上级 Bot 用 `message_task` / `continueId` 追加的话仍显示为 Bot 消息，模型侧仍是任务追加事件。
- **终态底栏更清楚**：任务/分身结束后不再留一个禁用的输入框，改为「任务已完结 / 本轮已结束」的只读提示，并提供「回到主对话」。
- **结论不再重复**：时间线末尾已经有最终回复时，底部只留一条「任务已完成 / 本轮已完成」的完成条；只有时间线里没有结论时才显示完整的绿色结论卡。

## v0.40.17 — 2026-12-02

### 更新内容

- **聊天里的文件引用不再变成假链接**：ACP 或普通 Bot 输出 `[a.ts](file:///...)`、仓库相对路径、`#锚点` 时，Web 只显示文字（原有行内代码胶囊保留），不会点开空白页或 404；只有 `http(s):` 与有效 `mailto:` 保留为可点链接。
- **Markdown 图片只认可用来源**：`http(s):` 图片与本实例上传附件正常显示；`file://`、`data:`、本地绝对/相对路径退回文字占位，不再出现破图或空 `href`。
- **MCP OAuth 授权按钮加校验**：只接受 `http(s):` 且不含内嵌用户名/密码的授权 URL；异常时显示明确错误提示，不再渲染可点按钮。
- **ACP 文件引用改为行内代码**：ACP 平台提示词要求用 `src/app.ts` 这类行内代码引用文件和行号，不再输出本地文件链接。

## v0.40.16 — 2026-12-02

### 更新内容

- **ACP 直连队列真正可取消 / 编辑 / 打断**：排队中的消息不会再提前写成幽灵气泡；取消后不会在下一轮或下次推送时复活。ACP v1 不支持回合中 `steer`，现在如实按排队处理，界面不再显示「干预」。
- **ACP 长任务不再固定 600 秒被掐**：单轮超时改成「无活动超时」——收到当前会话的进度、审批或桥接请求都会续期；同时保留 4 小时单轮硬上限兜底。模型发起的 `acp_run` 仍是总耗时硬掐，避免一次工具调用挂满窗口。
- **ACP 桥接的 `remote_bash` 支持长命令**：单次同步最多等 120 秒，超时后命令继续在后台跑并返回 `jobId`；模型可以用 `jobId` 加 `action="wait" | "status" | "cancel"` 接力取结果、查进度或中止，不再把同会话其它轻量 MCP 工具一起堵死。
- **工具卡片更准确**：按参数细化标签（如「读取文件」「列出目录」），ACP 工具不再被误标成 `acp_run`；列表里的超长参数会显示有界摘要，不再只剩一行截断；待发大图可以点开高分辨率预览。
- **移动端 ACP 输入栏单行显示**：320–414px 宽度下不再折成两行，发送与模型选择留在同一行。

## v0.40.15 — 2026-12-02

### 更新内容

- **Windows 上文件工具恢复可用**：`write` / `edit` / `read` / `send_file` 的路径包含判定统一走一份实现（8.3 短名、大小写折叠、`\\?\` 长路径前缀、符号链接），工作区里的文件不再被误判成「越界」而拒绝。
- **非 UTF-8 文本能读能改**：GBK / Big5 / Shift_JIS 等系统代码页的文件，`read` 显示正常文字，`edit` 按原编码写回，`grep` 的兜底路径同样能搜；以前整篇变成 U+FFFD。
- **带 BOM 的 UTF-16 文件正常**：`read` / `edit` 认字节序标记，`edit` 写回时保留 BOM。
- **Windows 上 `write` 会提示「大小写不同但其实是同一个文件」**：写 `A.txt` 落到已有的 `a.txt` 时，结果里带一条 `case_variant` 警告。macOS / Linux 不探测（每次写要列一次目录，大目录实测约 520ms，不值）。
- **Bot 工作区不再被当成密文目录**：数据目录下的 `bots/<id>/home` 里 `list_dir` 不再显示 `(empty)`，`grep` / `glob` 不再回 `permission_denied`；`secrets/` 与 `auth.<...>` 仍然受保护。
- **Windows 上的启停与升级**：`pi-bot start` / `stop` / `restart` / `upgrade` 有了真正的 Windows 实现（`taskkill` 停、脱钩拉起新实例、按 `/health` 的 uptime + pid + 锁文件四联确认「起来的是我刚拉的那个」）。

## v0.40.14 — 2026-12-02

### 更新内容

- **执行控制台改成完整会话时间线**：不再把首条指令单独抽成顶部大卡、也不再把后续纠偏画成「中途追加 / 纠偏指示」系统告警。委派方消息按用户侧气泡显示，执行者输出和工具调用按时间穿插。
- **复用分身会话时保留历史**：`continueId` 的上一轮对话留在当前对话上方，当前这一轮用「本轮开始」标记；长 Spec 折叠、工具/思考显示设置和「加载更早的步骤」保持。

## v0.40.13 — 2026-12-02

### 更新内容

- **设置 → 迁移：Bot 批量导出 / 导入**：一次勾选多只 Bot 打包成 zip，在另一台实例的同一页上传、预览、确认导入；设置、SOUL、记忆、技能、DM 主对话历史都能带过去，导入后可以继续对话。同名 Bot 自动改成 `-2` / `-3`，不覆盖原 Bot。
- **导入前自动备份、单只失败不连累其它**：提交前把 `bot.db` / `runtime.db` 备份到 `backups/import-<时间>/`；某只失败只清它自己新建的目录与会话，结果页给出 created / failed / skipped 与备份路径。
- **迁移包不含密钥与权限**：`security` / `approvalMode` / `plugins` / `defaultEnv` 用目标实例默认；技能里的 `.env` 与含密钥字段的 JSON 不打包；会话记录里的 `authorization` / `cookie` 等密钥键导出时移除并提示。
- **附件不随包迁移**：历史里只保留引用并计数，文件本身需要另行拷贝；包里指向本实例之外的链接（`javascript:` / `data:` / 外部地址）在导入时丢弃并在警告里计数，不会变成可点链接。

## v0.40.12 — 2026-12-02

### 更新内容

- **接入外部 ACP 智能体（Google Antigravity）**：设置 → ACP 智能体可以直接添加 `agy acp`，完成 Google 登录/授权；在聊天里直接与 ACP Bot 对话，或让平台 Bot 通过 `acp_list` / `acp_run` 把代码排查、重构和测试任务委派给外部智能体。
- **ACP Bot 成为一等公民**：可以拉私有分身、接定时任务、使用远程运行环境；支持模型/思考等级选择和用量额度查看。
- **新增安全边界**：`acp_run` 每次委派都要审批；ACP 工作目录不能是平台数据目录、`secrets/` 或其他 Bot 的私有目录；外部进程不再继承平台环境变量。
- **`remote_bash` 仍然可用，但不再旁路**：ACP 桥接的远程命令会走平台审批卡，批准后才执行，并写入审计日志。

## v0.40.11 — 2026-12-01

### 更新内容

- **设置 → 安全新增「访问密码」卡片**：未启用密码时可以直接设置；已经用文件保存密码时可以修改；密码来自环境变量时只读展示。设置或修改成功后回到登录页，所有设备需要用新密码重新登录。
- **新密码用 scrypt 哈希保存**：不再把明文写进 `auth.password`；旧明文密码继续可以登录，下次改密码时自动升级为哈希。
- **Agent 可以在聊天里分享工作区卡片**：改完代码后发一张卡片，显示实际工作的绝对路径和一句备注；可以一键在 VS Code 中打开（本机或远程机器），也可以只复制路径。路径可以在 Bot 私有目录之外。
- **卡片只展示、不泄露内容**：不贴代码、不做 git diff、目录内容不会进入模型上下文；卡片会算作未读，窄屏时可以复制路径。

## v0.40.10 — 2026-12-01

### 更新内容

- **「项目」改叫「工作区」**：每个 Bot 的工作区固定为自己的私有目录 `bots/<id>/home`；Bot 编辑里只读展示这个路径，工作台底部仍可一键在 VS Code 中打开。
- **不再把 Bot 挂到外部仓库**：设置里没有工作目录注册表，新建或编辑 Bot 时也不再填工作目录路径。远程运行环境不变，仍以环境默认目录为准。
- **旧的外部工作目录自动解绑**：升级后原先挂在外部仓库的 Bot 回到自己的私有工作区，外部仓库里的文件不会被移动、复制或删除；需要继续用那些仓库时，请把内容放进 Bot 自己的工作区。

## v0.40.9 — 2026-12-01

### 更新内容

- **关于页常驻展示完整版本历史**：打开「设置 → 关于」不再只有检测到新版本时才显示更新说明，而是直接加载并展示全部版本段落，可上下滚动查看旧版本。
- **有新版本时新说明排在最前**：跨多个版本升级会把待更新版本的说明按版本倒序合并到历史前面；新版本没写说明时保留历史并明确提示。
- 加载失败可以重试；读取的是本机 `CHANGELOG.md`，离线或非 Git 部署也能看历史。

## v0.40.8 — 2026-12-01

### 更新内容

- **设置弹窗点关闭恢复生效**：修复 v0.40.7 引入的「点右上角 X / 按 Esc 后弹窗不关」；同一套进出场逻辑的其它弹层在关闭时也不会再卡住。
- 关闭仍有约 130–150ms 的退场动画，动画结束后正常消失；系统开启「减少动态效果」时立即关闭。

## v0.40.7 — 2026-12-01

### 更新内容

- **全局对话框 / 抽屉 / 菜单 / 折叠面板补上进出场动效**：设置、任务详情、图片灯箱、命令面板、侧栏分组、工具步骤等打开和关闭不再硬切；关闭弹窗有约 130–150ms 的退场，点完关闭后内容短暂停留是正常现象。
- **居中弹窗不会被动画拉偏**：缩放入场改用独立的 `scale` / `translate` 属性，`-translate-x-1/2` 这类居中定位不再被覆盖。
- **减少动态效果可用**：系统开启「减少动态效果」时，进出场立即完成，不拖延迟；关闭中的遮罩不会拦截下一次点击。

## v0.40.6 — 2026-12-01

### 更新内容

- **聊天底部显示的是当前会话真正在用的模型**：以前读 Bot 默认模型，切换过模型或 Bot 没配模型时会显示错；现在优先显示会话自己的实际模型（含备用模型），其次才是 Bot 默认、全局默认。
- **切换模型会真的切当前会话**：在底部选模型 / 思考档，现在同时写当前会话与 Bot 默认；下一次回复就用新模型，不再出现「菜单显示新模型、实际跑旧模型」。会话侧切失败会当场提示并撤回选择，Bot 默认没保存也会单独提示。
- **切 Bot / 切会话不会串选择**：上一个窗口还没回执的模型选择或报错，不会跟到另一个窗口。

## v0.40.5 — 2026-11-30

### 更新内容

- **工具详情里的大参数更可信**：参数被截断时明确标注「以上仅为截断预览」，不再把截断值伪装成完整参数，也不提供复制；补拉失败会显示「参数暂不可用，可重试」，不会静默留一个空壳。实时运行中的大参数也能按需补全。
- **技能列表不再重复请求**：打开「可用技能」弹窗只自动拉取一次；刷新按钮仍可手动刷新；切换 Bot 时旧请求的迟到结果不会覆盖新 Bot 的目录。
- **定时任务详情的倒计时会自己走**：弹窗常开时，「下次触发」按分钟刷新；任务卡片的标题 / 内容区支持键盘打开详情；只有 cron 任务显示表达式与时区，间隔 / 一次性任务不再挂无意义的时区行。
- **用量筛选更顺**：只填结束日期时自动补出开始日期；手选最近 7 天会被识别成快捷窗口；首次打开会把服务端实际生效的日期回填到输入框；趋势图读数和无障碍标签统一按「可见序列」口径。

## v0.40.4 — 2026-11-30

### 更新内容

- **聊天里的工具调用现在能看到「输入」**：终端命令、远程机器与工作目录、写入文件路径、调用参数 JSON 都会显示在详情里；没有输出结果的工具也能展开看参数，不再只能看到一个空条目。参数特别大时首屏只给摘要，展开详情再按需读取全文。
- **工具详情面板与放大弹窗重做**：输入 / 输出分区、复制命令 / 复制参数 / 复制全文、自动换行开关、同组步骤上一步 / 下一步；浅色主题下不再出现黑底裸块。
- **工具详情的大参数补拉更稳**：展开详情时同一条步骤只请求一次；服务端返回只有正文、没有参数时不会反复请求。
- **工作台定时任务可点开只读详情**：卡片不再只能进编辑表单，点开就能看完整执行指令、计划、下次触发、送达方式和最近结果 / 错误。
- **当前 Bot 的可用技能可以一次看全**：新增技能全览弹窗，支持按名称 / 描述搜索、私有 / 共享筛选、展开看完整描述与目录路径，并提示提示词索引是否已超限降级。
- **移动端运行状态更紧凑**：缓存命中率、首字耗时、输出速度保持一排三项；窄容器自动改用「缓存 / 首字 / 速度」缩写，不再裁切。
- **设置新增「用量」页签**：按天查看 Token、调用次数、花费与缓存命中率，支持 7 / 14 / 30 天快捷窗口、自定义日期与 Bot 筛选；趋势图可在 Token / 调用 / 花费 / 命中率之间切换，数值支持 B/M 简写与完整千分位切换。
- **用量趋势图 Y 轴改为整数刻度**：调用次数 / Token 不再出现落在小数上的网格线，也不会出现标签与线错位（例如峰值 4 次时标签 0|2|3|5）。
- **运行状态里的压缩提示不再暴露内部枚举**：进行中只显示「上下文压缩进行中」，不再出现「触发原因: threshold」这类中英混排的内部值。

## v0.40.3 — 2026-11-30

### 更新内容

- **工作台新增「项目」区**：显示当前智能体在当前运行环境里的项目目录，点「在 VS Code 中打开」直接在你自己的 VS Code 里用 Remote-SSH 打开（本机和远程机器都支持）；手机 / 触摸屏显示「复制链接」，可以复制到电脑上打开。命令面板（Ctrl/Cmd+K）也有同一入口。
- **项目区路径来源不再误标**：工作区 id 失效、或挂载目录被删退回 Bot 主目录时，如实显示「Bot 主目录（未挂载工作目录）」，不再把 Bot 主目录说成项目目录。
- **切 Bot / 切会话时不再短暂显示上一台机器的目录**：新目录读回来之前，不会先露出上一台的路径。
- **命令面板在手机 / 窄屏上改为复制链接**：不再点一下报「已打开」却什么都没发生。

## v0.40.2 — 2026-11-30

### 更新内容

- **中文环境里 `pi-bot update` 的报错更准了**：远端分支被删、改名或打错时，不再误报成「网络不通 / 更新失败」，而是明确提示远端分支不存在。英文环境行为不变。
- **聊天里的 @Bot 胶囊更易读**：文字颜色从品牌色改为正文主色；「锐利石墨」浅色下对比度从 4.16:1 提升到正文级，其他主题同步受益。

## v0.40.1 — 2026-11-30

### 更新内容

- **「锐利石墨」换成 GitHub Primer 浅 / 深色板**：浅色下侧栏 `#f6f8fa`、主表面纯白、画布 `#f0f3f6`、用户气泡冰蓝、点睛改为 GitHub 钴蓝；深色下是 `#0d1117` 一整套；仍然保留 2 / 4 / 6 / 8 / 10px 的锐利圆角。
- **开关、勾选框、主按钮统一跟随主题**：以前同一页里有的开关是翡翠绿、有的是浏览器默认蓝，勾选框也不跟随主题；现在统一消费品牌色，四套预设的浅色与深色一致。
- **原生表单控件（checkbox / radio）的选中色跟随主题**：不再出现浏览器蓝。
- **@Bot 胶囊、Logo、代码块底色、凭据卡片等非状态元素接入主题变量**：换主题后不再残留固定绿 / 蓝；成功、错误、警告、在线状态这些语义色保持不变。

## v0.40.0 — 2026-11-30

### 更新内容

- **四套主题预设全部重做**：暖调纸墨（默认，暖纸底 + 墨绿强调）、锐利石墨（去掉蓝调的真灰阶、更锐的边与角）、深海蔚蓝（天空冰蓝 / 深海军蓝）、暮光紫韵（淡紫雾 / 黑曜紫，替换原来的松烟鼠尾）。每套预设现在有自己的画布、侧栏、卡片、代码块底色和圆角档位（石墨 2–10px 最锐，蔚蓝 8–24px 最圆），浅色预设下的代码块统一为深色主题。
- **主题选择器重做**：设置 → 通用 → 主题风格改成双栏迷你工作区色卡，直接预览画布、侧栏、卡片、用户气泡、代码块、强调色与实际圆角。
- **侧栏拖拽提示更清楚**：可拖拽的 Bot 行和分组左侧加了把手；落点线加粗到 3px 并带「第 N 位 / 移至第 N 位」徽标；拖到分组显示「移入此组」，拖到折叠分组区分「放入末尾 / 悬停展开」，拖到「全部智能体」显示「移出分组」；拖进置顶 / 已隐藏等不可放置区域会显示琥珀色提示；跟随浮层改成双行并按有效 / 禁放 / 取消配色，宽屏停靠在侧栏外侧，窄屏不再遮住落点线。
- **拖拽高亮真正看得见了**：以前目标区域的品牌色被二次稀释到 3% 左右，现在按设计值渲染（浅色 11%、深色 15%），并带 2px 外环。
- 拖拽逻辑本身不变：5px 起拖、`Esc` 取消、`Alt+↑/↓` 键盘调序、折叠组悬停展开都保持原样。

## v0.39.0 — 2026-11-29

### 更新内容

- **四套主题预设**：设置 → 通用 → 主题风格（或在 `Cmd+K` 里搜「主题风格」）可切换 暖调纸墨（默认）/ 极简冷灰 / 深海靛蓝 / 松烟鼠尾，每套都含浅色与深色；选择会记住、跨标签页同步，刷新首屏不再闪白。
- **默认主题补齐 WCAG AA**：主按钮绿加深（白字对比 3.77:1 → 5.48:1）、危险按钮统一玫红（4.70:1）、浅色辅助文字加深、深色模式次要文字调整、Tooltip 与滚动条收进同一套语义变量。
- **「正在同步新消息…」搬到顶栏**：紧跟当前 Bot 名字右侧，不再占消息区高度、不再顶动消息列表；同步失败改为顶栏下方全宽细条 +「重试」，窄屏也完整可见。
- **侧栏 Bot 与分组支持拖拽排序**：上下拖动调序、拖进/拖出分组、拖到折叠分组标题上松手即放入、悬停约 400ms 自动展开；置顶区与普通区互相隔离；支持 `Esc` 取消、拖到边缘自动滚动、`Alt+↑/↓` 键盘调序并保持焦点。
- **约 72 处「本该有底色却透明」的界面修好了**：聊天顶栏、侧栏底部、设置页底部、输入框置灰按钮等处的半透明背景/边框/文字，以前被构建工具静默丢弃，现在按设计值渲染。

## v0.38.21 — 2026-11-29

### 更新内容

- **更新说明按 Markdown 显示**：关于页的更新说明不再把 `##`、`###`、`**粗体**` 当纯文本贴出来。版本号是标题，「用户可见 / 升级须知 / 内部」是小标题，条目是列表，粗体按粗体显示。没有更新说明时仍是「该版本没有更新说明」。
- **「检查更新」按钮不再折行**：窄宽度下按钮以前会被挤成「检查更」一行、「新」一行。现在按钮保持一行，说明文字自己换行。

## v0.38.20 — 2026-11-29

### 更新内容

- **慢网络下先看到旧消息时，会告诉你「正在同步新消息…」**：打开会话时如果本机缓存能立刻上屏，你会先看到缓存里的记录、新消息在后台补拉；以前补拉慢的时候完全没提示，看起来就像「新消息没来」。现在补拉超过 300 毫秒还没完成，消息区上方（不遮消息、不挡输入框）会出现一行「正在同步新消息…」，补完自动消失；快于 300 毫秒的同步不会闪一下。本机没有缓存时仍是原来的整屏加载。

### 修复

- **后台补拉失败不再把整屏换成错误页**：屏幕上已经有旧消息时，如果这次同步失败，现在只在同一位置显示「没能同步到最新消息」，旁边给「重试」按钮，已经画出来的记录原样留着，点一下原地重试即可。
- **加载中途切会话不再卡在骨架屏**：切 Bot / 会话时如果本地缓存已经作废，这次加载会走完整拉取，不会停在骨架屏上不动。
- **迟到的结果不会串到别的会话**：加载没结束就切到另一个 Bot（或退到登录页）时，上一个会话迟到的成功 / 失败结果会被丢掉，不会把旧会话的消息画到新会话上。

## v0.38.19 — 2026-11-29

### 更新内容

- **任务与分身列表大幅瘦身**：看板任务（`/api/tasks`）与分身列表（`/api/subagents`）以及实时推送不再附带整段 `spec` 与 `result` 正文，仅在打开具体执行详情弹窗时按需加载执行结论，大幅降低弱网切 Bot 与冷启动带宽占用；折叠的分身栏会避让聊天首屏并对并发拉取去重。
- **手机选完图片立刻能看到它**：以前在手机上点「+」选一张相册照片，输入框要等几秒到十几秒才有反应（缩略图是压缩完成之后才出现的），现在选完**立刻**出缩略图并盖上「处理中」角标，压缩在后台做完后原地变成可发送状态，不再有「点了没反应」的空白期。
- **处理中会明确告诉你还要等**：图片还在压缩时，发送按钮置灰显示「处理中…」（回车发送也会提示「图片还在处理，请稍候再发送。」），不会再出现「点了没反应」。
- **手机上的压缩快了一截**：同一张照片只解码、缩放一次就编码出所有候选格式（以前每个候选都重画一遍原图）；解不动的图不再卡死，超过 9 秒会停下、把那张图摘出待发列表并提示可以重试（详见下面两条）。
- **一次选 9 个文件、其中 1 个不合规时，合法的 8 个都会留下**（以前坏文件会占掉一个名额）。
- **任务 / 分身卡片不再背着整张原图**：卡片缩略图改用 512px 小图，原图位图当场回收 —— 一次贴 8 张大图时卡片驻留的内存从约 197MB 降到 11MB，长会话不再越用越卡，低内存手机也不会因为一张缩略图被浏览器回收页面。
- **图片解码超时会说清是「解码超时」，并且能原地重试**：以前解不动的图被误报成「超过 3.4MB，请缩小后再发」（原因和提示对不上），只能删掉重选；现在提示「图片解码超时，请重试或换一张。」并给「重试解码」按钮，点一下原地再来一遍（后台会先换一个解码器重试，总等待时间不变）。
- **坏图不再占住输入框**：解码超时或失败的图片会自己从待发列表摘掉、立刻放开发送闸门，不会让一张坏图把「处理中」锁满 9 秒。

## v0.38.18 — 2026-11-28

### 更新内容

- **聊天打开快了很多**：主窗口只先加载当前话题最近约 100 条消息，往上翻（或点顶部「加载更早的消息」）再按话题继续加载，到本段对话开头会提示「没有更早的消息了」，不会翻进上一段已重置的话题。真实数据实测首屏响应体从 943KB 降到 99KB（最重的会话 1412 条），打开到可见从 1302ms 降到 526ms，慢网络（slow4g）下从 12448ms 降到 8363ms。
- **断线重连变成增量补**：网络抖动或服务重启后只补断线期间的新消息，不再整屏重拉（实测从 241KB 降到 1KB 量级）。
- **长回复的过程不再拖慢整屏**：思考过程、工具输出、压缩摘要的正文都改成展开时才加载，列表里只显示字数；点开才拉正文，加载失败可以直接点「重试」。
- **修了一个历史记录断层**：很长的话题往上翻时，「上下文被压缩」的分隔提示以前会永久消失，现在会正常出现（真实数据 6 个会话共 12 条验证）。
- **执行控制台里展开思考不再 404**。
- **输入框上方那条「待你选择」提示条去掉了**：决策卡只在聊天流里展示和作答，单选 / 多选 / 多题 / 自定义作答全部保留，不再在输入框上方重复一遍。
- **贴图 / 附件请求变省**：图片带上 ETag，没变过的图不再重复下载。

## v0.38.17 — 2026-11-28

### 更新内容

- **关于页和命令行升级，默认只跟已发布的版本**：检查更新、一键升级和 `pi-bot upgrade` 会快进到最新的稳定发版（例如 v0.38.16），不再默认把 master 上还没发版的提交拉下来。已经比最新发版多几个本地/未发布提交时，会提示「已是最新发版（当前还含未发布提交）」，不会当成又发现了一个同号新版本，也不会回退。
- **更新前能先看到正式说明**：有更新时，关于页和 `pi-bot upgrade` 会按版本区间原样展示目标发版 `CHANGELOG` 里的对应段落。点「立即更新」或运行升级命令即开始，不再先弹确认框。
- **想跟踪未发布的 master 仍然可以**：在关于页的「高级选项」里，或使用 `pi-bot upgrade --target master` / `--branch`。文案会写明这些是尚未发版的提交，版本号可能还没变。HEAD 已经在 master 尖时不会再提供这个选项。
- **供应商配额 / 限流 / 鉴权出错的任务，额度恢复后可以在卡片上点「重试」**：以前这类失败（`failure_reason='provider_error'`）卡片上没有任何入口，额度几小时后重置了，那条旧工单仍然只能重派 —— 上一轮的会话上下文与收尾全部作废。现在同一个按钮按原因分两种文案：撞工具轮次上限仍是「继续交代」，供应商报错是「重试」，进度写「重试中（第 N 轮）」；两种都从**原任务会话**接着跑，不新建任务、不换会话、失败原文照旧保留。额度没恢复时点「重试」会再失败一次，这是有意的（不做自动重试、不睡到额度重置）。
- **重试没开起来时原因不再被改写**：任务会话不在或正忙导致这一轮没起来，卡片回到原来的失败原因（不再一律写成「已达工具轮次上限」），可以再点一次。
- **「执行方已删除 / 任务过期」的失败卡不再挂着「重试」**：这三条对账分支以前会把旧的失败原因原样带回去，卡片上留一个按下去也没用的入口；现在显式清空原因。

## v0.38.16 — 2026-11-27

### 更新内容

- **大文件可以直接传了，还能看进度**：选完文件就开始传到服务端的暂存区，界面上有每个文件的百分比、失败能重试、移除会立刻清理服务端暂存；点发送时才把这些文件正式收进会话。上传中断（切后台、刷新）不会留下半截文件——服务端 2 小时内自动清掉。
- **单文件上限提到 500MB，单次发送最多 1GB**：总存储配额默认从 2GB 提到 10GB。
- **图片长边默认压到 1568px**（原图可以到 20MB）：这是主流视觉模型的推荐尺寸，2x retina 截图不受影响。**代价是 1920 宽以上的动图现在会被拒**（以前 2000px 能发），屏幕录制类动图需要先裁剪。
- **上传中的附件不能急着发**：会提示「附件仍在上传中，请稍候再发送」。

## v0.38.15 — 2026-11-27

### 更新内容

- **审批挂起后，模型不会再一边等一边继续干活**：以前同一轮里既有放行工具又有要审批的工具时，模型拿到放行结果常常不停，一边挂着审批一边继续跑几十轮、不断弹新卡。现在这一轮就地停下，等你决定；批准/拒绝后继续，任务照常跑完。
- **批准后立刻生效**：以前审批结果要等整轮跑完才注入，界面上看到「已批准（排队中）」却迟迟不动。现在活跃轮次里会在下一个工具边界立即生效。
- **待处理队列不再出现内部提示**：以前队列里会冒出一串「用户已批准/拒绝工具调用审批…（排队中）」的原始指令文本，那是平台内部恢复用的，不该给用户看。现在隐藏，实际投递不受影响。
- **任务会话和分身会话里不能叫别人帮忙了**：被派去执行任务的 Bot，不能再往下派单、开分身或给其他 Bot 传话——这是用户拍板的一刀切规则，避免无限套娃和失控的副作用。需要你决定或汇报进度时，它会用 `report_to_user` 把信息推给你。

## v0.38.14 — 2026-11-27

### 更新内容

- **弹了卡之后，你排队的消息不会被抢跑了**：正在干活时你先发一条消息排队，紧接着界面弹出决定卡或凭据输入框——以前排队的消息会被立刻接走开工，你随后提交的卡片答案只能排在那条消息后面，前端「待处理队列」也会莫名消失。现在会等你答完卡再处理队列，答案永远优先于排队的对话。
- **凭据卡 / 审批卡挂着时，你照常发消息**：以前卡片一挂起，新消息会被一起挡住（凭据卡没有「过期」概念，等于主对话失联）。现在只有决定卡会拦住队列（它本来就能被文字回复关掉），凭据和审批卡不再阻挡新消息，它们的答案会排在新消息之后。
- **挂起期间界面会说明**：侧栏显示「等待你的答复」而不是一直转圈，时间线不再出现空的流式气泡，停止按钮也收起来了（以前点一下就会中断，把「答案优先」自己拆掉）。
- **卡挂太久会自动放行**：15 分钟没处理，队列恢复运行——但这**不等于替你答应**，凭据和审批仍然是待处理状态，不会被当成已授权。
- **发送不再因为后台出错而报失败**：以前排序/关闭卡片时出错，消息其实已经写进去了却返回失败，你重发就变成两条；现在发送照常成功，只记一条警告。

## v0.38.13 — 2026-11-27

### 更新内容

- **任务卡片显示时间**：聊天时间线的工作卡和执行详情头现在会显示「已进行 8 分钟」「已等待 3 分钟」，结束后显示「耗时 12 分钟 · 今天 14:32」；不满一分钟说「不到 1 分钟」，跨天任务显示「1 天」而不是堆分钟数。没有任何可靠起点的卡不显示时间，不会写「0 分钟」。
- **「继续交代」没开起来的任务，耗时不再显示成 0**：以前点继续但这一轮没真正跑起来、回退成失败后，卡片耗时会被算成本轮起点到现在（≈0）；现在回到「创建到结束」的整段。

## v0.38.12 — 2026-11-26

### 更新内容

- **启动不再卡在索引重建上**：以前重建召回索引跑在端口监听之前，会话多时要几十秒到两分钟（实测 200 个会话的库：就绪到可访问 28.3 秒、冷库首次可用 124.6 秒），升级探活因此超时并自动回滚。现在重建挪到监听之后在后台跑，**就绪到可访问 8 毫秒、冷库首次可用 3.6 秒**。
- **索引改为增量**：每个会话记住「已经索引到哪一条」，二次启动只需 81 毫秒（200 个会话全部跳过），不再每次全量重扫。
- **升级探活可以自己调**：`pi-bot upgrade --probe-timeout 180`（支持 `180` / `180s` / `180000ms`，范围 1–3600 秒），也可用环境变量 `PI_BOT_UPGRADE_PROBE_TIMEOUT`；优先级是命令行 > 环境变量 > 默认 5 分钟，环境变量写错只告警不会让升级失败。
- **短消息能被搜到了**：「好」「收到」这类一两个字的消息之前在索引里被跳过，现在正常入索引并可召回。
- **停止服务不再卡两分钟**：索引队列加了上限（超限丢最旧的并计数告警），停止时刷盘有 10 秒预算，超时保留进度下次启动继续，不会丢数据。

## v0.38.11 — 2026-11-26

### 更新内容

- **升级不再因为启动慢而假失败**：启动时要重建召回索引（跑在端口监听之前），存量会话多时可能耗时一分钟以上；原来的探活窗口是 90 秒，正好卡在边界，表现为「探活失败 → 自动回滚」。现在放宽到 **5 分钟**。

## v0.38.10 — 2026-11-25

### 更新内容

- **「向用户汇报」的进展正文会正常显示格式了**：以前粗体、行内代码这些标记原样露出来（满屏星号），现在按 markdown 渲染。工作卡里的阶段正文和折叠时显示的「最新一条」一并生效。流式写到一半的半截语法按字面量显示，不吞字；模型输出里的 HTML 标签只作文本呈现。
- **代码块不再双层边框**：以前一个代码块被画了三圈框、中间还夹着一道缝，现在只剩最外层一圈。行内代码不受影响。
- **放弃或送达之后仍在排队的旧副本，清理记录会保留到真正撤回成功**：以前一旦判定失败就把待清理的副本 ID 一起清掉，之后那条副本照常送出，同一份回执进两次会话。
- **撤回不掉的副本会在超时后告警并停止反复重试**：不会再每次启动都重来一遍。补回会话引用后下次启动会继续清理。
- **提交早就不存在的回执不再被当成「撤回失败」**：以前会永久保留记录、每次启动重试。
- **数据损坏不再让整行回执永久卡住**：以前收窗那一步遇到损坏的副本记录会抛错，该行永远写不出「没能送到」也退不出扫描。

## v0.38.9 — 2026-11-25

### 更新内容

- **停止后又重启，任务回执不再被误判成「没能送到」**：以前巡检看到「还在排队」就把「用户按过停止」的记录清掉，真正的撤回还没做完时进程一旦重启，就会超时判死。现在撤回意图会保留到真正兑现为止。
- **原件已送达时，多余副本会被作废**：以前启动对账确认原请求送达就直接收工，队列里那条旧副本之后照常送出，同一份回执进两次会话。现在确认送达后会把多余副本一并撤掉。
- **撤回副本失败会真的重试**：以前账本先把副本记号清掉，下次启动没有依据再试，但日志仍写着会重试。现在只清理成功才收缩记录。
- **目标会话已不存在时，回执不再永久卡在排队**：这类回执以前被判死条件拦住、标记又没人清，于是每 60 秒重扫一次、永远不动。现在直接结算并写一条「没能送到」，不再反复扫描。
- **观察窗口到点前会做最后一次确认**：回执恰好在最后一拍之后、窗口关闭之前送达的话，以前仍会报「没能送到」并永久停在失败态，现在会当场改判为已送达（这条只在 v0.38.8 之后的代码里）。

## v0.38.8 — 2026-11-25

### 更新内容

- **「展示工具调用」默认开启**：从没动过这个设置的人，升级后工作台「运行状态」里就能看到「系统提示词」和「本轮提示词」两块（可展开看全文、可复制），聊天里也会显示工具执行过程。显式关过的、或把某个 Bot 设成「隐藏」的，保持原样不受影响。
- **工作台卡片时间不再永远「刚刚」**：「后台分身」和协作任务卡片原来显示的是最后更新时间，分身一直在跑就一直刷成「刚刚」。现在改成具体时间——排队中/执行中显示开工时间，已归档显示完成时间（今天显示 `11:19`，更早显示 `11月24日 18:32`）。聊天消息时间线的「刚刚」不变。

## v0.38.7 — 2026-11-25

### 更新内容

- **任务回执换了一套投递账本**：以前同一个逻辑回执的状态散在好几条工作记录里，容易出现重复、遗漏、自相矛盾。现在统一成「一份回执一行 + 关联成员」，这三类问题在结构上不再可能。
- **回执积压再多也不会卡住巡检**：以前共享证据查询给每个回执绑两个参数，超过 16383 条就撞上 SQLite 参数上限，整轮巡检直接失败。现在分页扫描、分块查询。
- **一条坏记录不再堵死全部投递**：扫描时单条读取失败只记日志继续处理，之前最老那条一旦持续报错，后面所有回执永远投不出去，而且不报错。
- **「没能送到」的提示可能晚 10 分钟**：改成只在确认不可能再落地时才提示，避免它和真实送达的回执同时出现。
- **升级首启更稳**：迁移老数据时单行异常不再导致服务起不来；迁移前自动备份数据库，迁移失败下次启动重试。
- **停止与恢复不再丢回执**：撤回意图会先落库，巡检判死时校验，恢复中不再误判。

## v0.38.6 — 2026-11-24

### 更新内容

- **回执重试不会因为中途中断而丢失**：一批任务回执在「已经认领重试、但还没交出去」时若被打断（进程重启、任务被取消），下一轮巡检以前会改用另一个成员的原 ID 重交，导致这次重试根本没入队。现在会沿用已经认领的那个 ID 补交。
- **升级上来的旧批次不再误报失败**：从旧版本升级时，若批次里某个成员已经被标记送达、还持有共享的副本证据，巡检以前会把这些证据滤掉，然后对剩下的成员报「没能送到」。现在整批结算前会保留这些证据。
- **重新入队的回执不会被清理撤掉**：巡检先判定放弃、恢复入队随后登记的情况下，清理以前用的是异步操作前的旧快照，会把刚登记的新副本撤掉。现在放弃、清理、恢复共用一致的状态，并且用实际队列 ID 区分副本。

## v0.38.5 — 2026-11-24

### 更新内容

- **一批任务回执里有一条送到了，整批就不会被误报失败**：多个任务共用一个投递批次时，只要其中任一条真的进了会话，整批都算送达。以前会出现「已经看到某条任务结果了，却又收到一条说这批回执没能送到」。
- **重新入队的回执不会被巡检抢先撤掉**：点了停止再恢复的回执，如果正好赶上后台巡检，以前可能被按旧状态判死并清出队列。现在放弃与清理都基于最新状态，还在排队的一律不动。

## v0.38.4 — 2026-11-24

### 更新内容

- **旧执行卡不再显示别人的数字**：v0.38.3 加的上下文用量，在共享会话里有多个话题/多轮执行时，旧的分身卡（那一轮没有用量快照）会显示后续轮次的用量、模型和思考等级。现在终态卡片只认自己那一轮的数据，没有就不显示——不会给你一个错的数。窗口大小同理：不会拿新轮的窗口去配旧轮的用量。
- **停止后再恢复的回执不会丢**：点停止会撤掉正在排队的回执。之后再恢复入队的那条，以前拿不到可追踪的标识，巡检会认定「这条回执死了」，把它标成投递失败并清出队列——而它其实还能送达。现在恢复入队的副本与原始回执同源记账，只要还在排队就不会被判死。
- **任务书只给相关的人看**：`get_task` 返回的任务说明（裁剪到 2000 字）以前任何 Bot 都能读到，现在只有派单方、执行方和用户自己的主对话能看到；其他会话里整段隐去。

## v0.38.3 — 2026-11-24

### 更新内容

- **回执不再误报「没能送到」**：之前如果 Bot 正在跑一轮时分身完成，回执会先排队；排队中的回执被误判成「投递失败」，15 分钟后提示「回执没能送到」，而它其实稍后就正常送达了。现在排队中的回执只等、不判死。
- **已经误报的会自动纠正**：如果某条回执被判「没能送到」之后真的送到了，系统会把它改回已送达，不会再出现「一条说没送到、一条说完成了」并存。升级后第一次巡检扫描（约 30 秒内）就会纠正历史遗留状态。
- **界面不再显示「收到 <自己> 的消息」**：分身回执原来会渲染成「收到某某的消息」——而那个「某某」就是 Bot 自己。现在显示为分身完成通知，也不会再挂着一个不存在的「（排队中）」。
- **放弃投递时清掉队列副本**：「没能送到」的提示与仍在排队的副本不会再同时出现。
- **任务和分身显示用了多少上下文**：跨 Bot 任务与分身在执行控制台的头部、右侧检查器卡片、主对话的时间线工作卡上，都会显示所用模型、思考等级和上下文用量（如 `12.3k/200k`）。任务刚开始时只有模型和思考等级，跑起来之后用量会实时刷新。
- **主对话的任务卡带上背景了**：收到派单或交付时，会话里会多一条极简的背景记录（任务 ID、标题、对方是谁），只是让 Bot 知道有这么件事，不会主动去读详情、不改卡片外观、也不算未读。`get_task` 现在能取到任务书的裁剪版本（超过 2000 字符截断），执行方还能拿到自己那次执行的会话 id。

## v0.38.2 — 2026-11-23

### 更新内容

- **自己改过的模型名称和上下文窗口不会被清掉**：v0.38.1 的模型目录整理会删掉「空壳条目」。如果你只是改过某个模型的显示名或上下文窗口大小，这些字段本来就存在于空壳条目里，无法与系统写入的值区分，条目会被当成没动过而删除，启动时静默写盘。现在会记录写入时的原始值做比对，改过的条目一律保留，只补上缺失的能力信息。
- **ChatGPT 订阅的模型不再短暂消失**：v0.38.1 的目录整理完成后会重建运行时，但重建只换了配置那一侧，把订阅侧的目录也一起清空了，订阅分组会变空直到下次手动同步。现在重建会复用已有的订阅连接，中间没有空窗。
- 模型目录整理的口径相应收紧：只有**本版本自己写入且未被你改动过**的条目才会被厂商目录接管；没有原始记录可比的存量条目一律只补能力、不删除。

## v0.38.1 — 2026-11-23

### 更新内容

- **API 渠道的思考深度回来了**：`gpt-6.2-astra` / `gpt-6.2-sol` 这类模型在「模型与思考深度」里重新可以展开选档位。原因是刷新模型目录时会给新发现的模型写一条只有 ID 的条目，把厂商目录里的能力声明整条覆盖成「不支持推理」；现在目录说了算，不再写这种空壳条目。
- **同一个模型不会再被当成两个**：目录里已有的模型不会因为「刷新」被重复登记成一条无能力的记录。
- **工单控制台不再串话题**：共享会话里重置分隔线滚出屏幕后，开新话题不会再合并上一个话题的轨迹和翻页游标；迟到的旧轮询响应会被丢弃，不会把界面改回旧状态。
- **回收站不再把半成品恢复成附件**：投递中途没写完的文件被清进回收站后，恢复动作会被明确拒绝（界面按钮直接禁用），不会变成一个能下载、还占配额的正式附件。正常过期附件的恢复行为不变。

## v0.38.0 — 2026-11-23

### 更新内容

- **过程组显示耗时**：工具调用折叠成一组时，右侧会显示这一组实际花了多久（并行步骤按并集算，不会因为同时跑就翻倍）；单步也显示。没有耗时数据的老记录不显示，不会出现 `0ms` 或 `NaN`。
- **聊天时间戳自动跨分**：不用刷新页面，「刚刚」到「今天 HH:mm」的切换会自己发生，一条消息只重绘自己的时间戳。
- **大附件投递更可靠**：Bot 发大文件时先进暂存区、写完再原子发布，不会再出现「卡片说成功了、点下载是坏的」；进程被杀留下的半成品 24 小时后自动进回收站。
- **跟进提醒不会被误取消**：启动对账会分页扫完所有待触发的提醒（以前只取 500 条，多的会被当成不存在而取消）。
- **未读不再提前清**：会话正文还没加载完时，不会按服务端最新序号把未读标成已读，红点该亮的还是亮着。
- **执行弹窗三处修正**：后端没给执行目标时不再把轨迹里别的指令当成目标；共享会话切到新话题后不会串进旧话题的轨迹和历史；首屏没有可见步骤时也能继续往上翻。
- **定时任务执行记录在手机上改单栏**：不再横向挤成一团，点进去是详情、返回是列表。

## v0.37.1 — 2026-11-22

### 更新内容

- **执行目标不再跑到一半变空**：分身与工单的执行弹窗顶部「执行目标（Spec）」，现在恒定显示这条执行**收到的第一条指令**，不再因为执行记录变多而被挤出窗口。
- **执行轨迹能往回翻**：弹窗顶部新增「加载更早的步骤」，可以一直翻到这条执行的第一条记录；以前只看得到最后 200 条。刷新时已经翻出来的历史不会被冲掉，滚动位置也保持。
- **翻页不会串台**：往上翻不会越过上一个话题，也不会把别的任务的目标显示成这条任务的。
- **全新安装的默认 Bot 变成「Pi Bot」**：首启播种的是一个通用助理（id 为 `pi-bot`，不带额外的能力/安全/思考深度限制），不再预置一堆模板。已有实例不受影响。

## v0.37.0 — 2026-11-22

### 更新内容

- **Bot 可以发视频了**：`send_file` 支持 mp4 / m4v / mov / webm / mkv / ogv / avi，聊天里直接播放，也能在预览弹窗里播。文件类型按魔数校验，改扩展名骗不过去。
- **单个附件上限可调**：设置 → 数据里新增「Bot 单个附件大小上限（MB）」，默认 1024（1 GB），范围 1–102400。原来的固定 30 MB 收紧了图片和文档的投递空间，现在放开了。
- **Markdown 文件能渲染预览**：预览弹窗里 Markdown 按 GFM 渲染（表格、代码高亮），顶部可以切「预览 / 源码」两栏。HTML/SVG 仍是沙盒隔离渲染。
- **跟进提醒看得见了**：右侧栏和聊天区新增跟进提醒面板，能看到自己设了哪些待触发的提醒，也能在这里取消。以前这些提醒只存在于后台，看不见也取消不掉。
- **睡着的提醒不再挡升级**：还没到点的跟进提醒和定时闹钟一样，重启后会自动恢复，所以不再被当成「在途工作」拒绝升级。

## v0.36.1 — 2026-11-22

### 更新内容

- **手机上能看清附件文件名了**：Bot 投递的文件卡在窄屏上，下载、预览、删除三个动作只显示图标，文件名宽度从约 79px 增加到约 138px，`PLAYBOOK.md` 这类名字不再被截成「PLA…」。点击区仍是 44px，桌面端的文字标签与间距完全没变。

## v0.36.0 — 2026-11-21

### 更新内容

- **接着上次读到的地方看**：打开会话时自动跳到上次读到的位置，未读内容前面画一条分割线；点侧栏或底部胶囊能直接落到第一条未读。
- **未读更准了**：只把你真正需要看的算作未读——有正文的回复、同伴消息、定时汇报、Bot 主动发的文件、凭据请求、扩展交互卡；工具调用、纯思考、任务卡、压缩摘要都不再刷红点。
- **多端不会互相吞未读**：页面退到后台、窗口失焦、挂机闲置、或者你在往上翻历史时，已读位置不再自动推到最新，另一台设备上该看的仍会亮。
- **密码输入卡和提问卡重做视觉**：层级、留白和排版重点都调整了，长选项和长密码提示更好读。

## v0.35.1 — 2026-11-20

### 更新内容

- **凭据输入框统一加固**：对话里向你要密码的卡、Bot 凭据、扩展的 secret 字段、Provider 授权密码、API Key 全部改用同一个输入组件，不再被浏览器自动填充、也不会被密码管理器收进库。Firefox 不支持打码样式时自动退回密码框。
- **MCP 服务可以单独启停**：设置 → MCP 里每个服务多了一个开关，停用后进程真的退出、工具从模型手里收回、提示词同步更新，不用再改配置重启。连点或双窗口同时操作不会起两个进程。
- **附件卡更好读**：浅色主题下「下载」按钮的文字对比度从 3.3:1 提到 4.8:1，删除按钮点击区加大到 44px，键盘焦点环更明显。
- **扩展的运行日志会自己刷新**：设置 → 功能扩展里展开日志面板，每 4 秒自动更新一次，收起即停。
- **斜杠菜单里的扩展命令先填进输入框**：以前点完直接把展开后的正文发出去，现在先填进输入框让你看一眼、改一改再发。

## v0.35.0 — 2026-11-19

### 更新内容

- **功能扩展（Feature Extensions）**：设置页新增「功能扩展」页签，可以启用、配置、查看日志、回滚和卸载扩展，也能用 zip 或 Git 地址导入。扩展运行在独立子进程里，可以给 Bot 增加工具、在消息底部渲染指标和交互卡、在右侧检查器里放自定义画布，以及在命令面板和 `/` 菜单里增加命令。
- **内置 `perf-metrics` 扩展**：工作台的「缓存命中率 / 首字耗时 / 输出速度」三张卡改为由内置扩展提供，内容与位置不变。
- **Bot 投递的附件卡片更好认**：左侧加了主题色强调条、下载/预览/删除改为常驻内嵌按钮，长文件名会省略而不是撑破卡片。
- **插件命令可以带模板**：`/` 菜单里的扩展命令支持把参数展开进提示词，也支持直接触发后端动作。

## v0.34.2 — 2026-11-19

### 更新内容

- **下载附件时保留原始文件名**：以前下载下来是哈希名，现在用上传时的文件名；中文、空格、括号都能正常显示，同名冲突按 `name (1).ext` 递增。带 `?filename=` 的链接可以指定展示名，扩展名必须一致。
- **Bot 可以标「喜爱」防误删**：侧栏右键菜单里点心形，开启后删除按钮置灰，HTTP 与平台工具删除都会在动手前拒绝（409「取消喜爱后可删除」）。不影响编辑、移动、导出和克隆，克隆不继承喜爱。
- **工具调用没有输出时不再出现空的黑色详情块**：以前被中断或超时的调用也能点「详情」，展开只剩一个空黑条；现在只有真能显示内容时才给入口。

## v0.34.1 — 2026-11-19

### 更新内容

- **Google 账号的 MCP OAuth 授权能自动续期了**：授权链接会带 `access_type=offline` 和 `prompt=consent`，Google 会发 refresh token，令牌到期后自动续，不再每小时重新登录一次。

## v0.34.0 — 2026-11-19

### 更新内容

- **聊天流式输出更轻**：流式 token 累积时不再整段消息列表重渲染，长会话里打字、上滚更跟手；引用某条消息、切换会话的行为不变。
- **断线重连不再整段重拉**：SSE 重连从上次收到的位置增量续传，短时断网后消息不重复也不丢；网络恢复慢时仍会自动回退到全量快照。
- **MCP 设置页不再回显明文密钥**：`headers` / `env` / `args` / `url` / `oauth.clientSecret` 里的明文值显示为 `__MCP_MASKED_SECRET__`，`${变量名}` 占位照常可见；编辑时原样提交即保留旧值，**主动清空 Client Secret 输入框并提交 = 清除**已保存的 secret（以前留空表示保持不变）。
- **系统事件的来源更明确**：定时任务结果、任务回执、跟进提醒、Webhook 这些自动投递的内容，模型不再当成「用户说的」来复述。

## v0.33.0 — 2026-11-19

### 更新内容

- **可以回复某一条 Bot 消息了**：对着同一个 Bot 的多条回复逐条追问，不用再复制原文或说「上面那条」。已发送的引用可以点击定位、原文不在当前窗口时自动去历史里找；取消回复会保留你的草稿。
- **`/skill:<name>` 斜杠命令**：输入 `/skill:` 自动列出当前 Bot 可用的技能（私有、实例共享、agents、内置），支持前缀过滤和键盘上下选择。发送后技能正文作为一段受控引用交给模型，聊天记录里仍保留你打的原话。
- **MCP 凭据变量与 OAuth 登录**：MCP 配置的 `headers` / `env` / `args` / `url` / `oauth.clientSecret` 可以写 `${变量名}` 占位，真实值存在独立的 MCP 凭据库里——Bot 的文件工具读不到、`send_file` 拒收、bash 输出自动脱敏。远程 HTTP MCP 服务支持 OAuth 授权与自动续期，令牌临近过期或收到 401 时自动刷新。
- **系统通知不再变成空的「协作任务」横幅**：备用模型切换、取消回执、打断撤回、webhook 事件、跟进提醒这些系统便签，以前显示成一个可点击的空「协作任务」药丸，点进去是「等待执行启动」；现在直接显示正文。
- 设置页的 MCP 服务列表更紧凑，一屏能看更多；模型选择与预览统一按最新代际排序，Chrome 不再把 API Key 输入框当成密码框弹保存提示；移动端运行状态的三栏指标卡不再溢出裁剪。
- 修复：弹出安全凭据输入卡或主对话决定卡之后，不再在卡片下面多补一句「已弹出卡片」之类的废话。

## v0.32.0 — 2026-11-18

### 更新内容

- **设置页授权区重排**：订阅账号默认只显示已连接的那些，点「连接订阅账号」才展开统一选择器；**OpenAI Codex 设备登录重新有入口**；纯 API Key 的厂商（含 Azure、Bedrock）不再出现在授权区（key 仍在各自厂商卡里配）。
- **「刷新目录」改名「同步最新模型」**：重读本地目录，并强制拉一次 pi.dev 的增量模型目录（会跳过 4 小时缓存）。文案与行为一致：它确实会请求远端。
- **模型目录升级**：随 SDK 升到 1.5.2，内置目录新增 `gpt-6-astra`、`gpt-6.1-sol` 等型号；账号目录与内置目录合并时，只并入带真实能力元数据的型号，不伪造上下文与价格。标着「能力待核实」的型号，可以在编辑弹窗点「能力待核实 · 点击确认」明确核实后变为可选。
- **聊天不再被输入框换行带跑**：生成期间输入框自动长高（1 行 → 多行）时，聊天区仍保持贴底；你主动上滚看历史时不会被拽回底部。
- 文档：订阅授权相关的两篇架构文档改成当前形态（此前还在描述已经删掉的折叠区）。

## v0.31.0 — 2026-11-18

### 更新内容

- **设置页可以直接连接 ChatGPT 订阅了**：新增「ChatGPT 订阅」卡，用浏览器授权登录。凭据单独保存在实例数据目录 `model-runtime/direct/`（目录 0700、文件 0600），**不会覆盖你已有的 OpenAI API key**；断开后也不会自动改用 API key，订阅不可用就是不可用（发消息返回 409）。
- **单卡管理**：卡上能看到连接状态、可用模型、最近一次目录刷新结果，并提供「重新登录 / 更换账号 / 刷新模型 / 断开」。
- **账号模型目录**：登录、重启或点「刷新模型」时按已授权凭据拉取账号可见模型；拉取失败时卡片显示「已陈旧或暂不可用」，此时该订阅发消息会 409，不会降级到 API key。目录里没列出的型号显示「能力未知（暂不可选）」，不猜上下文与价格。
- **「其他厂商授权」入口回来了**：上一版把这块一起收掉导致 Claude Pro/Max、GitHub Copilot、OpenRouter、xAI、Azure、Bedrock 这类基于订阅/实例凭据的登录在界面上没有入口，本版恢复折叠区（只列非 OpenAI 系厂商，每项显示连接状态与登录/登出）。
- 修复：点「重新登录」中途取消，不再清空已有的账号模型目录。
- 文案：订阅不可用的提示改为指向「在设置里重新连接 ChatGPT 订阅并刷新模型目录」。

## v0.30.0 — 2026-11-18

### 更新内容

- **本版是内部重构，功能没有变化**：运行时与前端做了模块化拆分（后端按域拆分 `src/runtime/`、桌面模块收拢到 `src/runtime/desktop/`、实时视图条目拆成三件、前端 `api.ts` 拆成按域的小模块），行为、接口、数据格式、界面都与上一版一致。
- 唯一可见差异：启动时的任务对账会把「旧版遗留、已经没有对应定义的任务记录」在面板上收成失败，并把它们占用的并发名额归还——以前这类记录会一直显示在跑。它们不会被恢复、也不会被自动删除。

## v0.29.0 — 2026-11-18

### 更新内容

- **订阅登录（设备验证码）可用**：设置页新增「订阅与账号授权」区块，可用设备验证码登录 ChatGPT/Codex 订阅。登录**不监听本地回调端口**，不需要 1455 空闲，也不占用浏览器回调；页面只展示你必须输入的验证码与官方验证链接，服务器端轮询用的凭据不会出现在任何响应、日志或快照里。
- **订阅与 OpenAI API key 并存**：订阅连接走独立的 `openai-codex` 身份，登录订阅不再覆盖你原有的 API key，两者可以同时使用，不同 Bot 各用各的凭据。
- **失败不再静默降级**：订阅未登录、凭据刷新失败或发送返回未知模型时，该次发送明确报「订阅不可用」（409），不会偷偷回退到 API key、默认模型或备用模型，也不会静默换掉计费连接。
- **健康检查多一个维度**：`/health` 新增 `subscription.preflight`（最近一次发送前的凭据检查：未检查/就绪/不可用），只读内存、不联网、不含账号信息；订阅不可用时整体标记 degraded，但普通 `/health` 仍返回 200，只有 `?deep=1` 才 503，更新探活不受影响。
- 安全：登录交互的每个事件按字段白名单重建对象，未知事件类型直接关闭会话（fail closed）；取消登录会立即中止原生流程并清空已排队事件，不会在取消后写入凭据。
- **厂商卡可以真刷新模型目录**：每张厂商卡新增「刷新模型」，用你已保存的 endpoint 与凭据向厂商拉一次目录，新模型**只追加**——不删旧模型、不覆盖你改过的名字与思考档位、不受并发刷新影响重复插入。新发现的模型在卡片上持久标「能力待核实」，不猜上下文窗口、价格或思考档位。厂商页顶层那个只重读本地配置的入口已改名「重载配置」，避免被误当成远端刷新。

## v0.28.1 — 2026-11-18

### 更新内容

- **输出速度不再虚高**：此前「输出速度」把推理 token 也算进分子，却只除以首字之后那 1~2 秒的正文窗口，推理模型会算出 1300~1500 tok/s 这种离谱值。现在按推理/正文分别取分子与时间窗，同一段输出（2200 token 含 2000 推理、15.5 秒）由 1466.7 tok/s 修正为 133.3 tok/s。
- **新增首字耗时（TTFT）**：工作台「运行状态」现在把「等首字」和「流式生成」分开显示，单位自适应（`621ms` / `1.4s`）；没有首字数据时显示 `—` 而不是 `0` 或 `NaN`。
- **缓存命中率不再被半成品数据覆盖**：流式进行中（首包 usage 还没有 `cacheRead`）不会再把上一轮已完成的有效命中率冲掉；出错与中断的空占位条目不再参与统计。
- **命中率显示更准**：部分命中不再被四舍五入成 `100.0%` 或 `0.0%`——`99.96%` 显示为 `99.96%`，`0.04%` 显示为 `0.04%`。
- 修复：浏览器会话过期相关的一条测试依赖真实时钟，机器繁忙时会假红，已改为注入时钟。

## v0.28.0 — 2026-11-18

### 更新内容

- **登录状态更安全**：浏览器会话改为每次登录生成独立、可撤销的身份，登出后旧 Cookie 立即失效——包括被复制走的 Cookie、以及服务重启后的重放。代价是**升级后需要重新输一次访问密码**。
- **订阅登录的后端接口就绪（暂无界面）**：新增 `/api/provider-auth/*`，只能由密码登录的浏览器会话调用，Bearer 客户端与「无密码局域网」模式一律拒绝；响应不缓存、不含凭据或验证码，跨浏览器的句柄一律 404。登录界面在后续版本提供。
- **更新检查更准确**：更新失败时会区分「目标分支在远端不存在」「网络或鉴权失败」「其它」，并附原始错误行；工作树有未提交改动时会先点名前几个文件再拒绝；`pi-bot update --remote/--branch` 传非法值会提前报错而不是交给 git。
- 修复：浏览器会话续期恰好与登出撞车时不再返回 500，客户端看到的是一致的「未登录」状态。

## v0.27.2 — 2026-11-18

### 更新内容

- **更新更安全**：设置 → 关于的「立即更新」不再写死跟 `origin/master`，而是按当前部署分支的 upstream 解析目标；检测到分叉（当前提交不是目标祖先）时直接拒绝并给出中文说明，不再先执行再抛 git 错误
- **升级前先看工作树**：有未提交改动时升级会被拦下并说明原因，不会带着脏工作树强更
- **CLI 新增 `--remote` / `--branch`**：`pi-bot update` / `upgrade` 可显式指定更新目标，带定制提交的部署用它更稳妥
- **模型凭据与实例数据隔离**：实例的模型凭据与目录缓存独立存放在自身数据目录，不再与 Pi CLI 共用；登录/登出后可异步刷新可用模型快照（订阅界面接入后生效）

## v0.27.1 — 2026-11-18

### 更新内容

- **隐藏了正在用的模型也找得到**：把当前会话正在用的模型从菜单里隐藏后，它不再凭空消失，而是单独成一组「当前使用」钉在菜单最上方；切换模型、会话解析都不受影响
- **清空前先问一句**：点「清空勾选」会先弹确认框，说明清空后聊天菜单将不显示任何模型、可用「显示全部（含新模型）」恢复，避免误点把菜单清空
- **分组名更好读**：厂商分组标题不再露出原始 provider id（`team-gateway` 显示为 Team Gateway），原始 id 放进悬停提示便于排查
- **分组顺序不再乱跳**：已知厂商按预设顺序、其它按字母序排列，模型目录顺序变化不会让菜单分组跟着变

## v0.27.0 — 2026-11-18

### 更新内容

- **模型菜单更好找**：聊天里的模型菜单按厂商分组，同一厂商内按代际/日期倒序排列，模型多了不再是一长串
- **可以只显示常用模型**：设置 → 厂商页可以勾选哪些模型出现在聊天菜单里；默认全部显示，老配置不受影响
- **全局默认模型可搜索**：设置 → 通用里的默认模型选择器支持搜索并按厂商分组，模型多时不用一直滚
- **技能索引放宽到 100 个**：非隐藏技能不超过 100 个时，系统提示词里带技能名与 120 字简介；超过 100 个会在设置 → 技能、Bot 编辑弹窗、右侧栏「记忆与能力」三处提示已降级为只列名称
- **codemode 提示词更省**：开启全局 codemode 时不再重复声明工具与参数，改为说明何时该用它、何时直接调单个工具；内部工具不再占用提示词
- **机器卡片显示描述**：环境列表里的机器会带上你写的用途描述，模型挑机器时能看到
- **自动记忆整理已下线**：设置弹窗里不再有「跨会话记忆整理」分区；记忆的查看/编辑/撤销/主题文件都保留

## v0.26.0 — 2026-11-17

### 更新内容

- **分身可以中途补话**：Bot 与控制台的设置弹窗都能给运行中的分身追加指示——`steer` 在当前工具轮结束时生效、`followUp` 等这一轮结束再处理，都不会打断正在执行的动作；已终止或已收口的分身会明确拒绝，跨 Bot / 跨会话会提示改用正确的入口
- **拖入附件即时校验**：从微信、邮件等应用直接拖文件进浏览器，不再被当作「空文件」拒收；文件名没有扩展名的空壳也会给出「先复制到本机（比如桌面）再拖一次」的指引，而不是误报「不支持的类型」；大文件不再整份读进内存（超过 8MB 只做可读性探测），待发附件总量超过 64MB 会阻断并提示分批发送
- **运行指标更准**：TPS 改为按纯 decode 耗时计算，首 token 等待时间与微小轮次抖动不再把数字压低；除零、时钟回拨、时长缺失都有兜底，不会显示 `Infinity` 或负值
- 修复：文档补齐「微信拖入空壳」这条真实坑的成因与正确做法

## v0.25.0 — 2026-11-17

### 更新内容

- **待办大改**：新增增量工具 `todo_update`（开始/完成/搁置/增删/清理，支持 id 简写与文本匹配；同名多条会拒绝执行并提示用 id 指定），前端待办面板可直接勾选/删除/清空，每轮结束时自动附上当前待办提醒——长对话里不再忘记更新状态或残留旧待办
- **回执即时到达**：任务与分身完成后立刻把结果送回发起方，不再等 60 秒合批；并发的多个分身各自独立回执
- **决定卡更顺手**：长背景先发在普通回复里，卡片只留 500 字以内概要，不再反复因超长失败
- 修复：单图消息气泡不再横向溢出（回归固定宽高缩略图，点击可看大图）；hide 掉进行中卡片冗余的「执行中」状态块；修复设置页 Codemode 下拉箭头贴边样式

## v0.24.0 — 2026-11-17

### 更新内容

- 工作台更紧凑：单面板按分组折叠、默认收起，展开才拉数据；分身状态改为服务端实时推送，收起状态不再后台轮询
- 分身状态同步更准：完成/失败/取消/超时都会立即反映；同一毫秒的乱序事件不会把已完成的分身改回「运行中」；折叠状态首次拉取失败后会自动重试
- 缓存命中率显示到一位小数（如 `82.4%`）
- 修复：只发一张图片（不带文字）时不再出现 `< /event>` 残留气泡；长截图不再被裁成一条、也不再出现大块空白，图片按原比例完整显示（点击可看大图）

## v0.23.0 — 2026-11-17

### 更新内容

- 新增原生 **grep / glob** 常驻工具：代码检索按通配符与正则走，支持 `.gitignore` 语义与结果上限；比 `bash` 里拼 `find`/`grep` 更稳
- 内置两项编码技能 **fast-coding / subagent-coding**：所有 Bot 默认可见，只读、不会写进 Bot 私有目录
- Bot 间单向传话加**防乒乓断路器**：同一对 Bot 在 10 分钟静默窗内第 4 条起被拦截，避免两个 Bot 无限互发；用户发言或重置线程即清零
- 工作台改**单面板紧凑折叠栈**（废除三分页 Tab），PC 端默认展开侧栏
- 结束面板新增**运行时真实指标**：缓存命中率、TPS、token 统计
- 开发者模式可**预览系统提示词**（非开发者视图不渲染任何内容）
- 移动端「更多」下拉不再被待办条遮挡；分身卡片改为显示执行模型与思考等级

## v0.22.1 — 2026-11-16

### 更新内容

- **本版为纯文档变更，无运行时代码改动，不影响运行**
- 整理全仓文档体系：AGENTS.md 从 31KB 精简到 15KB 左右，细节移入 `docs/architecture/pitfalls.md`（该文件相应扩充）
- README / ROADMAP 同步到 v0.22.0：能力清单单一来源与动态分流（D243）、事件 XML 信封与不可信数据隔离、分身执行状态实时同步
- 补回三条此前丢失的约束：W-w 前端判据（工具名对照只在 `live-view.ts`，前端 `dispatchCollapse` 不许出现工具名字面量）、D150「不新增红线、不改 `SECURITY_PRESETS`」、ROADMAP「已知缺口」表（G-21 / G-22 / G-44 / G-45）
- 修正过时内容：删掉早已不存在的 `remote_write` 与前端体积预算、`docs/TODO.md` 路径、D238→D239 编号错误；`docs/ops/dev-workflow.md` 补「CI 当前停用，门禁全本地串行」
- 文件归档：`docs/TODO.md`、`cleanup-audit-2026-11-12.md` 移入 `docs/archive/`；`docs/refactor/README.md` 删除（内容为 1:1 同名映射表，无信息损失）

## v0.22.0 — 2026-11-16

### 更新内容

- **能力清单改为单一来源**：模型看到的能力、说明与实际能调的工具一致，不再有「提示词说能做、实际做不到」
- **事件统一改用 XML 信封**：网页、搜索结果、远程命令输出、MCP 返回、webhook 载荷统一标记为不可信数据
- **分身执行中不再显示「排队中」**：此前从派发到结束一直停在排队中，即使已经在跑工具
- **任务标题中的协议标签会被中和**：无法伪造出信封外的「用户消息」
- **`platform` 说明纠正**：纠正为「管理 Bot 与分组、查看模型目录」（此前写成可管理模型目录，实际只读）
- **服务与环境说明对齐**：MCP 服务名标注为「会话快照」；远程环境说明与「会话绑定远程机器」的实际行为对齐

## v0.21.2 — 2026-11-16

### 更新内容

- **彻底移除平滑滚动动画**：切换 Bot、消息分批加载、流式回复等所有自动滚动一律改瞬时贴底。上一版（0.21.1）只调整了动画的触发时机，实际仍会出现滚动动画，这次直接删掉了平滑滚动本身。

## v0.21.1 — 2026-11-16

### 更新内容

- **发消息后输入框立即清空**：发消息后输入框立即清空；失败时把原文回填（只在输入框仍为空、仍是同一个 Bot 时回填）。
- **微信等拖拽文件提示友好化**：从微信、邮件等应用直接拖进浏览器的文件读不到内容时，提示改为「「xxx」没有读到内容」并给出「先复制到本机再拖」的可照做动作。
- **切换 Bot 滚动优化**：切换 Bot 时不再出现多余的滚动动画（改成事件驱动，不再用 1.5 秒墙钟窗口）。
- **清理过期 Bot 名残留**：过期 Bot 名残留导致的 `POST /api/bots/<旧名字>/read` 404 与无效重试已清掉。
- **分身状态恢复**：服务重启后恢复的分身不再一直显示「排队中」。
- **`bash` 工具拦截远程参数**：`bash` 工具收到 `machine`/`env`/`host` 参数时直接拒绝执行，不再静默在本机跑命令（此前模型想调 `remote_bash` 却写错工具名时，远程命令会落到本机且返回成功）。
- **能力清单常驻列出延迟工具**：能力清单末尾列出 21 个延迟工具（定时任务、任务中止、凭据、跟进、远程、联网、技能、平台），模型不必靠猜就知道有哪些能力要先 `tool_search`。

## v0.21.0 — 2026-11-16

### 更新内容

- **待办清单常驻显示**：模型使用待办工具时，聊天区顶部会出现一条进度条（如「待办 2/5 · 正在做：xxx」），点开可看完整清单，三种状态（已完成 / 进行中 / 未开始）分色显示。没有待办时完全不占位，也不加载额外代码。
- **管理 Bot 的操作更安全**：删除 Bot 时如果无法确认是谁在操作，会直接拒绝并提示换一种方式；审批卡会写清「改了哪些字段」而不是只说改哪个 Bot；创建、修改、删除 Bot 这类不可逆操作在执行后都会留下审计记录。

## v0.20.0 — 2026-11-15

### 更新内容

- **分身可以指定模型和思考等级**：派分身时可以单独指定用哪个模型、思考多深；不指定就继承你自己。分身详情弹窗顶部会显示模型与思考等级两个胶囊，一眼看出这个分身是用什么跑出来的。目标模型不支持某个思考档位时会自动钳制到最接近的档位，填错则直接报错并列出可选值。
- **Bot 能自己管理团队了**：新增平台管理工具，Bot 可以直接删除/修改 Bot、管理分组与工作目录，不用再让用户手动操作、也不用借密码调接口。删除会走既有编排（结算在跑任务、清定时任务、目录进回收站），不会静默清掉对话。
- **分身卡片的「打开详情」能看到内容了**：以前点进去是空壳——执行目标空着、结论是兜底套话、耗时 0 秒；现在走的是和「历史子 Agent」相同的数据源。
- **卡片摘要不再露出 Markdown 符号**：以前能看到 `##`、`**`、反引号等原始符号，现在剥成纯文本后截断；展开后仍是原文。
- **执行中的状态不再重复两遍**：弹窗顶部已有「执行中」徽标，底部那颗重复的蓝底卡片去掉了，只保留真实进度的一行；没有进度就不渲染。
- **修好「排队中」幽灵消息**：分身完成后若回执投递重试过，之前会残留一条「收到平台维护的消息（排队中）」永远挂在输入框上方，现在会在回执真正送达后清掉。

## v0.19.1 — 2026-11-15

### 更新内容

- **只有一道题的决定卡，点选项就直接提交**：以前点完选项还要再点一次「确认选择」，两个按钮看着都像没生效；现在和普通单选卡一样一步到位。多选仍保留「确认选择」和已选计数。
- **单题卡的自定义输入点了有反应了**：打开「其他…」输入内容后，点按钮或按 Enter 直接发出去。之前因为只有一道题、没有「下一题」可跳，这个按钮什么也不做。
- **底部悬浮条可以直接快选**：单题卡不再只显示一句摘要加「去作答」，而是直接列出题干和可点的选项，不用再滚到卡片那里。
- **「定位卡片」有反馈**：卡片本来就在视野里时，点一下也会闪 900ms 的高亮边框，不再像点了没反应。

## v0.19.0 — 2026-11-15

### 更新内容

- **新增「代码编排」（codemode）能力，默认关闭**：开启后 Bot 可以写一段 JavaScript，在一个沙箱里同时调用多个工具、只有最后的结果摘要回到对话里。适合「一次查十几个东西再汇总」的活——以前每条命令都要走一轮，现在一段脚本一次完成。
- **脚本里干了什么看得见**：脚本内部调用的每个工具、耗时、结果摘要，都会在消息里以嵌套步骤展示，不用猜它偷偷做了什么。
- **脚本里碰到需要你确认的操作会停下来**：不会假装成功，也不会悄悄跳过，而是明确挂起等你审批（审批编号会写出来）。
- **开关粒度**：设置页「配额与默认」可以全局开/关；单个 Bot 的编辑页「运行」里可以覆盖成跟随全局 / 强制开 / 强制关。

## v0.18.2 — 2026-11-15

### 更新内容

- **决定卡里的内容能正常显示了**：题面和选项里的 Markdown（加粗、列表、代码、链接）现在会正确渲染，不再满屏星号和反引号。选项里出现的链接渲染成下划线文字——点整行仍然是「选这个选项」，不会误触跳到别的页面。
- **单题不再把题目显示两遍**，只有一个问题的时候也不再画那排步骤标签。
- **Bot 挂完选择题不再啰嗦**：不会紧跟一句「我已经把选项发在上面了」，卡片就在那儿。
- **汇报工具的过程组归位**：`report_to_user` 的调用记录不再孤零零挂在下面，而是和你看到的那张卡片挨在一起。
- **远程桌面顶栏合并成一行**：标题、状态、带宽分辨率、快捷输入、快捷键、画质切换、刷新/全屏/重启/停止/收起都收进一条紧凑栏里，画面留得更大。
- **修掉画布上的十字准星**：鼠标悬停在桌面画面上时，指针旁边不会再多叠一个十字。

## v0.18.1 — 2026-11-15

### 更新内容

- **用文字回答后，决策卡自己收起了**：以前 Bot 给你挂选择题，你懒得点按钮、直接在对话框里打字把答案说了，卡片还端着「待你选择（共 2 题）」，输入框上方那条常驻提示也一直挂着——明明已经答完了，界面却当你没答。现在只要你在那个会话里发了消息，该会话所有还开着的卡片都会收起，显示「你已用文字回复」，底部常驻条同时消失。
- **问题不会消失**：卡片留在消息流里，当时问了什么、你怎么回的，随时能翻回去看。
- **只认你自己发的消息**：系统后台的输入（审批恢复、定时任务）不会误关你的卡片。

## v0.18.0 — 2026-11-15

### 更新内容

- **记忆整理用哪个模型、开多少思考，现在能自己定了**：设置页「上下文」里多了「记忆整理」一块，可以选模型（默认「跟随全局默认」，会显示实际生效的模型名），也可以选思考级别（默认「中」）。
- **思考级别的选项跟着模型走**：所选模型支持几档就列几档，不写死列表；换模型会重新算。模型本身不支持思考时，这一行会置灰并写明「该模型不支持思考」，不会留一个选了也不生效的下拉。
- **设置项显示的旧毛病修掉了**：带「计数」单位的设置，输入框后面不会再莫名多印一个 `count`。

## v0.17.0 — 2026-11-15

### 更新内容

- **手机上的顶栏不挤了**：窄屏下只留「新话题」和「更多」两个按钮，轮次、上下文用量（含圆环）、定时任务、全部停止、电脑桌面、工作台面板都收进「更多」里。每行有文字说明和当前状态（比如「1 运行中」「已收起」），不用猜图标是什么意思。
- **收起后信号还在**：「更多」按钮上的小圆点，玫红表示有可停止的运行项，天蓝表示定时任务或任务正在跑，不会因为收起来就看不见。
- **桌面端一行没动**：宽屏下的按钮顺序、间距、悬停提示完全保持原样。

## v0.16.1 — 2026-11-15

### 更新内容

- 没有功能变化。这一版只修测试脚本：干净环境里跑 `npm test` 不会再因为缺少临时数据目录而挂一条。

## v0.16.0 — 2026-11-15

### 更新内容

- **决策卡片可以直接点选了**：Bot 需要你拍板时不再只能打字回复，点选项就行（键盘 1–N 也能选），支持多选、支持一次问几个问题并按顺序作答，选项下面还能带一句说明。答完卡片自动收起，没答的会在输入框上方常驻提示。
- **记忆会自己整理了**：新增定期「记忆整理」，每 24 小时回顾一次近期的每日记录和核心记忆，合并重复条目、更新过时内容、把长期规律沉淀下来。默认开启，可以在设置里关。
- **危险命令认得更多了**：`$IFS` 拼接、引号绕过、管道直接喂给 shell、反弹 shell、`find -delete`、fork 炸弹这类混淆写法现在都能识别出来。
- **审批不再被重启弄丢**：工具审批挂起时如果服务重启或崩溃，恢复后审批还在，不用重新发起一遍。
- **Bot 能自己定时回访**：可以让 Bot 在指定时间回来跟进一件事，比如「两小时后问我部署结果」。
- **可以接外部事件了**：配好 webhook 之后，外部系统把事件推进来，Bot 会批量处理（带签名校验、去重、体积上限）。

## v0.15.0 — 2026-11-15

### 更新内容

- **内置桌面会直接显示你真实的桌面了**：机器上有 X11 桌面会话时，打开内置桌面不再另起一个空白的虚拟 XFCE，而是用 x11vnc 镜像当前桌面——所有窗口、面板、正在运行的程序都在，鼠标键盘可以直接操作。想回到独立虚拟桌面，设 `PI_BOT_DESKTOP_MODE=virtual`。
- **启动快了一大截**：压缩策略的读取结果改为按配置文件指纹缓存，内容没有变化的全文索引不再每次启动重建。存量数据较多的实例，启动耗时从 30 秒左右降到 8 秒左右（558 个线程的实测口径）。
- **桌面画面更跟手、少卡死**：渲染落后时丢弃过期的中间帧而不是排队堆积，缩放和区域复制帧永不丢弃；手动停止桌面不再误闪「连接异常」。
- **桌面连接更稳**：启动 / 停止 / 重启串行执行，连点按钮不会留下多个进程；停止时端口仍被占用会升级强制结束；启动失败会给出真实原因而不是笼统失败。
- **任务卡片操作更清爽**：详情弹窗支持排队查看，默认滚动到底部。

## v0.14.2 — 2026-11-14

### 更新内容

- **修复「升级后自动回滚、版本号没变」**：升级流程在重启服务后只等 30 秒探活，而存量数据较多的实例启动需要 30 秒以上（实测 30–36 秒），会卡在边界被判定失败，然后自动回滚——看起来就是「点了升级、转一圈、版本号还是旧的」。现在探活窗口放宽到 90 秒，单次探活请求仍限 1.5 秒。
- **升级失败的提示更准**：报告里会写清楚是「探活超时」而不是笼统的 `fetch failed`。

## v0.14.1 — 2026-11-14

### 更新内容

- **修复内置桌面「画面全黑」**：在本身就登录着图形桌面（Ubuntu 的 GNOME Wayland）的机器上打开「电脑桌面」，以前是一片全黑，宿主屏幕上还会多出一条白色横条并弹出「合成器不支持 wlr-layer-shell 协议」的报错。现在远程桌面使用自己独立的环境变量、私有 `XDG_RUNTIME_DIR` 与私有 D-Bus 会话，只画在网页里那块屏上，宿主桌面不再被影响，打开就能看到完整桌面（顶部面板 + 桌面图标）。
- **补了初始底色**：壁纸还没画出来时不再是纯黑，而是深色底。

## v0.14.0 — 2026-11-14

### 更新内容

- **新增内置宿主「电脑桌面」查看与远程控制**：对话顶栏新增桌面按钮（命令面板 `⌘K` 亦可切换），支持右侧可拖拽分栏与全屏浏览。桌面画面经自建桥接转为 WebP 脏矩形帧推送，提供「高清 / 省流」模式（蜂窝 / 慢速网络自动默认省流），页面切后台 30 秒自动暂停、切回自动重连；支持中文 / 任意文本直投输入与常用快捷键栏。Ubuntu 主机未装桌面依赖时可在网页引导页一键安装或运行 `pi-bot desktop setup`，macOS 直接复用系统屏幕共享。

## v0.13.1 — 2026-11-14

### 更新内容

- **切后台回来不再断线**：手机锁屏、浏览器切到别的标签页再回来，消息推送会自动重连并补拉这段时间的更新，不用手动刷新；服务端 45 秒没心跳也会兜底重连。
- **侧栏实时显示所有 Bot 的运行状态**：正在干活的 Bot 绿点会一直亮着，切到别的 Bot 也不丢，并去掉多余的「在跑」文字。
- **定时任务「执行历史」弹窗重做**：空白气泡卡片不再渲染，连续工具调用收拢为一个可展开的过程组，长或分行的触发指令默认收成一行，时间按该任务自己的时区显示，加载失败给出原因和「重试」。
- **记忆「变更记录」可滚动预览与点开放大查看**（改动前后对比）；新建话题时侧栏不再闪一下空白记忆。

## v0.13.0 — 2026-11-14

### 更新内容

- **发文件、收文件的类型放宽了很多**：Bot 给你的文件现在支持 Word / Excel / PPT（docx / xlsx / pptx）、RTF、各种压缩包（zip / tar / gz / tgz / 7z / bz2 / xz）以及 html / svg 网页文件；反过来你发给 Bot 的，除原有格式外还多了手机拍的 HEIC、扫描件常用 TIFF / BMP / AVIF 图片，以及 odt / ods / odp、epub、eml 邮件、sqlite / parquet 等数据文件。以前这些会直接报「不支持的文件类型」，现在能收能发。
- **附件能在线预览了**：附件卡片上多了一个预览按钮 —— HTML 和 SVG 在**沙盒里**渲染（脚本被隔离，碰不到工作区数据）、JSON 自动美化缩进、文本和源码直接看，可在「效果预览 / 源码」之间切换，也能一键复制或下载。单文件预览上限 1 MB，超过就提示下载查看。
- **Bot 能直接「看」图片文件**：read 工具读图片不再是报错或乱码，而是把图片真的喂给模型（HEIC / TIFF / AVIF 等会自动转成通用格式、过大自动缩放）；用的模型不支持图像时会明确告诉你「它看到的是占位符」。

## v0.12.0 — 2026-11-14

### 更新内容

- **可以给工作区加一道访问密码（可选，默认关闭）**：在 Tailscale / 局域网里把 Web UI 露在外面时，可以用一个密码挡住「谁打开都有全部权限」。只有密码、没有用户名；手机 PWA 和桌面浏览器登录一次后长期免输——Cookie 有效期 365 天，每 24 小时访问自动续期，升级与重启都不掉线；改密码会让所有设备立刻重新登录。命令面板里多了「锁定工作区（退出登录）」，脚本可以用 `Authorization: Bearer <密码>` 直接调 API。怎么开：见 README「安全与隔离规范」第 6 条。

## v0.11.0 — 2026-11-14

### 更新内容

- **Bot 可以直接问你要密钥了，不用再往聊天里贴**：需要密码或 API key 时，聊天里弹出密码输入卡（可显示 / 隐藏、提交 / 拒绝）。值只存进这个 Bot 自己的保险库，不进对话记录、不进模型上下文、不进日志和导出；本机 bash 运行时自动注入成环境变量，输出里原样泄露出来的值会自动打码。Bot 编辑弹窗里能看到已有哪些密钥（只有名字和说明）、轮换或吊销。
- **可以装成应用、开浏览器通知**：支持安装成独立窗口（PWA）；页面不在前台时通知你 —— 新回复、Bot 发来的文件、等你决定的事项、定时任务报告、待审批、不活跃 Bot 有新动静。默认关闭，「设置 → 通用」、侧栏和命令面板都能开。需要 HTTPS 或 localhost，局域网 http 打开会提示用不了。
- **未读数在多端一致**：手机和电脑看到的是同一个数，切走再回来不会错。
- **一键升级更稳**：升级进度改成简洁提示，旧服务还在响应时不会提前显示「完成」；PID / Commit / 数据目录收进可折叠的「技术详情」。
- **记忆管理更直白**：编辑 Bot 弹窗里去掉了原始 MEMORY.md 文本框（以前保存 Bot 会把记忆覆盖掉），改成字符用量摘要 + 一键进「记忆管理」；记忆界面里不再出现 L1/L3、MEMORY.md 这类术语。
- **思考与工具调用合并折叠**：正在生成的思考和工具进度收进同一个「处理中」块，不再出现重复或空白气泡。
- **设置页文案用户化**：研发术语换成直白中文，内部配置项与默认值都没变。

## v0.10.0 — 2026-11-14

### 更新内容

- **Bot 编辑弹窗能改工作区目录了**：显示当前生效的绝对路径（带一键复制）；可以直接填本机目录（还没登记成工作区的会自动登记），也可以点已有工作区；一键「恢复默认私有目录」回到 `bots/<id>/home`。
- **编辑弹窗重新分区**：原来一长列的配置收进「基础信息 / 人设与记忆 / 模型与运行 / 安全与技能」四个分区，桌面端双栏、少滚动；手机上从底部贴底展开、页签吸顶，底部按钮避开手势条；校验失败会自动跳到出错的分区并提示。
- **头像取色跟随主题**：深色模式下不再糊成一块，手机上改成紧凑的横向色块、点按区域更大。
- **安全策略回到 0.8.0 的样子**：0.9.0 引入的命令沙箱、硬禁区、环境变量过滤和「允许使用 SSH」开关都撤掉了 —— Bot 可以正常读宿主环境，本机 shell 也照旧继承服务进程的环境变量。
- **防冒充保留**：同伴消息、委派任务、追加要求、回执、分身消息、定时任务正文里 `[来自…`、`[任务 #…` 这类前缀仍会显示成全角括号，不会被当成系统指令。

## v0.9.0 — 2026-11-14

### 更新内容

- **界面换成 App 风格**：侧栏、对话区、右侧面板、设置、弹窗全部重做；浅色 / 深色可跟随系统（Auto），也可固定成 Light / Dark，切换即时生效、刷新不闪白。
- **命令面板**：`⌘K`（Windows / Linux 是 `Ctrl+K`）打开，直接搜 Bot、跳设置、发指令。
- **右侧任务面板改成三段式工作台**（动态 / 定时 / 运行与记忆），桌面端可拖拽调宽；设置从弹窗改成整页 5 分组视图；手机上的弹窗从底部滑出。
- **输入坞更好用**：`/` 开头弹出常用指令，文件拖到页面任意位置即可上传；回复里的「想了什么、调了什么工具」显示成时间线步骤条。
- **一批界面细节修好**：新话题不再整屏空白；历史与协作的过程分组统一、圆点和文字对齐；长用户消息与末尾的思考过程默认折叠；图片缩略图尺寸正常；Markdown 表格不再挤在一起；首屏先出加载画面再进工作区；手机端设置页签可以横向滑动。
- **安全硬边界（新）**：Bot 读不到平台数据目录、`~/.pi`、`~/.ssh`、`~/.aws`、`~/.gnupg`，也进不了别的 Bot 的工作区；自己的上传目录只读。要看 SSH 的 Bot 需要在编辑弹窗里勾「允许使用 SSH」。被拦的访问会写审计，界面上不会弹审批。
- **本机命令跑在沙箱里**：Linux / macOS 上都尽量用沙箱执行 bash，网络不隔离；「设置 → 安全」能看到沙箱状态、复制修复命令，还能选「必须有沙箱 / 自动 / 关掉」。
- **搭档消息不会再冒充系统**：同伴消息、任务规格、回执里形如 `[来自…`、`[任务 #` 的前缀会显示成全角括号，不会被误当成系统指令。

## v0.8.0 — 2026-11-13

### 更新内容

- **聊天的思考过程与工具调用默认折叠**：一条回复里的「想什么、调了什么工具」收成可展开的小块，正文更清爽；展开状态跟着这条消息走，流式追加时不会错位。
- **私聊里助手知道现在几点**：你发的消息前面会补上当前时间（含星期与时区，取设置里的时区）。问「今天」「昨晚」这类问题时它不再靠猜。
- **界面上不再出现工具名**：以前偶尔能看到 `assign_task`、`spawn_subagent` 这种名字，现在统一显示成「派任务」「分身」这类说法；外部工具显示「外部工具调用」，不认识的显示「工具调用」。
- **「工单」统一改叫「任务」**，定时任务分**巡检类**（只检查、汇报）和**执行类**（当轮做完）；执行完没什么要说的就不打扰你。
- **聊天里换模型修好了**：之前点模型列表里的一项没反应（请求被判无效），现在正常生效。
- **一批任务同时返回时不再显示成「已发消息给自己」**：现在写「收到 2 份任务回执」，点开还是全文。
- **加载失败的模块只坏那一块**：设置页签、右侧任务面板、停止确认弹窗等按需加载的组件，加载失败时显示「加载异常 + 重试」，不再整页白。
- **记忆日志按天切分跟随实例时区**：以前按 UTC 切，跨零点那条会落到「昨天」；现在按你设置的时区。
- **技能可以提升到实例共享**：把某个 Bot 私有的技能复制成所有 Bot 共用（走审批卡，原有私有副本保留）。
- **首屏更快出来**：markdown 与代码高亮改成按需加载，首屏阻塞脚本 231.6 → 141.7 KiB（**总传输量基本不变**，收益是不再阻塞首屏渲染）。
- **定时任务里不再能派活**：定时任务的执行会话不能派任务、也不能给别的会话传话；要追加要求或接着跑，写进收尾摘要交主对话处理（防止定时任务越滚越大）。

## v0.7.1 — 2026-11-12

### 更新内容

- **设置里多了三个页签**：
  - **数据** —— 近 7 天的用量：token、花费、缓存命中率。缓存命中率在没有缓存读时显示「—」而不是 0%；带「估算」标记的行表示那个数不是供应商实报。
  - **定时任务** —— 所有计划一处看，可以暂停 / 恢复 / 立即运行，展开才拉历史运行。
  - **记忆** —— 看得到每个 Bot 的 `MEMORY.md` 与 `journal/`：每条带日期、来源（来自对话 / 工具 / 评审…）与字符数，journal 按日期倒序，没有内容时给空态。
- **备用模型可以在设置里填了**：填 `provider/modelId`（例如 `home/opencode-go/deepseek-v4.1-flash`）。只在新会话里生效——主模型不可用时（比如一直 503）新开的会话改用它，已经在聊的对话不会中途换；额度用完、鉴权失败不切（换模型救不了）。留空 = 不启用，**不会在配置里留个空键**；填错了当场提示，不会发请求。
- **主模型挂了，会话会自动换到备用模型**：主模型返回服务不可用（5xx / 限流 / 超时 / 连接失败）之后，**还没有聊起来**的会话改用备用模型再跑一次，时间线里留一句「主模型不可用，这个会话用 X。」。已经聊起来的对话**不换**（换了前后模型会错位）。
- **恶意网页不能再借域名读你本机的接口**：DNS rebinding 以前能读到所有 GET 接口（含对话流）。现在本机只认自己的名字与 IP 直连，别的 `Host` 一律 **421**，响应体里直接写着当前放行清单和「怎么加」。
- **Bot 可以导出成一个 zip**：SOUL、记忆、技能、会话都在里面，供应商密钥**不在**。删 Bot 时可以勾「连对话一起删」（**默认不勾**）——勾了正文真删，只在账本里留一条删除标记。
- **卡片上能继续中断的活**：因为**轮次上限**被打断的工单，卡片上给一个「继续」——再按一轮接着干。正常结束的、provider 报错的不给（给了也跑不动）。
- **工单可以单条停止**：「全部停止」之外，现在能只停这一张，同一个窗口里别的工作不受影响。
- **侧栏与未读不再轮询**：Bot 状态和未读改成服务端推送，**空闲时 60 秒零请求**（以前每 60 秒问一次）。
- **页面刚打开就发消息不再丢回复**：之前有几率助手回复已经落库、界面却一直显示「正在生成回复…」，刷新才看得见。根因是首屏加载的旧快照把刚渲染的回复擦掉了；现在会话正文只并集不删，每次重连按游标补拉。
- **开发者视图能看「这一轮到底发了什么给模型」**：与实际请求逐字一致，普通视图里没有。
- **工具说明改成中文、也短了**：模型选工具更准，每轮提示词少 788 字符。

## v0.7.0 — 2026-11-12

### 更新内容

- **一个窗口里的多条回执合成一条**：同一段对话里陆续完成的工单 / 分身，不再一条条往对话框里刷，而是合并成一条「本窗口 N 项回执」（窗口 60 秒、最长不超过 120 秒）。取消、失败、轮次上限这类**不进合并**，仍然当场各自投递。
- **「把活全停掉」不再卡死**：以前模型在对话里调这个工具会自锁——其它工作确实停了，但发起停止的这一轮永远显示「进行中」。现在几秒内正常结束。
- **常用工具变少了，其它按需搜**：常驻工具从 35 个降到 25 个，模型需要别的能力时先搜一次（`tool_search`）。提示词更短，首轮更快、更省。
- **定时任务三件事**：
  - 重启不再靠「每 30 秒扫一次」追时间——到点由持久化任务唤醒，**重启前后不重不漏**；
  - 新增 `watch` 计划：到点**先跑一次检查，没事就不开主运行**（只回一行「检查完毕，一切正常」），省钱；
  - `continue` 可以让计划**复用上一轮那个会话**，上下文不再每轮清零。
- **定时工具改名**：原来的 `schedule_task`（带 9 个 action）拆成 `routine_list` / `routine_create` / `routine_update` / `routine_pause` / `routine_resume` / `routine_delete` / `routine_run_now` / `routine_history` / `routine_cancel_run`。`routine_list` 常驻，其余按需载入。
- **删掉 4 个远程文件工具**：`remote_read` / `remote_write` / `remote_edit` / `remote_list_dir` 移除。会话绑了执行环境时，直接用 `read` / `write` / `edit` / `list_dir` 在那台机器上干活；`remote_bash` 保留。
- **删除变得更可挽回**：
  - 工单 / 分身进入终态后先进回收站，**满 7 天**才物理删（可恢复）；
  - 上传文件到期也**先移进 `<data>/trash/uploads/`**，7 天后再删，期间可以捞回来；
  - 把「附件保留天数」调小时会**要求确认**并告诉你将多移出多少个文件，不再静默生效。
- **启动更快、侧栏更稳**：线程索引从「每次读整份文档」改成数据库表（读一次 101.7ms → 1.7ms，整次启动 20.9s → 19.3s）。

## v0.6.0 — 2026-11-12

### 更新内容

- **DM 里不再常驻近期工单摘要**：以前每次对话都会把最近的工单塞进上下文，现在改成「问起才查」——问「我那几个任务怎么样了」时会现场查一次，答案更准，也省上下文。
- **技能索引按会话冻结**：装 / 删技能不再改写已有对话的前缀，缓存命中更稳、响应更快。新装的技能会在**新会话、重置、压缩或改设置**之后进入提示词，不会对正在进行的对话中途生效。
- **技能超过 30 个时索引只列名字**，`skill_list` 支持关键词查询——技能多的时候，模型和人都不至于看不清有哪些。
- **会话可以绑在一台远程机器上执行**：这条会话里的命令和文件读写都在那台机器上跑，`send_file` 也从那台机器取文件（以前会读本机同名文件，可能发错）。绑定的机器连不上时**直接报错**，不会偷偷回落到本机。
- **前端状态进了 store**：看板 / 审批 / 分身 / 会话的状态刷新不再丢；URL 带 hash，可以直接分享到某个会话或某个页面。
- **排队阶段取消的工单会补回一条审计事件**：以前这类取消只改状态、账本少一条记录（状态本身一直是对的）。

## v0.5.0 — 2026-11-11

### 更新内容

- 定时任务的卡片和「叫醒对话」现在是同一时刻的两个动作，不会再出现卡片写着 10:00、对话 10:03 才醒的情况。
- 叫醒没送到会被自动补一次：以前 DM 正忙或进程重启时，那一次叫醒可能静默丢掉；现在会记下「还没送到」，过一会儿再试，连续失败也有次数上限。

## v0.4.0 — 2026-11-11

### 更新内容

- **这一次升级要停机**：停机期间页面打不开。起来之后，工单、分身和定时运行的记录都记在新账本上，历史记录还在（旧表当天不删）。
- 停机超过 15 分钟时，到点没跑的重复定时会留一行「跳过」并写明原因，不会补跑。
- 打开页面时，选图压缩、分组改名、消息预览和大图、排队中的那条消息，改成点开、或队列里真有内容了才下载；排队那条先用同高占位，不会发了看不见。

## v0.3.0 — 2026-11-11

### 更新内容

- 升级不再一点就重启：还有工作在进行（包括等待中、休眠中的）会先拦住，并列出是哪一项、哪个 Bot。
- 新版本起不来会自动退回升级前的代码和数据库，并再探一次活；退不回去时给出可照做的手动步骤。
- 页面的静态资源会先压缩再发送。同一测法下，弱网首屏从大约 9.4 秒降到大约 3.9 秒。
- 打开页面时先下载的脚本从 gzip 483.6 KiB 降到 54.7 KiB；设置等较重的窗口，点开才下载。
- 同一项工作合成一张卡：派出去、进展和回执不再散成好几条。
- 工作状态跟着事件更新。侧栏收起或页面在后台时，不再隔几秒把列表重拉一遍。
- 挂了代码仓库的 Bot，每轮只把标了【必读】的章节放进提示词。本仓库这一段从大约 7.2k token 降到大约 1.6k。
- 工单撞到轮次上限时，卡片会写明原因，可以按「继续」接着做，不用重新派；模型服务报错时能看到原文，不再只写「运行未产出结果」。
- 可以一次停掉这个 Bot 自己发起的全部工作。定时任务不会被停掉。
- 长任务会在对话里推进展。需要拍板时出现决定卡，点一个选项即可。
- 分身做完还能接着用同一个，不用把背景再讲一遍；它还在跑时再发一句，等于插话。
- 新加的远程机器，第一次连接要核对主机指纹，对上了才会连上。
- 没挂工作目录的 Bot 只用自己的主目录，不会再悄悄进到别人的仓库里。
- 网页、搜索结果、MCP 结果和远程命令输出会被标成「外部资料」：模型不会把里面的话当成自己的指令照做。顺手堵了 `web_fetch` 拿内网地址（含重定向过去）的漏洞。
- 每天晚上自动备份三个数据库和 Bot 配置，保留 7 份、7 天；删 Bot 不再直接 `rm -rf`，先进回收站，7 天内可以恢复。
- `/health` 能看见更有用的东西：数据库能不能写、还有几个在跑的任务、最近一次备份成不成。库正忙时也不再卡住探活。
- 还没配模型就发消息，会直接告诉你下一步怎么配，不再是一句英文报错。
- 定时任务可以选择「跑完直接出卡片」而不是叫醒对话；被跳过的触发会留一行「跳过」并写明原因，不再无声无息。
- 「全部停止」显示 Bot 的名字而不是内部 id，按钮上的数字和真正会停的数量对得上；什么都没在跑的时候不再留一条假提示。
- 卡住的运行行（看板写着在跑、运行时那边却已经没人能推进）不再静默占着并发名额：设置 → 关于 会列出来（id、标题、多久没动、为什么、怎么清），`/health` 的 `staleWork` 与日志里也看得到。真没有和「没查成」分开报。
- 决定卡点完立刻变成「你选择了…」，不用刷新；换了选项或断网也会明确告诉你发生了什么。
- 记忆写得下不写不下去会有明确提醒：接近上限时拒绝写入并告诉你现在多少字、上限多少，不再写到一半悄悄丢。会话里说「回忆一下」时会自己去翻历史记录，而不是凭印象编。
- 保存技能不再靠模型拼文件名：写入只落到这个 Bot 自己的技能目录，五个检查全过才落盘，失败不会留下半份文件；每条保存都记一条摘要（不抄正文）。
- 长对话和流式输出不再整屏重画：以前每个字都让整串消息重画一遍，现在只有正在输出的那一条在动；一次追加上百条历史也不会卡顿。

### 已知限制

- G-22：`web/budget.json` 里的 `_measured` 是历史快照（入口那项差了约 5 KiB），**不要把它当门禁**；门禁看 `check:web` 的实际输出。
- G-39：两条工单共用一个非 DM 会话时，迁移会把会话列置 NULL 并继续（线上数据里没有这种形状）。
- G-41 / G-44 / G-45：只影响提示与日志的几个小口径（源表只被 `UPDATE` 过时建议不必空转、备份删除条数少报、停止文案还没集中成一个模块），都不影响数据正确性。
- 分身续用有一个很窄的窗口：上一轮刚要写回报、还没写上时插进来的那一句，可能赶不上这一轮回报（C1-e，不加锁）。
- P-d 还没做：大约 34 个工具仍整份进提示词，低频工具没有延迟加载。
- **气泡与待审批卡的次序变了**：为了让流式输出不再整屏重画，气泡现在是列表的兄弟节点，和待审批卡同时出现时从「气泡 → 审批」变成「审批 → 气泡」。内容不变，只是上下顺序。
- **卡住的行只能抓到「运行时推不动的」**：卡在一次很长的模型调用里的行不会报（那是 worker 轮次静默那条，另算）；入口只在「设置 → 关于」，没有全局角标。
- **技能保存不受安全预设管控**：`skill_save` 不在 `capabilityOf()` 映射里（与记忆写入一致）；以后要管控得新增 capability。
- **工具描述的压缩（T-f）本版未做**：规格要求先有真模型评测表，而评测需要一台配了 provider 的机器跑一次（`npm run prompt:eval -- --require-model`）。没有评测就改工具描述是拿行为赌博。
- **前端余量很薄**：首屏 229.1 KiB / 硬线 231.4，下一批动前端的改动必须先还债（`budget.json` 上限不调）。

## v0.2.0 — 2026-11-10

### 更新内容

- 协作模型换成三层：**传话**（`send_message`，不派人）／**工单会话**（`assign_task` 在对方 Bot 的工单会话里
  执行）／**私有分身**（`spawn_subagent`，只有父会话看得见）。工单的执行会话和 Bot 的 DM 分开，不再互相打断。
- 工具栏、卡片、回执的文案跟着三层模型改写：谁在替谁干活、任务跑到哪一步，看得更清楚。
- 关于页出现「检查更新」与服务端缓存的更新角标（10 分钟，失败 60 秒）。
