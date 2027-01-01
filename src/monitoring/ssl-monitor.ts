import { isIP } from "node:net";
import { performance } from "node:perf_hooks";
import { connect, type PeerCertificate } from "node:tls";

import type { SslTarget } from "../config/schema.js";
import {
  resolveAndValidateHostname,
  validateTargetUrlPolicy,
  type HostLookupFunction,
  type SsrfPolicy,
} from "../security/ssrf.js";
import type { CheckResult, SslCheckMetadata } from "../types/index.js";

export type SslCheckResult = CheckResult<SslCheckMetadata>;

export interface SslCheckOptions {
  ca?: string | Buffer | Array<string | Buffer>;
  now?: () => Date;
  signal?: AbortSignal;
  ssrfPolicy?: SsrfPolicy;
  lookupFn?: HostLookupFunction;
  connectFn?: typeof connect;
}

export type SslMonitorOptions = SslCheckOptions;

const MS_PER_DAY = 86_400_000;
const HARD_BLOCK_ONLY_POLICY: SsrfPolicy = {
  allowPrivateTargets: true,
  allowedPrivateHosts: new Set<string>(),
};

function resolveHttpsUrl(target: SslTarget): URL {
  const raw = target.url ?? (target.urlEnv ? process.env[target.urlEnv] : undefined);
  if (!raw) {
    throw new Error(`target "${target.id}" has no resolvable url`);
  }

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error("configured SSL target URL is invalid");
  }

  if (parsed.protocol !== "https:") {
    throw new Error("SSL target URL must use the https:// protocol");
  }

  return parsed;
}

function extractErrorCode(error: unknown): string | undefined {
  if (error instanceof AggregateError) {
    for (const inner of error.errors) {
      const innerCode = extractErrorCode(inner);
      if (innerCode) {
        return innerCode;
      }
    }
  }
  if (error instanceof Error && "code" in error && typeof (error as NodeJS.ErrnoException).code === "string") {
    return (error as NodeJS.ErrnoException).code;
  }
  return undefined;
}

function describeTlsConnectionError(error: unknown, timeoutMs: number): string {
  if (error instanceof Error && error.name === "TimeoutError") {
    return `TLS connection timed out after ${timeoutMs}ms`;
  }

  const code = extractErrorCode(error);

  if (code === "ENOTFOUND" || code === "EAI_AGAIN") {
    return "DNS resolution failed";
  }
  if (code === "ECONNREFUSED") {
    return "connection refused";
  }
  if (code === "ECONNRESET" || code === "EPIPE") {
    return "TLS connection reset";
  }
  if (typeof code === "string" && (code.startsWith("ERR_SSL_") || code.startsWith("ERR_TLS_"))) {
    return "TLS handshake failed";
  }

  return "TLS connection failed";
}

function formatCertificateEntity(entity: PeerCertificate["subject"] | undefined): string | undefined {
  if (!entity) {
    return undefined;
  }
  if (typeof entity.CN === "string" && entity.CN.length > 0) {
    return entity.CN;
  }
  if (typeof entity.O === "string" && entity.O.length > 0) {
    return entity.O;
  }
  return undefined;
}

function isDnsResolutionError(message: string): boolean {
  return message.startsWith("Failed to resolve hostname") || message.includes("did not resolve to any IP");
}

function inspectTlsCertificate(
  pinnedHost: string,
  originalHostname: string,
  port: number,
  timeoutMs: number,
  ca?: string | Buffer | Array<string | Buffer>,
  signal?: AbortSignal,
  connectFn?: typeof connect
): Promise<{
  peerCert: PeerCertificate;
  authorized: boolean;
  authorizationError?: string;
}> {
  if (signal?.aborted) {
    const abortError = new Error("TLS inspection aborted");
    abortError.name = "AbortError";
    return Promise.reject(abortError);
  }

  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false;
    const tlsConnect = connectFn ?? connect;

    const socket = tlsConnect({
      host: pinnedHost,
      port,
      servername: isIP(originalHostname) === 0 ? originalHostname : undefined,
      rejectUnauthorized: false,
      ca,
    });

    const onAbort = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeoutHandle);
      socket.destroy();
      const abortError = new Error("TLS inspection aborted");
      abortError.name = "AbortError";
      rejectPromise(abortError);
    };

    const timeoutHandle = setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      socket.destroy();
      const timeoutError = new Error(`TLS connection timed out after ${timeoutMs}ms`);
      timeoutError.name = "TimeoutError";
      rejectPromise(timeoutError);
    }, timeoutMs);

    const cleanup = (): void => {
      clearTimeout(timeoutHandle);
      signal?.removeEventListener("abort", onAbort);
      socket.destroy();
    };

    signal?.addEventListener("abort", onAbort, { once: true });

    socket.once("secureConnect", () => {
      if (settled) {
        return;
      }
      settled = true;
      const peerCert = socket.getPeerCertificate(false);
      const authorized = socket.authorized;
      const rawAuthError: unknown = socket.authorizationError;
      const authorizationError =
        rawAuthError instanceof Error
          ? rawAuthError.message
          : typeof rawAuthError === "string" && rawAuthError.length > 0
            ? rawAuthError
            : undefined;
      cleanup();
      resolvePromise({ peerCert, authorized, authorizationError });
    });

    socket.on("error", (error) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      rejectPromise(error);
    });

    socket.once("close", () => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      rejectPromise(new Error("TLS socket closed before handshake completed"));
    });
  });
}

