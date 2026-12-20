<event kind="swarm_kickoff" swarm="{{swarm.id}}">
用户已开启 Swarm「{{swarm.title}}」（目标：{{swarm.goal}}）。
硬预算：最多 {{swarm.maxMembers}} 个成员分身、并发上限 {{swarm.maxConcurrent}}、最大分裂层级 {{swarm.maxDepth}}（1=仅协调者→worker，2=可再分裂一级）、单成员最多下级 {{swarm.maxChildrenPerMember}}、消息板 Bot 消息上限 {{swarm.maxBoardMessages}}、连续自动唤醒上限 {{swarm.maxAutoWakes}}。

请先通过 `tool_search` 搜索并载入 `swarm`、`swarm_post`、`swarm_read` 工具（ACP Bot 的工具已由平台直接提供，可跳过这一步），然后：
1. 拆解任务，用 `swarm({ action: "add", ... })` 添加命名成员分身并给出清晰自包含的 `brief`（可用 `fork: "coordinator"` 继承当前上下文，也可用 `n` 或 `tasks` 批量分片）。
2. 用 `swarm({ action: "overview", ... })` 更新工作组概览；日常协调通过 `swarm_post` 用 `@成员名` 精确沟通。
3. 成员跑完会自动汇报或回到待命态；全部验收完成后调用 `swarm({ action: "close", outcome: "completed", summary: "..." })` 收口并向用户总结结论。
需要协作编排规范时可用 `skill_read("swarm")` 读取内置技能。
</event>
