/** Every timeout, back-off and size limit of the Feishu group access. */
export const FEISHU_LIMITS = {
  backoffMs: [5_000, 30_000, 120_000] as readonly number[],
  /** Feishu de-duplicates a uuid for one hour; stop five minutes early. */
  uuidWindowMs: 55 * 60_000,
  /** A finished reply waits this long for an unfinished earlier one, then goes first. */
  orderGraceMs: 60_000,
  noticeMs: 2 * 60_000,
  queueMaxMs: 2 * 60 * 60_000,
  withdrawGraceMs: 30_000,
  /** The same failure of the intake lane (new topic, submission) is tried again more and more slowly. */
  intakeBackoffMs: [2_000, 4_000, 8_000, 16_000, 32_000, 60_000] as readonly number[],
  /** A new topic that is not open after this long is shown on the web. */
  topicOverdueMs: 30_000,
  partChars: 4_000,
  maxParts: 5,
  /** Names are decoration: a slow lookup must not hold up the messages. */
  memberNameMs: 5_000,
  /** Longer than the adapter's own 15 s HTTP timeout, so this only ends a call that hangs; the result is unknown. */
  sendMs: 20_000,
  /** Shutdown does not wait longer than this for a hanging call; the next start recovers its row. */
  stopMs: 5_000,
  retentionMs: 30 * 24 * 60 * 60_000,
  /** Backoff, notices, expiry and stale marks; turn ends kick the lanes directly. */
  tickMs: 5_000,
};
export type FeishuLimits = typeof FEISHU_LIMITS;
