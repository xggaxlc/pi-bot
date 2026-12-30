import { UPLOADS_ARCHIVE_MAX_RATIO } from './constants.js';

export interface BotsArchiveSizes {
  total: number;
  withoutUploads: number;
  metadataOnly: number;
}

export interface BotsArchivePlanInput {
  sizes: BotsArchiveSizes;
  uploadsTotalBytes: number;
  quotaMb: number;
  uploadsArchiveMaxBytes: number;
}

export interface BotsArchivePlan {
  quotaBytes: number;
  limitBytes: number;
  /** Share of `quotaBytes` used by `uploads/` alone. */
  ratio: number;
  /** Share of `quotaBytes` used by the whole `bots/` tree. */
  botsRatio: number;
  overUploadsCap: boolean;
  overRatio: boolean;
  overQuota: boolean;
  /** Whether `uploads/` is allowed by quota and the absolute archive cap (ignores disk pressure). */
  includesUploads: boolean;
  /** Quota alone forces metadata-only (`withoutUploads` exceeds `UPLOADS_ARCHIVE_MAX_RATIO` of quota). */
  quotaMetadataOnly: boolean;
  /**
   * Bots archive bytes when disk space does not force further degradation: `total` with uploads,
   * `withoutUploads` when uploads are omitted by cap/quota, or `metadataOnly` when quota omits `home/` too.
   */
  normalArchiveBytes: number;
}

/**
 * Single source of truth for which parts of `bots/` go into the daily archive and how big that archive is,
 * shared by the pre-backup space gate (`prepareDailyBackupSpace` estimate) and `archiveBots`.
 */
export function planBotsArchive(input: BotsArchivePlanInput): BotsArchivePlan {
  const { sizes } = input;
  const quotaBytes = input.quotaMb * 1024 * 1024;
  const ratio = quotaBytes > 0 ? input.uploadsTotalBytes / quotaBytes : 0;
  const limitBytes = quotaBytes > 0 ? quotaBytes * UPLOADS_ARCHIVE_MAX_RATIO : 0;
  const botsRatio = quotaBytes > 0 ? sizes.total / quotaBytes : 0;
  const overUploadsCap = input.uploadsTotalBytes > input.uploadsArchiveMaxBytes;
  const overRatio = quotaBytes > 0 && (ratio > UPLOADS_ARCHIVE_MAX_RATIO || botsRatio > UPLOADS_ARCHIVE_MAX_RATIO);
  const overQuota = overRatio || overUploadsCap;
  const includesUploads = !overQuota;
  const quotaMetadataOnly = quotaBytes > 0 && sizes.withoutUploads > limitBytes;
  const normalArchiveBytes = quotaMetadataOnly ? sizes.metadataOnly : includesUploads ? sizes.total : sizes.withoutUploads;
  return {
    quotaBytes,
    limitBytes,
    ratio,
    botsRatio,
    overUploadsCap,
    overRatio,
    overQuota,
    includesUploads,
    quotaMetadataOnly,
    normalArchiveBytes,
  };
}
