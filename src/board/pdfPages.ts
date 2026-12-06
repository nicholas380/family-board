import { dirname, join } from "node:path";
import { createRequire } from "node:module";

/**
 * A PDF attachment's pages as pictures, for the wall screen (#198). The
 * Elo's Chrome 138 WebView can't show a PDF: it treats one as a download,
 * which Fully Kiosk drops. So the board draws one page at a time on the
 * server, with Mozilla's PDF.js, and sends it as an image inside a board
 * page, with Previous, Next and Back.
 *
 * The PDF is untrusted (it came by email). PDF.js is plain JavaScript (no
 * native PDF parser), runs no script from the PDF, renders no XFA forms, and
 * is held to a page-size cap, an image-size cap and a time limit here. The
 * bytes are only ever in memory, for the one request.
 */

/** How wide each page is drawn: about the Elo's screen width. */
export const PDF_PAGE_WIDTH = 1200;
/** A page taller than this (at PDF_PAGE_WIDTH) is drawn smaller: a long receipt stays readable without a huge picture. */
const MAX_PAGE_HEIGHT = 4 * PDF_PAGE_WIDTH;
/** Pages after this aren't offered: a school letter is a few pages, not hundreds. */
export const PDF_MAX_PAGES = 50;
/** Pictures inside the PDF larger than this many pixels are left out, so one can't take all the memory. */
const MAX_IMAGE_PIXELS = 25_000_000;
const RENDER_TIMEOUT_MS = 20_000;
/** A page larger than this as a PNG (a scan, a photo) is sent as a JPEG instead: text stays sharp as PNG, scans stay small. */
const PNG_MAX_BYTES = 1_500_000;

export interface PdfPageImage {
  /** 1-based. */
  page: number;
  /** How many pages the board offers (at most PDF_MAX_PAGES). */
  pages: number;
  /** The whole PDF's page count, which may be more than `pages`. */
  totalPages: number;
  type: "image/png" | "image/jpeg";
  image: Uint8Array;
  width: number;
  height: number;
}

export type PdfPageResult = PdfPageImage | { outcome: "no-page"; pages: number } | { outcome: "unreadable" };

const require = createRequire(import.meta.url);
/** PDF.js's own fonts, character maps and decoders, from its package (paths, read from disk). */
const PDFJS_DIR = dirname(require.resolve("pdfjs-dist/package.json"));
const asDir = (name: string) => join(PDFJS_DIR, name) + "/";

type PdfJs = typeof import("pdfjs-dist/legacy/build/pdf.mjs");
let pdfjs: Promise<PdfJs> | null = null;
/** Loaded the first time a PDF is opened, so the service starts as quickly as before. */
function loadPdfJs(): Promise<PdfJs> {
  pdfjs ??= import("pdfjs-dist/legacy/build/pdf.mjs").catch((err: unknown) => {
    pdfjs = null;
    throw err;
  });
  return pdfjs;
}

/** Draws page `page` (1-based) of the PDF as a picture, or says why it can't. */
export async function renderPdfPage(bytes: Uint8Array, page: number): Promise<PdfPageResult> {
  const { getDocument, AnnotationMode } = await loadPdfJs();
  const task = getDocument({
    // A copy: PDF.js may take over the buffer it's given.
    data: new Uint8Array(bytes),
    verbosity: 0,
    enableXfa: false,
    maxImageSize: MAX_IMAGE_PIXELS,
    stopAtErrors: false,
    standardFontDataUrl: asDir("standard_fonts"),
    cMapUrl: asDir("cmaps"),
    cMapPacked: true,
    wasmUrl: asDir("wasm"),
    iccUrl: asDir("iccs"),
  });
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), RENDER_TIMEOUT_MS);
  });
  try {
    const drawn = await Promise.race([draw(task, page, AnnotationMode.ENABLE), timeout]);
    return drawn === "timeout" ? { outcome: "unreadable" } : drawn;
  } catch {
    return { outcome: "unreadable" };
  } finally {
    clearTimeout(timer);
    await task.destroy().catch(() => undefined);
  }
}

async function draw(
  task: ReturnType<PdfJs["getDocument"]>,
  page: number,
  annotationMode: number,
): Promise<PdfPageResult> {
  const doc = await task.promise;
  const totalPages = doc.numPages;
  const pages = Math.min(totalPages, PDF_MAX_PAGES);
  if (!Number.isInteger(page) || page < 1 || page > pages) return { outcome: "no-page", pages };
  const p = await doc.getPage(page);
  const base = p.getViewport({ scale: 1 });
  if (!(base.width > 0 && base.height > 0)) return { outcome: "unreadable" };
  const scale = Math.min(PDF_PAGE_WIDTH / base.width, MAX_PAGE_HEIGHT / base.height);
  const viewport = p.getViewport({ scale });
  const width = Math.max(1, Math.ceil(viewport.width));
  const height = Math.max(1, Math.ceil(viewport.height));
  const factory = doc.canvasFactory as { create(w: number, h: number): { canvas: NodeCanvas } };
  const { canvas } = factory.create(width, height);
  // White behind the page: many PDFs leave it transparent.
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#FFFFFF";
  ctx.fillRect(0, 0, width, height);
  await p.render({ canvas: canvas as unknown as HTMLCanvasElement, viewport, annotationMode }).promise;
  const png = await canvas.encode("png");
  const [type, image] = png.length <= PNG_MAX_BYTES ? (["image/png", png] as const) : (["image/jpeg", await canvas.encode("jpeg", 85)] as const);
  return { page, pages, totalPages, type, image: new Uint8Array(image), width, height };
}

/** The bits of @napi-rs/canvas's canvas used here (PDF.js makes it). */
interface NodeCanvas {
  getContext(kind: "2d"): { fillStyle: string; fillRect(x: number, y: number, w: number, h: number): void };
  encode(format: "png" | "jpeg", quality?: number): Promise<Uint8Array>;
}
