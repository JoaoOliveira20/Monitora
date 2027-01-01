import { realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

export interface LogPathValidationOptions {
  allowedDirs?: string[];
  protectedExactPaths?: string[];
  enforceAllowedDirs: boolean;
}

export type LogPathValidationResult = { ok: true; canonicalPath: string } | { ok: false; error: string };

const MAX_LOG_PATH_LENGTH = 1024;
const CONTROL_CHAR_REGEX = /[\x00-\x1f\x7f]/;
const WINDOWS_DEVICE_BASENAME_REGEX = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/i;
const SENSITIVE_SEGMENTS = new Set([".git", ".ssh", ".aws", ".gnupg", "node_modules"]);
const SENSITIVE_EXACT_FILENAMES = new Set([
  ".env",
  "id_rsa",
  "id_ed25519",
  "shadow",
  ".admin-token",
  ".secret-key",
  ".npmrc",
  ".netrc",
  ".git-credentials",
]);
const SENSITIVE_EXTENSION_REGEX = /\.(?:db|sqlite)(?:[a-z0-9._-]*)?$|\.(?:pem|key|p12|pfx)$/i;

export function resolveAllowedLogDirs(
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd()
): string[] {
  const raw = env.MONITORA_ALLOWED_LOG_DIRS?.trim();
  if (raw && raw.length > 0) {
    const dirs = raw
      .split(",")
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0)
      .map((entry) => resolve(cwd, entry));
    if (dirs.length > 0) {
      return dirs;
    }
  }
  return [resolve(cwd, "logs"), "/var/log/monitored"];
}

function isErrnoWithCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === code;
}

function normalizeForComparison(filePath: string): string {
  return process.platform === "win32" ? filePath.toLowerCase() : filePath;
}

function hasForbiddenSystemPrefix(rawPath: string): boolean {
  const normalizedSlashes = rawPath.replace(/\\/g, "/");
  const lower = normalizedSlashes.toLowerCase();
  return (
    lower === "/dev" ||
    lower.startsWith("/dev/") ||
    lower === "/proc" ||
    lower.startsWith("/proc/") ||
    lower === "/sys" ||
    lower.startsWith("/sys/")
  );
}

function hasUncOrDevicePrefix(rawPath: string): boolean {
  return rawPath.startsWith("\\\\") || rawPath.startsWith("//");
}

function checkSensitivePathRules(targetPath: string): string | null {
  if (hasForbiddenSystemPrefix(targetPath)) {
    return "System pseudo-filesystem paths (/dev, /proc, /sys) are not allowed";
  }

  const segments = targetPath.split(/[/\\]+/).filter((segment) => segment.length > 0);
  for (const segment of segments) {
    if (SENSITIVE_SEGMENTS.has(segment.toLowerCase())) {
      return `Log path cannot reference protected directory "${segment}"`;
    }
  }

  const fileName = basename(targetPath);
  const lowerName = fileName.toLowerCase();
  if (
    SENSITIVE_EXACT_FILENAMES.has(lowerName) ||
    lowerName.startsWith(".env.") ||
    SENSITIVE_EXTENSION_REGEX.test(lowerName) ||
    WINDOWS_DEVICE_BASENAME_REGEX.test(fileName)
  ) {
    return "Log path points to a protected or sensitive file type";
  }

  return null;
}

async function canonicalizePathWithMissingLeaf(resolvedPath: string): Promise<string> {
  try {
    return await realpath(resolvedPath);
  } catch (error) {
    if (!isErrnoWithCode(error, "ENOENT")) {
      throw error;
    }
  }

  const missingSegments: string[] = [];
  let cursor = resolvedPath;

  while (true) {
    const parent = dirname(cursor);
    if (parent === cursor) {
      return resolvedPath;
    }
    missingSegments.unshift(basename(cursor));
    cursor = parent;

    try {
      const canonicalAncestor = await realpath(cursor);
      return join(canonicalAncestor, ...missingSegments);
    } catch (error) {
      if (!isErrnoWithCode(error, "ENOENT")) {
        throw error;
      }
    }
  }
}

async function canonicalizeExistingOrResolved(targetPath: string): Promise<string> {
  const resolvedPath = resolve(targetPath);
  try {
    return await realpath(resolvedPath);
  } catch {
    return resolvedPath;
  }
}

function isStrictlyInsideDirectory(candidatePath: string, directoryPath: string): boolean {
  const normalizedCandidate = normalizeForComparison(candidatePath);
  const normalizedDirectory = normalizeForComparison(directoryPath);
  const rel = relative(normalizedDirectory, normalizedCandidate);
  if (rel.length === 0) {
    return false;
  }
  if (rel === ".." || rel.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) || rel.startsWith("../")) {
    return false;
  }
  return !isAbsolute(rel);
}

export async function validateLogFilePath(
  rawPath: string,
  options: LogPathValidationOptions
): Promise<LogPathValidationResult> {
  if (typeof rawPath !== "string" || rawPath.trim().length === 0) {
    return { ok: false, error: "Log file path must be a non-empty string" };
  }
  if (rawPath.length > MAX_LOG_PATH_LENGTH) {
    return { ok: false, error: `Log file path exceeds maximum length of ${MAX_LOG_PATH_LENGTH} characters` };
  }
  if (rawPath.includes("\0") || CONTROL_CHAR_REGEX.test(rawPath)) {
    return { ok: false, error: "Log file path contains invalid control characters" };
  }
  if (hasUncOrDevicePrefix(rawPath)) {
    return { ok: false, error: "UNC and device paths are not allowed" };
  }

  const rawRuleViolation = checkSensitivePathRules(rawPath);
  if (rawRuleViolation !== null) {
    return { ok: false, error: rawRuleViolation };
  }

  const resolvedPath = resolve(rawPath);
  const resolvedRuleViolation = checkSensitivePathRules(resolvedPath);
  if (resolvedRuleViolation !== null) {
    return { ok: false, error: resolvedRuleViolation };
  }

  let canonicalPath: string;
  try {
    canonicalPath = await canonicalizePathWithMissingLeaf(resolvedPath);
  } catch {
    if (options.enforceAllowedDirs) {
      return { ok: false, error: "Unable to resolve canonical log file path" };
    }
    canonicalPath = resolvedPath;
  }

  const canonicalRuleViolation = checkSensitivePathRules(canonicalPath);
  if (canonicalRuleViolation !== null) {
    return { ok: false, error: canonicalRuleViolation };
  }

  if (options.protectedExactPaths && options.protectedExactPaths.length > 0) {
    const normalizedCanonical = normalizeForComparison(canonicalPath);
    for (const protectedPath of options.protectedExactPaths) {
      const canonicalProtected = await canonicalizeExistingOrResolved(protectedPath);
      if (normalizedCanonical === normalizeForComparison(canonicalProtected)) {
        return { ok: false, error: "Log file path matches a protected application file" };
      }
    }
  }

  if (options.enforceAllowedDirs) {
    const allowedDirs = options.allowedDirs ?? [];
    if (allowedDirs.length === 0) {
      return { ok: false, error: "No allowed log directories are configured" };
    }

    let contained = false;
    for (const allowedDir of allowedDirs) {
      const canonicalAllowedDir = await canonicalizeExistingOrResolved(allowedDir);
      if (isStrictlyInsideDirectory(canonicalPath, canonicalAllowedDir)) {
        contained = true;
        break;
      }
    }

    if (!contained) {
      return { ok: false, error: "Log file path is outside configured allowed log directories" };
    }
  }

  return { ok: true, canonicalPath };
}