function sanitizeAuthorizationError(raw: string | undefined): string {
  if (!raw) {
    return "certificate validation failed";
  }
  return raw.slice(0, 160);
}

export async function checkSslTarget(target: SslTarget, options: SslCheckOptions = {}): Promise<SslCheckResult> {
  const nowFn = options.now ?? (() => new Date());
  const checkedAt = nowFn();
  const startedAt = performance.now();

  const buildResult = (
    success: boolean,
    error: string | undefined,
    metadata: SslCheckMetadata,
    isCheckError?: boolean
  ): SslCheckResult => ({
    targetId: target.id,
    success,
    isCheckError,
    checkedAt,
    durationMs: Math.round(performance.now() - startedAt),
    error,
    metadata,
  });

  let parsedUrl: URL;
  try {
    parsedUrl = resolveHttpsUrl(target);
  } catch (error) {
    return buildResult(
      false,
      error instanceof Error ? error.message : String(error),
      { condition: "check_error" },
      true
    );
  }

  const effectivePolicy = options.ssrfPolicy ?? HARD_BLOCK_ONLY_POLICY;
  const policyCheck = validateTargetUrlPolicy(parsedUrl.toString(), {
    requireHttps: true,
    policy: effectivePolicy,
  });
  if (!policyCheck.ok) {
    return buildResult(false, policyCheck.error, { condition: "check_error" }, true);
  }

  const dnsCheck = await resolveAndValidateHostname(
    policyCheck.url.hostname,
    effectivePolicy,
    options.lookupFn
  );
  if (!dnsCheck.ok) {
    const errorMessage = isDnsResolutionError(dnsCheck.error) ? "DNS resolution failed" : dnsCheck.error;
    return buildResult(false, errorMessage, { condition: "check_error" }, true);
  }

  const originalHostname = parsedUrl.hostname.replace(/^\[|\]$/g, "");
  const pinnedIp = dnsCheck.addresses[0];
  const port = parsedUrl.port ? Number(parsedUrl.port) : 443;

  let tlsInfo: { peerCert: PeerCertificate; authorized: boolean; authorizationError?: string };
  try {
    tlsInfo = await inspectTlsCertificate(
      pinnedIp,
      originalHostname,
      port,
      target.timeoutMs,
      options.ca,
      options.signal,
      options.connectFn
    );
  } catch (error) {
    return buildResult(
      false,
      describeTlsConnectionError(error, target.timeoutMs),
      { condition: "check_error" },
      true
    );
  }

  const { peerCert, authorized, authorizationError } = tlsInfo;
  if (!peerCert || !peerCert.valid_to) {
    return buildResult(false, "failed to retrieve peer SSL certificate", { condition: "check_error" }, true);
  }

  const validToDate = new Date(peerCert.valid_to);
  const validFromDate = peerCert.valid_from ? new Date(peerCert.valid_from) : undefined;
  if (Number.isNaN(validToDate.getTime())) {
    return buildResult(false, "failed to parse SSL certificate expiration date", { condition: "check_error" }, true);
  }

  const diffMs = validToDate.getTime() - checkedAt.getTime();
  const daysRemaining = Math.floor(diffMs / MS_PER_DAY);
  const baseMetadata: Omit<SslCheckMetadata, "condition"> = {
    validFrom: validFromDate && !Number.isNaN(validFromDate.getTime()) ? validFromDate.toISOString() : undefined,
    validTo: validToDate.toISOString(),
    daysRemaining,
    subject: formatCertificateEntity(peerCert.subject),
    issuer: formatCertificateEntity(peerCert.issuer),
    authorized,
    authorizationError: authorized ? undefined : sanitizeAuthorizationError(authorizationError),
  };

  if (diffMs <= 0) {
    return buildResult(false, `SSL certificate expired on ${validToDate.toISOString().slice(0, 10)}`, {
      ...baseMetadata,
      condition: "expired",
    });
  }

  if (!authorized) {
    const reason = sanitizeAuthorizationError(authorizationError);
    if (authorizationError === "CERT_HAS_EXPIRED") {
      return buildResult(false, `SSL certificate chain expired (${reason})`, {
        ...baseMetadata,
        condition: "expired",
      });
    }
    return buildResult(false, `SSL certificate is invalid (${reason})`, {
      ...baseMetadata,
      condition: "invalid",
    });
  }

  if (daysRemaining <= target.warnDaysBeforeExpiry) {
    return buildResult(
      false,
      `SSL certificate expires in ${daysRemaining} day(s) (on ${validToDate.toISOString().slice(0, 10)})`,
      {
        ...baseMetadata,
        condition: "expiring_soon",
      }
    );
  }

  return buildResult(true, undefined, {
    ...baseMetadata,
    condition: "valid",
  });
}
