const EXTENSION_MIME_MAP: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  svg: 'image/svg+xml',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  pdf: 'application/pdf',
  json: 'application/json',
  txt: 'text/plain',
  md: 'text/markdown',
  csv: 'text/csv',
  html: 'text/html',
  css: 'text/css',
  js: 'text/javascript',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  mkv: 'video/x-matroska',
  m4v: 'video/x-m4v',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  zip: 'application/zip',
  gz: 'application/gzip',
  tar: 'application/x-tar',
};

export function inferContentType(keyOrFileName: string, explicitMime?: string): string {
  const trimmedMime = explicitMime?.trim();
  if (trimmedMime) {
    return trimmedMime;
  }

  const clean = keyOrFileName.replace(/\/+$/, '');
  const dotIdx = clean.lastIndexOf('.');
  if (dotIdx >= 0 && dotIdx < clean.length - 1) {
    const ext = clean.slice(dotIdx + 1).toLowerCase();
    const mapped = EXTENSION_MIME_MAP[ext];
    if (mapped) {
      return mapped;
    }
  }

  return 'application/octet-stream';
}

const SAFE_PREVIEWABLE_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/avif',
  'image/bmp',
  'image/x-icon',
]);

export function isPreviewableImage(mimeType: string): boolean {
  return SAFE_PREVIEWABLE_IMAGE_MIMES.has(mimeType);
}

export function isPreviewablePdf(mimeType: string): boolean {
  return mimeType === 'application/pdf';
}

const VIDEO_EXTENSIONS = new Set(['mp4', 'webm', 'mov', 'mkv', 'm4v']);

export function isVideoObject(keyOrFileName: string, explicitMime?: string): boolean {
  const mime = inferContentType(keyOrFileName, explicitMime);
  if (mime.startsWith('video/')) {
    return true;
  }
  const clean = keyOrFileName.replace(/\/+$/, '');
  const dotIdx = clean.lastIndexOf('.');
  if (dotIdx >= 0 && dotIdx < clean.length - 1) {
    const ext = clean.slice(dotIdx + 1).toLowerCase();
    return VIDEO_EXTENSIONS.has(ext);
  }
  return false;
}

export function normalizePrefix(prefix: string): string {
  const trimmed = prefix.trim().replace(/^\/+/, '');
  if (!trimmed) {
    return '';
  }
  return trimmed.endsWith('/') ? trimmed : `${trimmed}/`;
}

export function splitPrefixSegments(prefix: string): string[] {
  const normalized = normalizePrefix(prefix);
  if (!normalized) {
    return [];
  }
  return normalized.slice(0, -1).split('/').filter(Boolean);
}

export function getParentPrefix(prefix: string): string {
  const segments = splitPrefixSegments(prefix);
  if (segments.length <= 1) {
    return '';
  }
  return `${segments.slice(0, -1).join('/')}/`;
}

export function getRelativeDisplayName(fullKeyOrFolder: string, currentPrefix: string): string {
  if (currentPrefix && fullKeyOrFolder.startsWith(currentPrefix)) {
    return fullKeyOrFolder.slice(currentPrefix.length);
  }
  return fullKeyOrFolder;
}

export function getObjectFileName(key: string): string {
  const withoutTrailing = key.replace(/\/+$/, '');
  const slashIdx = withoutTrailing.lastIndexOf('/');
  return slashIdx >= 0 ? withoutTrailing.slice(slashIdx + 1) : withoutTrailing;
}

export function sanitizeUploadKey(prefix: string, rawFileName: string): string {
  const normalizedPrefix = normalizePrefix(prefix);
  let cleanedName = '';
  for (let i = 0; i < rawFileName.length; i++) {
    const code = rawFileName.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      cleanedName += '_';
    } else {
      cleanedName += rawFileName[i];
    }
  }
  cleanedName = cleanedName
    .replace(/\\/g, '_')
    .replace(/\/+/g, '_')
    .replace(/\.\.+/g, '_')
    .trim();

  if (!cleanedName || cleanedName === '.' || cleanedName === '..') {
    cleanedName = 'file';
  }
  return `${normalizedPrefix}${cleanedName}`;
}
