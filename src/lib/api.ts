import type { FileItem, UploadOptions, UploadResult } from './types';

export class ApiError extends Error {
  status: number;
  data: unknown;

  constructor(message: string, status: number, data?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.data = data;
  }
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body && !(init.body instanceof FormData) && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  const response = await fetch(path, {
    credentials: 'include',
    ...init,
    headers,
  });
  const text = await response.text();
  let data: unknown = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }
  if (!response.ok) {
    const message =
      typeof data === 'object' && data && 'error' in data
        ? String((data as { error: unknown }).error)
        : `Request failed (${response.status})`;
    throw new ApiError(message, response.status, data);
  }
  return data as T;
}

export const api = {
  get<T>(path: string) {
    return request<T>(path);
  },
  postForm<T>(path: string, form: FormData, method: 'POST' | 'DELETE' = 'POST') {
    return request<T>(path, { method, body: form });
  },
  post<T>(path: string, body?: unknown) {
    return request<T>(path, {
      method: 'POST',
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  },
  put<T>(path: string, body: unknown) {
    return request<T>(path, { method: 'PUT', body: JSON.stringify(body) });
  },
  putFile<T>(path: string, file: File) {
    return request<T>(path, {
      method: 'PUT',
      body: file,
      headers: { 'Content-Type': file.type || 'application/octet-stream', 'If-None-Match': '*' },
    });
  },
  patch<T>(path: string, body?: unknown) {
    return request<T>(path, {
      method: 'PATCH',
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  },
  delete<T>(path: string, body?: unknown) {
    return request<T>(path, {
      method: 'DELETE',
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  },
};

function safeHeaderValue(value: string) {
  return /^[\x20-\x7E]*$/.test(value) ? value : value.replace(/[^\x20-\x7E]/g, '_');
}

function uploadHeaders(file: File, options: UploadOptions) {
  const headers: Record<string, string> = {
    'x-zipline-original-name': 'true',
    'x-zipline-format': options.filenameMode === 'original' ? 'name' : 'random',
    'x-nimbus-strip-metadata': options.stripMetadata === false ? 'false' : 'true',
  };
  if (options.encrypt !== undefined) headers['x-nimbus-encrypt'] = String(options.encrypt);
  if (options.deletesAt) headers['x-zipline-deletes-at'] = options.deletesAt;
  if (options.maxViews && options.maxViews > 0) {
    headers['x-zipline-max-views'] = String(options.maxViews);
  }
  if (options.password) headers['x-zipline-password'] = safeHeaderValue(options.password);
  if (options.folderId) headers['x-zipline-folder'] = options.folderId;
  if (file.type) headers['x-zipline-p-content-type'] = file.type;
  return headers;
}

function parseXhr<T>(xhr: XMLHttpRequest): T {
  let data: unknown = null;
  if (xhr.responseText) {
    try {
      data = JSON.parse(xhr.responseText);
    } catch {
      data = xhr.responseText;
    }
  }
  if (xhr.status < 200 || xhr.status >= 300) {
    const message =
      typeof data === 'object' && data && 'error' in data
        ? String((data as { error: unknown }).error)
        : `Upload failed (${xhr.status})`;
    throw new ApiError(message, xhr.status, data);
  }
  return data as T;
}

function sendXhr<T>({
  url,
  form,
  headers,
  onProgress,
}: {
  url: string;
  form: FormData;
  headers: Record<string, string>;
  onProgress?: (percent: number) => void;
}) {
  return new Promise<T>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', url);
    xhr.withCredentials = true;
    for (const [key, value] of Object.entries(headers)) {
      try {
        xhr.setRequestHeader(key, value);
      } catch (error) {
        reject(error);
        return;
      }
    }
    xhr.upload.addEventListener('progress', (event) => {
      if (event.lengthComputable && onProgress) {
        onProgress(Math.round((event.loaded / event.total) * 100));
      }
    });
    xhr.addEventListener('load', () => {
      try {
        resolve(parseXhr<T>(xhr));
      } catch (error) {
        reject(error);
      }
    });
    xhr.addEventListener('error', () => reject(new ApiError('Network error during upload', 0)));
    xhr.addEventListener('abort', () => reject(new ApiError('Upload cancelled', 0)));
    xhr.send(form);
  });
}

function ensureUpload(result: UploadResult) {
  if (!result?.files?.length) {
    throw new ApiError('The server accepted the upload but returned no file', 500, result);
  }
  return result;
}

export interface FolderDropUploadResult {
  files: FileItem[];
  urls: string[];
  stopped?: string | null;
  folder: {
    name: string;
    uploadedFiles: number;
    maxFiles: number;
    closesAt: string | null;
    open: boolean;
  };
}

export async function uploadFolderDropFile(
  token: string,
  file: File,
  onProgress: (percent: number) => void,
): Promise<FolderDropUploadResult> {
  const form = new FormData();
  form.append('file', file, file.name);
  return sendXhr<FolderDropUploadResult>({
    url: `/api/public/folders/${encodeURIComponent(token)}/upload`,
    form,
    headers: {
      'x-zipline-original-name': 'true',
      'x-zipline-format': 'name',
      'x-nimbus-strip-metadata': 'true',
    },
    onProgress,
  });
}

export async function uploadFile(
  file: File,
  options: UploadOptions,
  onProgress: (percent: number) => void,
  chunkSize = 4 * 1024 * 1024,
): Promise<UploadResult> {
  if (file.size > chunkSize) {
    return uploadChunked(file, options, onProgress, chunkSize);
  }

  const form = new FormData();
  form.append('file', file, file.name);
  const result = await sendXhr<UploadResult>({
    url: '/api/upload',
    form,
    headers: uploadHeaders(file, options),
    onProgress,
  });
  return ensureUpload(result);
}

async function uploadChunked(
  file: File,
  options: UploadOptions,
  onProgress: (percent: number) => void,
  chunkSize: number,
) {
  const chunks = Math.max(1, Math.ceil(file.size / chunkSize));
  let token = '';
  let lastResult: UploadResult | null = null;

  for (let index = 0; index < chunks; index += 1) {
    const start = index * chunkSize;
    const end = Math.min(file.size, start + chunkSize);
    const blob = file.slice(start, end);
    const form = new FormData();
    form.append('file', new File([blob], `chunk-${index + 1}`, { type: file.type }), `chunk-${index + 1}`);
    const headers: Record<string, string> = {
      ...uploadHeaders(file, options),
      'Content-Range': `bytes ${start}-${end - 1}/${file.size}`,
      'x-zipline-p-content-length': String(file.size),
      'x-zipline-p-content-type': file.type || 'application/octet-stream',
      'x-zipline-p-filename': safeHeaderValue(file.name),
      'x-zipline-p-lastchunk': String(end === file.size),
    };
    if (token) headers['x-zipline-p-token'] = token;

    const result = await sendXhr<UploadResult & { partialToken?: string }>({
      url: '/api/upload/partial',
      form,
      headers,
      onProgress: (chunkPercent) => {
        const overall = ((index + chunkPercent / 100) / chunks) * 100;
        onProgress(Math.min(99, Math.round(overall)));
      },
    });
    lastResult = result;
    if (!result.partialSuccess) {
      onProgress(100);
      return ensureUpload(result);
    }
    if (!result.partialToken) {
      throw new ApiError('Chunk accepted without a continuation token', 500, result);
    }
    token = result.partialToken;
  }

  if (lastResult?.partialSuccess) {
    throw new ApiError('Upload finished without a completed file', 500, lastResult);
  }
  return ensureUpload(lastResult as UploadResult);
}

export function sharexConfig(baseUrl: string, token: string) {
  return {
    Version: '17.0.0',
    Name: 'Nimbus',
    DestinationType: 'ImageUploader, FileUploader',
    RequestMethod: 'POST',
    RequestURL: `${baseUrl.replace(/\/+$/, '')}/api/upload`,
    Headers: {
      Authorization: token,
      'x-zipline-original-name': 'true',
      'x-zipline-format': 'random',
    },
    Body: 'MultipartFormData',
    FileFormName: 'file',
    URL: '{json:files[0].url}',
    ThumbnailURL: '{json:files[0].thumbnailUrl}',
    DeletionURL: '',
    ErrorMessage: '{json:error}',
  };
}

export function curlSnippet(baseUrl: string, token: string) {
  return `curl -X POST "${baseUrl.replace(/\/+$/, '')}/api/upload" \\
  -H "Authorization: ${token}" \\
  -H "x-zipline-original-name: true" \\
  -F "file=@screenshot.png"`;
}

export function chunkSnippet(baseUrl: string, token: string) {
  const root = baseUrl.replace(/\/+$/, '');
  return `# 1. Send the first chunk
curl -X POST "${root}/api/upload/partial" \\
  -H "Authorization: ${token}" \\
  -H "Content-Range: bytes 0-4194303/10485760" \\
  -H "x-zipline-p-content-length: 10485760" \\
  -H "x-zipline-p-content-type: video/mp4" \\
  -H "x-zipline-p-filename: clip.mp4" \\
  -H "x-zipline-p-lastchunk: false" \\
  -F "file=@chunk-1"

# 2. Continue with the returned partialToken
curl -X POST "${root}/api/upload/partial" \\
  -H "Authorization: ${token}" \\
  -H "Content-Range: bytes 4194304-10485759/10485760" \\
  -H "x-zipline-p-lastchunk: true" \\
  -H "x-zipline-p-token: <partialToken>" \\
  -F "file=@chunk-2"`;
}


export async function compressImageFile(
  file: File,
  mode: 'balanced' | 'small',
): Promise<{ file: File; before: number; after: number; compressed: boolean }> {
  if (!file.type.startsWith('image/') || ['image/gif', 'image/svg+xml'].includes(file.type)) {
    return { file, before: file.size, after: file.size, compressed: false };
  }
  const maxDimension = mode === 'small' ? 1920 : 2560;
  const quality = mode === 'small' ? 0.65 : 0.82;
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    return { file, before: file.size, after: file.size, compressed: false };
  }
  const scale = Math.min(1, maxDimension / Math.max(bitmap.width, bitmap.height));
  const width = Math.max(1, Math.round(bitmap.width * scale));
  const height = Math.max(1, Math.round(bitmap.height * scale));
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d');
  if (!context) {
    bitmap.close();
    return { file, before: file.size, after: file.size, compressed: false };
  }
  context.drawImage(bitmap, 0, 0, width, height);
  bitmap.close();
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/webp', quality));
  if (!blob || blob.size >= file.size) {
    return { file, before: file.size, after: file.size, compressed: false };
  }
  const base = file.name.replace(/\.[^.]+$/, '') || 'image';
  const next = new File([blob], `${base}.webp`, { type: 'image/webp', lastModified: Date.now() });
  return { file: next, before: file.size, after: next.size, compressed: true };
}
