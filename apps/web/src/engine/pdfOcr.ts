import * as pdfjsLib from 'pdfjs-dist';
import { createWorker, type LoggerMessage } from 'tesseract.js';
import type { WorkerProgressEvent } from '../types/alkyvo';
import { cloneToArrayBuffer } from './workerProtocol';

pdfjsLib.GlobalWorkerOptions.workerSrc = new URL(
  'pdfjs-dist/build/pdf.worker.min.mjs',
  import.meta.url,
).toString();

export interface PdfExtractionResult {
  pageCount: number;
  rawText: string;
  previewImageUrl?: string;
  usedOcrFallback: boolean;
}

export interface ImageOcrExtractionResult {
  rawText: string;
  confidence: number;
  previewImageUrl?: string;
}

interface PositionedTextFragment {
  str: string;
  x: number;
  y: number;
  width: number;
}

function uint8ToDataUrl(bytes: Uint8Array, mimeType: string): string {
  const chunkSize = 0x8000;
  const chunks: string[] = [];
  for (let i = 0; i < bytes.byteLength; i += chunkSize) {
    const sub = bytes.subarray(i, Math.min(bytes.byteLength, i + chunkSize));
    chunks.push(String.fromCharCode(...sub));
  }
  const binary = chunks.join('');
  if (typeof btoa === 'function') {
    return `data:${mimeType};base64,${btoa(binary)}`;
  }
  return '';
}

async function renderPagePreviewToDataUrl(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  page: any,
): Promise<{ dataUrl?: string; blob?: Blob }> {
  try {
    const viewport = page.getViewport({ scale: 1.5 });
    const width = Math.max(1, Math.ceil(viewport.width));
    const height = Math.max(1, Math.ceil(viewport.height));

    if (typeof document !== 'undefined') {
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      if (ctx) {
        await page.render({ canvasContext: ctx, viewport }).promise;
        const dataUrl = canvas.toDataURL('image/png');
        const blob = await new Promise<Blob | undefined>((resolve) => {
          canvas.toBlob((b) => resolve(b ?? undefined), 'image/png');
        });
        return { dataUrl, blob };
      }
    }

    if (typeof OffscreenCanvas !== 'undefined') {
      const offscreen = new OffscreenCanvas(width, height);
      const ctx = offscreen.getContext('2d');
      if (ctx) {
        await page.render({
          canvasContext: ctx as unknown as CanvasRenderingContext2D,
          viewport,
        }).promise;
        const blob = await offscreen.convertToBlob({ type: 'image/png' });
        const buf = new Uint8Array(await blob.arrayBuffer());
        return {
          dataUrl: uint8ToDataUrl(buf, 'image/png'),
          blob,
        };
      }
    }
  } catch {
    // Non-fatal if running in headless environment without 2D canvas context
  }
  return {};
}

function reconstructTableAwarePageLines(fragments: PositionedTextFragment[]): string {
  const lineBuckets = new Map<number, PositionedTextFragment[]>();

  for (const frag of fragments) {
    if (!frag.str || frag.str.length === 0) {
      continue;
    }
    const yBucket = Math.round(frag.y / 3) * 3;
    const bucket = lineBuckets.get(yBucket);
    if (bucket) {
      bucket.push(frag);
    } else {
      lineBuckets.set(yBucket, [frag]);
    }
  }

  // PDF coordinates have Y increasing bottom-to-top; sort descending so top lines come first
  const sortedYKeys = Array.from(lineBuckets.keys()).sort((a, b) => b - a);
  const pageLines: string[] = [];

  for (const yKey of sortedYKeys) {
    const items = lineBuckets.get(yKey)!;
    items.sort((a, b) => a.x - b.x);

    let lineBuilder = '';
    let prevRightEdge: number | null = null;
    let prevText = '';

    for (const item of items) {
      const text = item.str;
      if (prevRightEdge === null) {
        lineBuilder += text;
      } else {
        const gap = item.x - prevRightEdge;
        const prevTrimmed = prevText.trimEnd();
        const currTrimmed = text.trimStart();

        if (
          gap > 20 &&
          prevTrimmed.length > 0 &&
          currTrimmed.length > 0 &&
          !prevTrimmed.endsWith(':') &&
          !prevTrimmed.endsWith('|') &&
          !currTrimmed.startsWith('|')
        ) {
          // Large horizontal gap between distinct table columns
          lineBuilder = `${lineBuilder.trimEnd()} | ${currTrimmed}`;
        } else if (
          gap > 1.5 &&
          !lineBuilder.endsWith(' ') &&
          !text.startsWith(' ')
        ) {
          lineBuilder += ` ${text}`;
        } else {
          lineBuilder += text;
        }
      }

      const estimatedWidth = item.width > 0 ? item.width : text.length * 4.8;
      prevRightEdge = item.x + estimatedWidth;
      prevText = text;
    }

    const trimmedLine = lineBuilder.trim();
    if (trimmedLine.length > 0) {
      pageLines.push(trimmedLine);
    }
  }

  return pageLines.join('\n');
}

