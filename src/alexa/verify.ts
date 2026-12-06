import { verify as verifySignature, X509Certificate } from "node:crypto";
import { rootCertificates } from "node:tls";
import { z } from "zod";
import { errorKind, log as defaultLog, type Logger } from "../log.js";

/**
 * Checks that a request to /alexa really came from Amazon, for our skill,
 * recently, as Amazon requires for skills hosted on our own HTTPS endpoint:
 * https://developer.amazon.com/en-US/docs/alexa/custom-skills/host-a-custom-skill-as-a-web-service.html
 *
 * 1. The SignatureCertChainUrl header points at Amazon's certificate store.
 * 2. The certificate chain it points to is in date, is for
 *    echo-api.amazon.com, and chains to a trusted root CA.
 * 3. The Signature-256 header is a valid SHA-256 signature of the raw body
 *    by that certificate.
 * 4. The request's timestamp is within 150 seconds of now.
 * 5. The request is for our skill (applicationId).
 *
 * Built on node:crypto rather than a library: the existing ones
 * (alexa-verifier, ask-sdk-express-adapter) were last released in 2023 and
 * depend on node-forge, while Node now does X.509 parsing and chain checks
 * itself.
 */

const CERT_HOST = "s3.amazonaws.com";
const CERT_PATH_PREFIX = "/echo.api/";
const SIGNING_DOMAIN = "echo-api.amazon.com";
const MAX_CLOCK_SKEW_MS = 150_000;
const CERT_FETCH_TIMEOUT_MS = 1000;
const MAX_CERT_CHAIN_BYTES = 64 * 1024;
const MAX_CACHED_CHAINS = 10;

/** Only the parts of a request we use, validated after the signature checks out. */
export const AlexaRequestSchema = z.object({
  version: z.string(),
  session: z
    .object({
      new: z.boolean().optional(),
      application: z.object({ applicationId: z.string() }),
      /** What the skill asked Alexa to keep for the next turn (only `laterCapture` is used). */
      attributes: z.record(z.string(), z.unknown()).optional().catch(undefined),
    })
    .optional(),
  context: z
    .object({ System: z.object({ application: z.object({ applicationId: z.string() }) }) })
    .optional(),
  request: z.object({
    type: z.string(),
    requestId: z.string(),
    timestamp: z.string(),
    /** SessionEndedRequest only: why the session ended. Logged, so kept short; anything odd is dropped. */
    reason: z.string().max(64).optional().catch(undefined),
    error: z.object({ type: z.string().max(64).optional().catch(undefined) }).optional().catch(undefined),
    intent: z
      .object({
        name: z.string(),
        slots: z.record(z.string(), z.object({ name: z.string(), value: z.string().optional() })).optional(),
      })
      .optional(),
  }),
});
export type AlexaRequest = z.infer<typeof AlexaRequestSchema>;

export type VerifyResult =
  | { ok: true; request: AlexaRequest }
  | { ok: false; reason: string };

export interface AlexaVerifierOptions {
  skillId: string;
  /** Downloads the PEM chain. Tests replace this. */
  fetchCertChain?: (url: string) => Promise<string>;
  /** Trusted root CAs. Defaults to Node's bundled Mozilla list. */
  trustedRoots?: X509Certificate[];
  now?: () => Date;
  log?: Logger;
}

export class AlexaVerifier {
  private readonly chains = new Map<string, X509Certificate[]>();
  private readonly fetchCertChain: (url: string) => Promise<string>;
  private readonly now: () => Date;
  private readonly log: Logger;
  private roots: X509Certificate[] | null;

  constructor(private readonly options: AlexaVerifierOptions) {
    this.fetchCertChain = options.fetchCertChain ?? downloadCertChain;
    this.now = options.now ?? (() => new Date());
    this.log = options.log ?? defaultLog;
    this.roots = options.trustedRoots ?? null;
  }

