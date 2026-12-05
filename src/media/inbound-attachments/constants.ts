/** A pasted block longer than this is stored as a file. The model reads it by path. */
export const PASTE_FILE_CHARS = 4000;
export const MAX_ATTACHMENTS = 8;
export const MAX_IMAGE_INPUT_BYTES = 20 * 1024 * 1024;
export const MAX_TEXT_BYTES = 500 * 1024 * 1024;
export const MAX_DOCUMENT_BYTES = 500 * 1024 * 1024;
export const MAX_TOTAL_ATTACHMENTS_BYTES = 1024 * 1024 * 1024;
export const TEXT_PROBE_BYTES = 64 * 1024;

export const IMAGE_MIME = new Map<string, string>([
  ['image/png', 'image/png'],
  ['image/jpeg', 'image/jpeg'],
  ['image/jpg', 'image/jpeg'],
  ['image/gif', 'image/gif'],
  ['image/webp', 'image/webp'],
  ['image/heic', 'image/heic'],
  ['image/heif', 'image/heif'],
  ['image/bmp', 'image/bmp'],
  ['image/x-ms-bmp', 'image/bmp'],
  ['image/x-bmp', 'image/bmp'],
  ['image/tiff', 'image/tiff'],
  ['image/avif', 'image/avif'],
]);

export const IMAGE_EXT = new Map<string, string>([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'],
  ['.webp', 'image/webp'],
  ['.heic', 'image/heic'],
  ['.heif', 'image/heif'],
  ['.bmp', 'image/bmp'],
  ['.tiff', 'image/tiff'],
  ['.tif', 'image/tiff'],
  ['.avif', 'image/avif'],
]);

export const TEXT_EXT = new Set([
  '.txt', '.md', '.markdown', '.json', '.jsonl', '.csv', '.tsv', '.yaml', '.yml', '.xml',
  '.html', '.htm', '.css', '.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.py', '.go', '.rs',
  '.java', '.rb', '.php', '.sh', '.bash', '.zsh', '.sql', '.log', '.toml', '.ini', '.env',
  '.vue', '.svelte', '.c', '.h', '.cpp', '.hpp', '.cc', '.cs', '.kt', '.swift', '.lua',
  '.diff', '.patch', '.tex', '.rst', '.svg', '.graphql', '.prisma',
]);

export const DOCUMENT_EXT = new Map<string, string>([
  ['.pdf', 'application/pdf'],
  ['.ppt', 'application/vnd.ms-powerpoint'],
  ['.pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
  ['.doc', 'application/msword'],
  ['.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  ['.xls', 'application/vnd.ms-excel'],
  ['.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  ['.rtf', 'application/rtf'],
  ['.odt', 'application/vnd.oasis.opendocument.text'],
  ['.ods', 'application/vnd.oasis.opendocument.spreadsheet'],
  ['.odp', 'application/vnd.oasis.opendocument.presentation'],
  ['.epub', 'application/epub+zip'],
  ['.zip', 'application/zip'],
  ['.tar', 'application/x-tar'],
  ['.gz', 'application/gzip'],
  ['.tgz', 'application/gzip'],
  ['.7z', 'application/x-7z-compressed'],
  ['.rar', 'application/vnd.rar'],
  ['.bz2', 'application/x-bzip2'],
  ['.xz', 'application/x-xz'],
  ['.eml', 'message/rfc822'],
  ['.sqlite', 'application/vnd.sqlite3'],
  ['.db', 'application/vnd.sqlite3'],
  ['.parquet', 'application/vnd.apache.parquet'],
]);

const DOCUMENT_MIME_ALIASES = new Map<string, string>([
  ['application/x-mspowerpoint', '.ppt'],
  ['application/x-zip-compressed', '.zip'],
  ['application/x-gzip', '.gz'],
  ['text/rtf', '.rtf'],
  ['application/x-rar-compressed', '.rar'],
  ['application/x-sqlite3', '.sqlite'],
  ['application/x-parquet', '.parquet'],
]);

export const DOCUMENT_MIME_TO_EXT = (() => {
  const map = new Map<string, string>();
  for (const [ext, mime] of DOCUMENT_EXT) {
    if (!map.has(mime)) map.set(mime, ext);
  }
  for (const [mime, ext] of DOCUMENT_MIME_ALIASES) {
    if (!map.has(mime)) map.set(mime, ext);
  }
  return map;
})();

export const DOCUMENT_MIME = new Set<string>([
  ...DOCUMENT_EXT.values(),
  ...DOCUMENT_MIME_ALIASES.keys(),
]);

export const VIDEO_EXT = new Map<string, string>([
  ['.mp4', 'video/mp4'],
  ['.m4v', 'video/mp4'],
  ['.mov', 'video/quicktime'],
  ['.webm', 'video/webm'],
  ['.mkv', 'video/x-matroska'],
  ['.ogv', 'video/ogg'],
  ['.avi', 'video/x-msvideo'],
]);

export const BINARY_EXT = new Set([
  '.exe', '.dll', '.so', '.dylib', '.bin', '.o', '.a', '.lib', '.obj',
  '.class', '.pyc', '.pyo', '.wasm', '.msi', '.dmg', '.iso', '.img',
  '.pkg', '.deb', '.rpm', '.apk', '.ipa', '.com', '.scr',
]);

export const TEXT_APPLICATION_MIME = new Set([
  'application/json',
  'application/xml',
  'application/javascript',
  'application/typescript',
  'application/x-yaml',
  'application/sql',
  'image/svg+xml',
]);
