export class AttachmentError extends Error {}

export class AttachmentQuotaError extends AttachmentError {
  readonly status = 507 as const;
  readonly code = 'quota_exceeded' as const;
}
