import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, isAbsolute, join, relative, resolve, sep } from "node:path";

const PANEL_SECURITY_HEADERS: Record<string, string> = {
  "Content-Security-Policy":
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Permissions-Policy": "geolocation=(), microphone=(), camera=()",
};

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
};

const ASSET_EXTENSIONS = new Set([
  ".js",
  ".mjs",
  ".css",
  ".svg",
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".ico",
  ".woff",
  ".woff2",
  ".json",
  ".map",
  ".txt",
]);

const MISSING_PANEL_HTML = `<!doctype html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Monitora — Painel Web indisponivel</title>
  <style>
    body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: #070b12; color: #e2e8f0; display: grid; place-items: center; min-height: 100vh; padding: 24px; }
    .card { max-width: 560px; background: #0f1623; border: 1px solid #1e293b; border-radius: 12px; padding: 28px; }
    h1 { margin: 0 0 12px; font-size: 20px; }
    p { margin: 0 0 12px; color: #94a3b8; line-height: 1.5; }
    code { display: block; background: #070b12; border: 1px solid #1e293b; border-radius: 8px; padding: 12px; color: #38bdf8; font-family: ui-monospace, SFMono-Regular, monospace; font-size: 13px; }
  </style>
</head>
<body>
  <main class="card">
    <h1>Painel Web do Monitora ainda nao foi compilado</h1>
    <p>O bundle estatico em <strong>web/dist</strong> nao foi encontrado. Compile o frontend antes de acessar <strong>/panel</strong>:</p>
    <code>cd web &amp;&amp; npm install &amp;&amp; npm run build</code>
  </main>
</body>
</html>`;

function writePanelResponse(
  res: ServerResponse,
  statusCode: number,
  contentType: string,
  body: Buffer | string,
  isHead: boolean,
  cacheControl: string
): void {
  const buffer = typeof body === "string" ? Buffer.from(body, "utf-8") : body;
  res.writeHead(statusCode, {
    ...PANEL_SECURITY_HEADERS,
    "Content-Type": contentType,
    "Content-Length": String(buffer.length),
    "Cache-Control": cacheControl,
  });
  if (isHead) {
    res.end();
    return;
  }
  res.end(buffer);
}

function normalizePathCase(filePath: string): string {
  return process.platform === "win32" ? filePath.toLowerCase() : filePath;
}

function isStrictlyContainedInsideDir(baseDir: string, targetPath: string): boolean {
  const normalizedBase = normalizePathCase(baseDir);
  const normalizedTarget = normalizePathCase(targetPath);
  const rel = relative(normalizedBase, normalizedTarget);
  if (rel.length === 0) {
    return false;
  }
  if (rel === ".." || rel.startsWith(`..${sep}`) || rel.startsWith("../")) {
    return false;
  }
  return !isAbsolute(rel);
}

function resolveSafeFileInsideDist(realDistDir: string, candidatePath: string):
  | { status: "ok"; realPath: string }
  | { status: "missing" }
  | { status: "forbidden" } {
  if (!isStrictlyContainedInsideDir(realDistDir, candidatePath)) {
    return { status: "forbidden" };
  }
  if (!existsSync(candidatePath)) {
    return { status: "missing" };
  }
  try {
    const linkStats = lstatSync(candidatePath);
    if (linkStats.isSymbolicLink()) {
      return { status: "forbidden" };
    }
    const realCandidate = realpathSync(candidatePath);
    if (!isStrictlyContainedInsideDir(realDistDir, realCandidate)) {
      return { status: "forbidden" };
    }
    const fileStats = statSync(realCandidate);
    if (!fileStats.isFile()) {
      return { status: "missing" };
    }
    return { status: "ok", realPath: realCandidate };
  } catch {
    return { status: "forbidden" };
  }
}

