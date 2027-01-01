import type { LookupAddress, LookupOptions } from "node:dns";
import { request as httpRequest, type IncomingHttpHeaders, type RequestOptions as HttpRequestOptions } from "node:http";
import { request as httpsRequest, type RequestOptions as HttpsRequestOptions } from "node:https";
import { isIP, type LookupFunction } from "node:net";

export interface PinnedHttpRequestOptions {
  url: URL;
  method: string;
  pinnedIp: string;
  timeoutMs: number;
  signal?: AbortSignal;
  maxResponseBytes?: number;
  readBody?: boolean;
}

export interface PinnedHttpResponse {
  statusCode: number;
  headers: IncomingHttpHeaders;
  bodyText?: string;
}

type DualLookupCallback = (
  err: NodeJS.ErrnoException | null,
  address: string | LookupAddress[],
  family?: number
) => void;

type DualLookupFunction = (
  hostname: string,
  options: LookupOptions,
  callback: DualLookupCallback
) => void;

function createAbortError(): Error {
  const error = new Error("The operation was aborted");
  error.name = "AbortError";
  return error;
}

function createPinnedLookup(pinnedIp: string): LookupFunction {
  const family: 4 | 6 = isIP(pinnedIp) === 6 ? 6 : 4;
  const dualLookup: DualLookupFunction = (_hostname, options, callback) => {
    if (options && typeof options === "object" && options.all === true) {
      callback(null, [{ address: pinnedIp, family }]);
      return;
    }
    callback(null, pinnedIp, family);
  };
  return dualLookup as unknown as LookupFunction;
}

function parsePort(url: URL, isHttps: boolean): number {
  if (url.port.length > 0) {
    return Number(url.port);
  }
  return isHttps ? 443 : 80;
}

export function pinnedHttpRequest(options: PinnedHttpRequestOptions): Promise<PinnedHttpResponse> {
  if (options.signal?.aborted) {
    return Promise.reject(createAbortError());
  }

  const isHttps = options.url.protocol === "https:";
  const originalHostname = options.url.hostname.replace(/^\[|\]$/g, "");
  const port = parsePort(options.url, isHttps);
  const path = `${options.url.pathname || "/"}${options.url.search}`;
  const readBody = options.readBody === true;
  const maxResponseBytes = options.maxResponseBytes;
  const lookup = createPinnedLookup(options.pinnedIp);

  return new Promise<PinnedHttpResponse>((resolvePromise, rejectPromise) => {
    let settled = false;

    const baseRequestOptions: HttpRequestOptions = {
      protocol: options.url.protocol,
      hostname: originalHostname,
      port,
      path,
      method: options.method,
      headers: {
        Host: options.url.host,
      },
      agent: false,
      lookup,
    };

    const req = isHttps
      ? httpsRequest({
          ...baseRequestOptions,
          servername: isIP(originalHostname) === 0 ? originalHostname : undefined,
        } satisfies HttpsRequestOptions)
      : httpRequest(baseRequestOptions);

    const cleanup = (): void => {
      clearTimeout(timeoutHandle);
      options.signal?.removeEventListener("abort", onAbort);
    };

    const finishSuccess = (response: PinnedHttpResponse): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolvePromise(response);
    };

    const finishError = (error: unknown): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      rejectPromise(error);
    };

    const onAbort = (): void => {
      const abortErr = createAbortError();
      finishError(abortErr);
      req.destroy(abortErr);
    };

    const timeoutHandle = setTimeout(() => {
      const abortErr = createAbortError();
      finishError(abortErr);
      req.destroy(abortErr);
    }, options.timeoutMs);

    options.signal?.addEventListener("abort", onAbort, { once: true });

    req.on("response", (res) => {
      const statusCode = res.statusCode ?? 0;
      const headers = res.headers;

      if (!readBody) {
        finishSuccess({ statusCode, headers });
        res.resume();
        res.destroy();
        return;
      }

      if (maxResponseBytes !== undefined) {
        const contentLengthHeader = headers["content-length"];
        const declaredText = Array.isArray(contentLengthHeader) ? contentLengthHeader[0] : contentLengthHeader;
        if (declaredText !== undefined) {
          const declaredBytes = Number(declaredText);
          if (Number.isFinite(declaredBytes) && declaredBytes > maxResponseBytes) {
            const limitError = new Error("METRICS_PAYLOAD_TOO_LARGE");
            finishError(limitError);
            res.destroy();
            return;
          }
        }
      }

      const chunks: Buffer[] = [];
      let totalBytes = 0;

      res.on("data", (chunk: Buffer | string) => {
        if (settled) {
          return;
        }
        const bufferChunk = typeof chunk === "string" ? Buffer.from(chunk, "utf-8") : chunk;
        totalBytes += bufferChunk.byteLength;
        if (maxResponseBytes !== undefined && totalBytes > maxResponseBytes) {
          const limitError = new Error("METRICS_PAYLOAD_TOO_LARGE");
          finishError(limitError);
          res.destroy();
          return;
        }
        chunks.push(bufferChunk);
      });

      res.on("end", () => {
        const bodyText = Buffer.concat(chunks, totalBytes).toString("utf-8");
        finishSuccess({ statusCode, headers, bodyText });
      });

      res.on("error", (error) => {
        finishError(error);
      });

      res.on("aborted", () => {
        finishError(new Error("response stream aborted"));
      });
    });

    req.on("error", (error) => {
      finishError(error);
    });

    req.end();
  });
}