export async function extractPdfTextAndPreview(
  pdfBytes: Uint8Array,
  onProgress?: (event: WorkerProgressEvent) => void,
  nodeId?: string,
): Promise<PdfExtractionResult> {
  onProgress?.({
    stage: 'Opening PDF document (PDF.js)',
    progress_pct: 10,
    target: 'LocalWasmSimd',
    node_id: nodeId,
  });

  // Pass a dedicated copy because PDF.js transfers the buffer to pdf.worker
  const safeCopy = new Uint8Array(pdfBytes.byteLength);
  safeCopy.set(pdfBytes);

  const loadingTask = pdfjsLib.getDocument({
    data: safeCopy,
    useSystemFonts: true,
    isEvalSupported: false,
  });

  const pdfDoc = await loadingTask.promise;
  try {
    const pageCount = pdfDoc.numPages;
    const allPageTexts: string[] = [];
    let previewImageUrl: string | undefined;
    let page1Blob: Blob | undefined;

    for (let pageNum = 1; pageNum <= pageCount; pageNum++) {
      const pct = Math.round(12 + ((pageNum - 1) / Math.max(1, pageCount)) * 56);
      onProgress?.({
        stage: `Extracting PDF layout (page ${pageNum}/${pageCount})`,
        progress_pct: pct,
        target: 'LocalWasmSimd',
        node_id: nodeId,
      });

      const page = await pdfDoc.getPage(pageNum);

      if (pageNum === 1) {
        const rendered = await renderPagePreviewToDataUrl(page);
        previewImageUrl = rendered.dataUrl;
        page1Blob = rendered.blob;
      }

      const textContent = await page.getTextContent();
      const fragments: PositionedTextFragment[] = [];

      for (const rawItem of textContent.items) {
        if ('str' in rawItem && typeof rawItem.str === 'string') {
          const transform = Array.isArray(rawItem.transform) ? rawItem.transform : [1, 0, 0, 1, 0, 0];
          const x = typeof transform[4] === 'number' ? transform[4] : 0;
          const y = typeof transform[5] === 'number' ? transform[5] : 0;
          const width = typeof rawItem.width === 'number' ? rawItem.width : 0;
          fragments.push({
            str: rawItem.str,
            x,
            y,
            width,
          });
        }
      }

      const pageText = reconstructTableAwarePageLines(fragments);
      if (pageText.length > 0) {
        allPageTexts.push(
          pageCount > 1 ? `--- Page ${pageNum} ---\n${pageText}` : pageText,
        );
      }
    }

    const joinedText = allPageTexts.join('\n\n');

    // If the PDF is an image-only scan with no embedded text layer, run Wasm OCR on page 1
    if (joinedText.trim().length === 0 && page1Blob) {
      const ocrFallback = await extractImageTextViaOcr(
        page1Blob,
        'image/png',
        'eng',
        onProgress,
        nodeId,
      );
      return {
        pageCount,
        rawText: ocrFallback.rawText,
        previewImageUrl,
        usedOcrFallback: true,
      };
    }

    return {
      pageCount,
      rawText: joinedText,
      previewImageUrl,
      usedOcrFallback: false,
    };
  } finally {
    await pdfDoc.destroy().catch(() => undefined);
  }
}

export async function extractImageTextViaOcr(
  input: Uint8Array | Blob,
  mimeType = 'image/png',
  lang = 'eng',
  onProgress?: (event: WorkerProgressEvent) => void,
  nodeId?: string,
): Promise<ImageOcrExtractionResult> {
  let blob: Blob;
  let previewImageUrl: string | undefined;

  if (input instanceof Uint8Array) {
    blob = new Blob([cloneToArrayBuffer(input)], { type: mimeType });
    previewImageUrl = uint8ToDataUrl(input, mimeType);
  } else {
    blob = input;
    try {
      const arr = new Uint8Array(await input.arrayBuffer());
      previewImageUrl = uint8ToDataUrl(arr, input.type || mimeType);
    } catch {
      previewImageUrl = undefined;
    }
  }

  const normalizedLang =
    lang && lang.trim().length > 0 ? lang.trim() : 'eng';

  let lastProgressPct = 15;
  const logger = (msg: LoggerMessage) => {
    const rawPct = typeof msg.progress === 'number' ? msg.progress : 0;
    const mappedPct = Math.min(78, Math.max(lastProgressPct, Math.round(15 + rawPct * 63)));
    lastProgressPct = mappedPct;
    onProgress?.({
      stage: `Tesseract Wasm OCR (${msg.status || 'recognizing'})`,
      progress_pct: mappedPct,
      detail: `${msg.status || 'ocr'} ${Math.round(rawPct * 100)}%`,
      model_loading: msg.status?.includes('loading') || msg.status?.includes('initializing'),
      target: 'LocalWasmSimd',
      node_id: nodeId,
    });
  };

  onProgress?.({
    stage: 'Initializing Tesseract.js Wasm OCR worker',
    progress_pct: 14,
    model_loading: true,
    target: 'LocalWasmSimd',
    node_id: nodeId,
  });

  let worker;
  try {
    worker = await createWorker(normalizedLang, 1, { logger });
  } catch {
    if (normalizedLang !== 'eng') {
      worker = await createWorker('eng', 1, { logger });
    } else {
      throw new Error('Failed to initialize Tesseract.js Wasm OCR worker');
    }
  }

  try {
    const result = await worker.recognize(blob);
    const rawText = (result?.data?.text ?? '').trim();
    const confidence = typeof result?.data?.confidence === 'number' ? result.data.confidence : 0;

    onProgress?.({
      stage: 'Wasm OCR recognition complete',
      progress_pct: 80,
      target: 'LocalWasmSimd',
      node_id: nodeId,
    });

    return {
      rawText,
      confidence,
      previewImageUrl,
    };
  } finally {
    await worker.terminate().catch(() => undefined);
  }
}