  async verify(
    headers: { certChainUrl: string | undefined; signature: string | undefined },
    rawBody: Uint8Array,
  ): Promise<VerifyResult> {
    // 1. Where the certificate comes from.
    const certUrl = normaliseCertUrl(headers.certChainUrl);
    if (!certUrl) return { ok: false, reason: "bad-cert-url" };
    if (!headers.signature || !/^[A-Za-z0-9+/]+={0,2}$/.test(headers.signature)) {
      return { ok: false, reason: "missing-signature" };
    }

    // 2. The certificate itself.
    let chain: X509Certificate[];
    try {
      chain = await this.getChain(certUrl);
    } catch (err) {
      this.log.warn("alexa.cert_chain_failed", { error: errorKind(err) });
      return { ok: false, reason: "cert-chain-unavailable" };
    }
    const certProblem = this.checkChain(chain);
    if (certProblem) return { ok: false, reason: certProblem };

    // 3. The signature over the exact bytes received.
    const signed = verifySignature(
      "sha256",
      rawBody,
      chain[0]!.publicKey,
      Buffer.from(headers.signature, "base64"),
    );
    if (!signed) return { ok: false, reason: "bad-signature" };

    // Only now is the body trusted enough to parse.
    let json: unknown;
    try {
      json = JSON.parse(Buffer.from(rawBody).toString("utf8"));
    } catch {
      return { ok: false, reason: "bad-json" };
    }
    const parsed = AlexaRequestSchema.safeParse(json);
    if (!parsed.success) return { ok: false, reason: "bad-request-shape" };
    const request = parsed.data;

    // 4. Freshness.
    const sent = Date.parse(request.request.timestamp);
    if (Number.isNaN(sent) || Math.abs(this.now().getTime() - sent) > MAX_CLOCK_SKEW_MS) {
      return { ok: false, reason: "stale-timestamp" };
    }

    // 5. Our skill. Every applicationId present must match, and there must be one.
    const ids = [
      request.context?.System.application.applicationId,
      request.session?.application.applicationId,
    ].filter((id): id is string => id !== undefined);
    if (ids.length === 0 || ids.some((id) => id !== this.options.skillId)) {
      return { ok: false, reason: "wrong-skill" };
    }

    return { ok: true, request };
  }

  private async getChain(url: string): Promise<X509Certificate[]> {
    const cached = this.chains.get(url);
    if (cached) return cached;
    const pem = await this.fetchCertChain(url);
    const chain = parsePemChain(pem);
    if (chain.length === 0) throw new Error("No certificates in chain");
    // Only chains that check out are cached; dates are rechecked on every request.
    if (!this.checkChain(chain)) {
      if (this.chains.size >= MAX_CACHED_CHAINS) this.chains.clear();
      this.chains.set(url, chain);
    }
    return chain;
  }

  /** Returns a reason if the chain isn't acceptable, or null if it is. */
  private checkChain(chain: X509Certificate[]): string | null {
    const now = this.now().getTime();
    const leaf = chain[0]!;
    for (const cert of chain) {
      if (now < Date.parse(cert.validFrom) || now > Date.parse(cert.validTo)) return "cert-expired";
    }
    const sans = (leaf.subjectAltName ?? "").split(",").map((s) => s.trim());
    if (!sans.includes(`DNS:${SIGNING_DOMAIN}`)) return "cert-wrong-domain";

    for (let i = 0; i < chain.length - 1; i++) {
      const cert = chain[i]!;
      const issuer = chain[i + 1]!;
      if (!issuer.ca || !cert.checkIssued(issuer) || !cert.verify(issuer.publicKey)) {
        return "cert-chain-broken";
      }
    }

    const top = chain[chain.length - 1]!;
    const roots = this.trustedRoots();
    const trusted = roots.some(
      (root) =>
        root.fingerprint256 === top.fingerprint256 ||
        (top.checkIssued(root) && top.verify(root.publicKey) && now <= Date.parse(root.validTo)),
    );
    return trusted ? null : "cert-untrusted";
  }

  private trustedRoots(): X509Certificate[] {
    this.roots ??= rootCertificates.flatMap((pem) => {
      try {
        return [new X509Certificate(pem)];
      } catch {
        return [];
      }
    });
    return this.roots;
  }
}

/**
 * Applies Amazon's URL rules after normalising (dot segments, duplicate
 * slashes, fragment). Returns the normalised URL, or null if it's not allowed.
 */
export function normaliseCertUrl(raw: string | undefined): string | null {
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  // URL lower-cases the scheme and host, removes dot segments and drops a
  // default port of 443, so any port left over is wrong.
  if (url.protocol !== "https:") return null;
  if (url.hostname !== CERT_HOST) return null;
  if (url.port !== "") return null;
  if (url.username || url.password) return null;
  url.hash = "";
  url.pathname = url.pathname.replace(/\/{2,}/g, "/");
  // Re-parse so dot segments uncovered by collapsing slashes are removed too.
  const normalised = new URL(url.toString());
  if (!normalised.pathname.startsWith(CERT_PATH_PREFIX)) return null;
  return normalised.toString();
}

export function parsePemChain(pem: string): X509Certificate[] {
  const blocks = pem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? [];
  return blocks.map((block) => new X509Certificate(block));
}

async function downloadCertChain(url: string): Promise<string> {
  const res = await fetch(url, { signal: AbortSignal.timeout(CERT_FETCH_TIMEOUT_MS), redirect: "error" });
  if (!res.ok) throw new Error(`Certificate download returned ${res.status}`);
  const text = await res.text();
  if (text.length > MAX_CERT_CHAIN_BYTES) throw new Error("Certificate chain too large");
  return text;
}