function serveIndexHtml(res: ServerResponse, realDistDir: string, isHead: boolean): void {
  const indexHtmlPath = join(realDistDir, "index.html");
  const resolved = resolveSafeFileInsideDist(realDistDir, indexHtmlPath);
  if (resolved.status === "forbidden") {
    writePanelResponse(res, 403, "text/plain; charset=utf-8", "Forbidden", isHead, "no-store");
    return;
  }
  if (resolved.status === "missing") {
    writePanelResponse(res, 503, "text/html; charset=utf-8", MISSING_PANEL_HTML, isHead, "no-store");
    return;
  }
  try {
    const html = readFileSync(resolved.realPath);
    writePanelResponse(res, 200, "text/html; charset=utf-8", html, isHead, "no-cache");
  } catch {
    writePanelResponse(res, 500, "text/plain; charset=utf-8", "Failed to read panel index", isHead, "no-store");
  }
}

export function serveStaticPanelRequest(
  _req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  distDir: string,
  isHead: boolean
): boolean {
  if (pathname !== "/panel" && !pathname.startsWith("/panel/")) {
    return false;
  }

  const resolvedDistDir = resolve(distDir);
  if (!existsSync(resolvedDistDir)) {
    writePanelResponse(res, 503, "text/html; charset=utf-8", MISSING_PANEL_HTML, isHead, "no-store");
    return true;
  }

  let realDistDir: string;
  try {
    realDistDir = realpathSync(resolvedDistDir);
  } catch {
    writePanelResponse(res, 503, "text/html; charset=utf-8", MISSING_PANEL_HTML, isHead, "no-store");
    return true;
  }

  if (!existsSync(join(realDistDir, "index.html"))) {
    writePanelResponse(res, 503, "text/html; charset=utf-8", MISSING_PANEL_HTML, isHead, "no-store");
    return true;
  }

  const rawRelative = pathname === "/panel" ? "" : pathname.slice("/panel/".length);
  let decodedRelative: string;
  try {
    decodedRelative = decodeURIComponent(rawRelative);
  } catch {
    writePanelResponse(res, 400, "text/plain; charset=utf-8", "Invalid path encoding", isHead, "no-store");
    return true;
  }

  if (decodedRelative.includes("\0") || decodedRelative.includes("\\")) {
    writePanelResponse(res, 400, "text/plain; charset=utf-8", "Invalid path", isHead, "no-store");
    return true;
  }

  if (decodedRelative === "" || decodedRelative === "/") {
    serveIndexHtml(res, realDistDir, isHead);
    return true;
  }

  const candidatePath = resolve(realDistDir, decodedRelative);
  const resolvedCandidate = resolveSafeFileInsideDist(realDistDir, candidatePath);
  if (resolvedCandidate.status === "forbidden") {
    writePanelResponse(res, 403, "text/plain; charset=utf-8", "Forbidden", isHead, "no-store");
    return true;
  }

  if (resolvedCandidate.status === "ok") {
    try {
      const ext = extname(resolvedCandidate.realPath).toLowerCase();
      const contentType = MIME_TYPES[ext] ?? "application/octet-stream";
      const isHashedAsset = pathname.startsWith("/panel/assets/");
      const cacheControl = isHashedAsset
        ? "public, max-age=31536000, immutable"
        : ext === ".html"
          ? "no-cache"
          : "public, max-age=300";
      const content = readFileSync(resolvedCandidate.realPath);
      writePanelResponse(res, 200, contentType, content, isHead, cacheControl);
      return true;
    } catch {
      writePanelResponse(res, 500, "text/plain; charset=utf-8", "Failed to read panel asset", isHead, "no-store");
      return true;
    }
  }

  const ext = extname(decodedRelative).toLowerCase();
  if (pathname.startsWith("/panel/assets/") || ASSET_EXTENSIONS.has(ext)) {
    writePanelResponse(res, 404, "text/plain; charset=utf-8", "Asset not found", isHead, "no-store");
    return true;
  }

  serveIndexHtml(res, realDistDir, isHead);
  return true;
}
