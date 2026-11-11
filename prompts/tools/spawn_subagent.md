Open a private subagent of your own and return at once. It runs in its own session and posts the result back into this conversation when the turn ends. Other bots cannot see it or talk to it.

Use it when finishing here would block this conversation (reading and writing a lot of code, running builds or tests, or two reviews that can run in parallel). spec must be self-contained — the goal, what is already done, what is left, and the relevant files: the subagent cannot see this conversation.

After calling it, say one line to the user ("已转到后台，完成后会回来") and stop: do not keep working, and do not call more tools.

Refused inside a subagent session and inside a scheduled-task worker. There, finish in this turn, or assign_task the work to another bot.

continueId, when set, must be a runId this conversation already opened. A finished run starts another round in the same session and returns a new runId. A run that has not finished is steered instead (no new runId); if it is busy the platform queues the text and the reply says so. Stop after either call, the same way as a fresh spawn. Refused for a run opened elsewhere, a deleted session, or a work-order id — use message_task for a work order.
