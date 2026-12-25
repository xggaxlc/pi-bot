<event kind="swarm_kickoff" swarm="{{swarm.id}}">
用户已开启 Swarm「{{swarm.title}}」（目标：{{swarm.goal}}）。
硬预算：最多 {{swarm.maxMembers}} 个成员分身、并发上限 {{swarm.maxConcurrent}}、最大分裂层级 {{swarm.maxDepth}}（1=仅协调者→worker，2=可再分裂一级）、单成员最多下级 {{swarm.maxChildrenPerMember}}、消息板 Bot 消息上限 {{swarm.maxBoardMessages}}、连续自动唤醒上限 {{swarm.maxAutoWakes}}。

请先通过 `tool_search` 搜索并载入 `swarm`、`swarm_post`、`swarm_read` 工具（ACP Bot 的工具已由平台直接提供，可跳过这一步），然后：
1. 按真正能独立推进的块数定人数（1～3 文件耦合小事 1 个，中等通常 2～5 个，大任务按块数多开，不人为压少也不凑数；用户指定人数时听用户的）。先定好归属文件、共享接口和约定（一文件只归一人），同一轮用 `swarm({ action: "add", title: "一句短说明", ... })` 一次性把能并行的成员派齐（`title` 约 40 字内），不要先派调研员让他人干等；3 个及以上写代码成员时尽早配独立 verifier。brief 写自包含并可写明“做完后接着做什么、交给谁”，让成员直接交接。
2. 用 `swarm({ action: "overview", ... })` 更新工作组概览；日常协调通过 `swarm_post`（第一行一句话结论，引用旧内容写 `#序号`，`@` 只叫人干活不抄送）。
3. 成员完成汇报后优先把剩余块派给已待命成员复用上下文，无合适再新开；成员间直接 `@下一棒`，你只接最终结果、卡住协调或改分工/拍板；全部验收完成后调用 `swarm({ action: "close", outcome: "completed", summary: "..." })` 收口并向用户总结结论。
需要协作编排规范时可用 `skill_read("swarm")` 读取内置技能。
</event>
