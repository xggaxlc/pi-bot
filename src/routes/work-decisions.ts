// 决定卡的回答（C1-d / D148）：`POST /api/work/:id/decisions/:progressId`。
//
// 这里只有路由：校验、幂等（`BEGIN IMMEDIATE` + 表主键）、把回答送进提问会话都在 `Platform.answerWorkDecision`。
// 与现有写路由一样只过 `write-guard`（Origin + Content-Type），没有用户令牌。
import type { Hono } from 'hono';
import { arr, obj, opt, str } from '@earendil-works/pi-schema';
import type { WorkDecisions } from '../runtime/work-decisions.js';
import { parseJsonBody } from './http.js';

export interface WorkDecisionsRouteDeps {
  answerWorkDecision: WorkDecisions['answerWorkDecision'];
}

const answerWorkDecisionQuestionSchema = obj({
  questionId: str(),
  optionId: opt(str()),
  optionIds: opt(arr(str())),
  text: opt(str()),
});

const answerWorkDecisionSchema = obj({
  optionId: opt(str()),
  optionIds: opt(arr(str())),
  text: opt(str()),
  answers: opt(arr(answerWorkDecisionQuestionSchema)),
});

export function registerWorkDecisions(app: Hono, platform: WorkDecisionsRouteDeps): void {
  app.post('/api/work/:id/decisions/:progressId', async (c) => {
    const body = await parseJsonBody(c, answerWorkDecisionSchema, { fallback: {} });
    const result = await platform.answerWorkDecision({
      workId: c.req.param('id'),
      progressId: c.req.param('progressId'),
      optionId: body.optionId,
      optionIds: body.optionIds,
      text: body.text,
      answers: body.answers,
    });
    return c.json(result.body, result.status as 200);
  });
}
