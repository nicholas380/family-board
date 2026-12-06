/**
 * What a file really is, from its first bytes. The declared content type and
 * file name come from the phone and aren't trusted.
 */

export type SharedKind =
  | { ok: true; kind: "pdf"; mediaType: "application/pdf" }
  | { ok: true; kind: "image"; mediaType: "image/jpeg" | "image/png" | "image/webp" }
  | { ok: false; reason: "heic" | "unsupported" };

const ascii = (bytes: Uint8Array, from: number, to: number) => String.fromCharCode(...bytes.subarray(from, to));

/** ISO-BMFF brands used by HEIC/HEIF photos (and AVIF, which we also can't read). */
const HEIF_BRANDS = new Set(["heic", "heix", "hevc", "hevx", "heim", "heis", "mif1", "msf1", "avif", "avis"]);

export function sniff(bytes: Uint8Array): SharedKind {
  if (bytes.length >= 5 && ascii(bytes, 0, 5) === "%PDF-") return { ok: true, kind: "pdf", mediaType: "application/pdf" };
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { ok: true, kind: "image", mediaType: "image/jpeg" };
  }
  if (bytes.length >= 8 && [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((b, i) => bytes[i] === b)) {
    return { ok: true, kind: "image", mediaType: "image/png" };
  }
  if (bytes.length >= 12 && ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 12) === "WEBP") {
    return { ok: true, kind: "image", mediaType: "image/webp" };
  }
  if (bytes.length >= 12 && ascii(bytes, 4, 8) === "ftyp" && HEIF_BRANDS.has(ascii(bytes, 8, 12))) {
    return { ok: false, reason: "heic" };
  }
  return { ok: false, reason: "unsupported" };
}

/** For logs: roughly how big, without the exact size. */
export function sizeBucket(bytes: number): string {
  if (bytes < 100 * 1024) return "<100KB";
  if (bytes < 1024 * 1024) return "100KB-1MB";
  if (bytes < 5 * 1024 * 1024) return "1-5MB";
  return "5-10MB";
}
