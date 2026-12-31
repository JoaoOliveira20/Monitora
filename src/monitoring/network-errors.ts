function extractErrorCode(error: unknown): string | undefined {
  if (error instanceof AggregateError) {
    for (const inner of error.errors) {
      const innerCode = extractErrorCode(inner);
      if (innerCode) {
        return innerCode;
      }
    }
  }
  if (error instanceof Error) {
    if ("code" in error && typeof (error as NodeJS.ErrnoException).code === "string") {
      return (error as NodeJS.ErrnoException).code;
    }
    if ("cause" in error && error.cause !== undefined) {
      return extractErrorCode(error.cause);
    }
  }
  return undefined;
}

export function describeFetchFailure(error: unknown, timeoutMs: number): string {
  if (error instanceof Error && error.name === "AbortError") {
    return `request timed out after ${timeoutMs}ms`;
  }

  const code = extractErrorCode(error);

  if (code === "UND_ERR_CONNECT_TIMEOUT" || code === "ETIMEDOUT") {
    return `request timed out after ${timeoutMs}ms`;
  }
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") {
    return "DNS resolution failed";
  }
  if (code === "ECONNREFUSED") {
    return "connection refused";
  }
  if (code === "ECONNRESET" || code === "EPIPE") {
    return "connection reset";
  }
  if (typeof code === "string" && (code.startsWith("ERR_TLS") || code.startsWith("CERT_") || code.startsWith("ERR_SSL_"))) {
    return "TLS handshake failed";
  }

  return "request failed";
}
