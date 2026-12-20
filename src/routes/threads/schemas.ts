import { arr, bool, int, obj, oneOf, opt, str } from '@earendil-works/pi-schema';

export const editQueueItemSchema = obj({
  text: opt(str()),
  removeImageNames: opt(arr(str())),
  removeImageUrls: opt(arr(str())),
  keepImageUrls: opt(arr(str())),
});

export const archiveThreadSchema = obj({
  archived: opt(bool()),
});

export const resetThreadSchema = obj({
  handoff: opt(str()),
  swarmAction: opt(oneOf(['pause', 'cancel'] as const)),
});

const existingAttachmentSchema = obj({
  name: str(),
  kind: oneOf(['image', 'video', 'text', 'file'] as const),
  url: str(),
});

const queueEditAnchorSchema = obj({
  leadingIds: arr(str()),
  trailingIds: arr(str()),
});

export const reinsertQueueItemSchema = obj({
  text: opt(str()),
  mode: opt(oneOf(['steer', 'followUp'] as const)),
  existingAttachments: opt(arr(existingAttachmentSchema)),
  stagedUploads: opt(arr(str())),
  replyToEntryId: opt(str()),
  anchor: opt(queueEditAnchorSchema),
  onlyIfBusy: opt(bool()),
});

export const sendMessageSchema = obj({
  text: opt(str()),
  mode: opt(oneOf(['steer', 'followUp', 'interrupt'] as const)),
  threadId: opt(str()),
  replyToEntryId: opt(str()),
  stagedUploads: opt(arr(str())),
  existingAttachments: opt(arr(existingAttachmentSchema)),
  clientSubmissionId: opt(str()),
});

export const markReadSchema = obj({
  seq: int({ minimum: 0 }),
});

export const updateTodosSchema = obj({
  action: oneOf(['toggle', 'start', 'complete', 'pending', 'remove', 'clear_completed', 'clear'] as const),
  id: opt(str()),
});

export const threadAgentSchema = obj(
  {
    model: opt(obj({ provider: str(), modelId: str() }, { open: true })),
    thinkingLevel: opt(oneOf(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const)),
  },
  { open: true },
);
