import type {
  AudioPipelineOutput,
  ExecutionTarget,
  ImagePipelineOptions,
  StructuredDocumentResult,
  WorkerProgressEvent,
} from '../types/alkyvo';

export interface RunAudioWorkerRequest {
  type: 'RUN_AUDIO';
  requestId: string;
  audioBytes?: ArrayBuffer;
  pcm16kBuffer?: ArrayBuffer;
  pcm16kLength?: number;
  durationSecsHint?: number;
  blake3HashHint?: string;
  preferWebGpu: boolean;
  modelId?: string;
  language?: string;
  offsetMs?: number;
  maxCharsPerLine?: number;
  nodeIds?: {
    decode?: string;
    whisper?: string;
    srt?: string;
    summary?: string;
  };
}

export interface RunImageWorkerRequest {
  type: 'RUN_IMAGE';
  requestId: string;
  imageBytes: ArrayBuffer;
  mimeType: string;
  options: ImagePipelineOptions;
  preferWebGpu: boolean;
  modelId?: string;
  nodeIds?: {
    decode?: string;
    cutout?: string;
    transform?: string;
    encode?: string;
  };
}

export interface RecomposeImageWorkerRequest {
  type: 'RECOMPOSE_IMAGE';
  requestId: string;
  originalBytes: ArrayBuffer;
  mimeType: string;
  maskAlphaBuffer: ArrayBuffer;
  maskWidth: number;
  maskHeight: number;
  options: ImagePipelineOptions;
  blake3HashHint?: string;
}

export interface RunDocumentParseWorkerRequest {
  type: 'RUN_DOCUMENT_PARSE';
  requestId: string;
  rawText: string;
  documentBytesForHash?: ArrayBuffer;
  nodeId?: string;
}

export type MediaWorkerRequest =
  | RunAudioWorkerRequest
  | RunImageWorkerRequest
  | RecomposeImageWorkerRequest
  | RunDocumentParseWorkerRequest;

export interface WorkerImageResultPayload {
  blake3_hash: string;
  target: ExecutionTarget;
  model_id: string;
  elapsed_ms: number;
  original_width: number;
  original_height: number;
  output_width: number;
  output_height: number;
  output_buffer: ArrayBuffer;
  output_mime: string;
  mask_buffer?: ArrayBuffer;
  mask_width?: number;
  mask_height?: number;
}

export interface WorkerDocumentParsePayload {
  blake3_hash?: string;
  structured: StructuredDocumentResult;
  elapsed_ms: number;
}

export type MediaWorkerResponse =
  | {
      type: 'PROGRESS';
      requestId: string;
      event: WorkerProgressEvent;
    }
  | {
      type: 'RESULT_AUDIO';
      requestId: string;
      payload: AudioPipelineOutput;
    }
  | {
      type: 'RESULT_IMAGE';
      requestId: string;
      payload: WorkerImageResultPayload;
    }
  | {
      type: 'RESULT_DOCUMENT_PARSE';
      requestId: string;
      payload: WorkerDocumentParsePayload;
    }
  | {
      type: 'ERROR';
      requestId: string;
      error: string;
    };

export function toStandaloneArrayBuffer(view: Uint8Array | Float32Array): ArrayBuffer {
  if (
    view.buffer instanceof ArrayBuffer &&
    view.byteOffset === 0 &&
    view.byteLength === view.buffer.byteLength
  ) {
    return view.buffer;
  }
  const copy = new Uint8Array(view.byteLength);
  copy.set(new Uint8Array(view.buffer, view.byteOffset, view.byteLength));
  return copy.buffer;
}

export function cloneToArrayBuffer(view: Uint8Array | Float32Array): ArrayBuffer {
  const copy = new Uint8Array(view.byteLength);
  copy.set(new Uint8Array(view.buffer, view.byteOffset, view.byteLength));
  return copy.buffer;
}

export function readEncodedImageDimensions(
  bytes: Uint8Array,
): { width: number; height: number } | null {
  if (bytes.byteLength < 24) {
    return null;
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A + IHDR at offset 16
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const width = view.getUint32(16, false);
    const height = view.getUint32(20, false);
    if (width > 0 && height > 0) {
      return { width, height };
    }
  }

  // WebP: RIFF....WEBP
  if (
    bytes.byteLength >= 30 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    const chunk = String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15]);
    if (chunk === 'VP8X') {
      const width = 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16));
      const height = 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16));
      return { width, height };
    }
    if (chunk === 'VP8L' && bytes[20] === 0x2f) {
      const b0 = bytes[21];
      const b1 = bytes[22];
      const b2 = bytes[23];
      const b3 = bytes[24];
      const width = 1 + (((b1 & 0x3f) << 8) | b0);
      const height = 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6));
      return { width, height };
    }
    if (chunk === 'VP8 ' && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
      const width = (bytes[26] | (bytes[27] << 8)) & 0x3fff;
      const height = (bytes[28] | (bytes[29] << 8)) & 0x3fff;
      return { width, height };
    }
  }

  // JPEG: FF D8 ... SOF marker
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 < bytes.byteLength) {
      if (bytes[offset] !== 0xff) {
        offset++;
        continue;
      }
      const marker = bytes[offset + 1];
      if (marker === 0xff) {
        offset++;
        continue;
      }
      if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) {
        offset += 2;
        continue;
      }
      const segLen = (bytes[offset + 2] << 8) | bytes[offset + 3];
      const isSof =
        marker >= 0xc0 &&
        marker <= 0xcf &&
        marker !== 0xc4 &&
        marker !== 0xc8 &&
        marker !== 0xcc;
      if (isSof && offset + 8 < bytes.byteLength) {
        const height = (bytes[offset + 5] << 8) | bytes[offset + 6];
        const width = (bytes[offset + 7] << 8) | bytes[offset + 8];
        if (width > 0 && height > 0) {
          return { width, height };
        }
      }
      if (segLen < 2) {
        break;
      }
      offset += 2 + segLen;
    }
  }

  return null;
}

export function formatToMime(format?: 'png' | 'webp' | 'jpeg'): string {
  switch (format) {
    case 'webp':
      return 'image/webp';
    case 'jpeg':
      return 'image/jpeg';
    case 'png':
    default:
      return 'image/png';
  }
}
