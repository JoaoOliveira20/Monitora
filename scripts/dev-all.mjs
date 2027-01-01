import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

function readEnvVarFromDotEnv(filePath, variableName) {
  if (!existsSync(filePath)) {
    return undefined;
  }
  try {
    const lines = readFileSync(filePath, "utf-8").split(/\r?\n/);
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (line.length === 0 || line.startsWith("#")) {
        continue;
      }
      const separator = line.indexOf("=");
      if (separator === -1) {
        continue;
      }
      const key = line.slice(0, separator).trim();
      if (key !== variableName) {
        continue;
      }
      const value = line.slice(separator + 1).trim().replace(/^["']|["']$/g, "");
      if (value.length > 0) {
        return value;
      }
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function attachPrefixedStream(stream, prefix, target) {
  let remainder = "";
  stream.setEncoding("utf-8");
  stream.on("data", (chunk) => {
    const combined = remainder + chunk;
    const lines = combined.split(/\r?\n/);
    remainder = lines.pop() ?? "";
    for (const line of lines) {
      target.write(`${prefix} ${line}\n`);
    }
  });
  stream.on("end", () => {
    if (remainder.length > 0) {
      target.write(`${prefix} ${remainder}\n`);
      remainder = "";
    }
  });
}

function spawnProcess(label, command, args, options) {
  const child = spawn(command, args, {
    cwd: options.cwd,
    env: options.env,
    stdio: ["inherit", "pipe", "pipe"],
    shell: false,
  });

  if (child.stdout) {
    attachPrefixedStream(child.stdout, `[${label}]`, process.stdout);
  }
  if (child.stderr) {
    attachPrefixedStream(child.stderr, `[${label}]`, process.stderr);
  }
  return child;
}

function killProcessTree(child, signal) {
  if (!child.pid || child.exitCode !== null) {
    return;
  }
  if (process.platform === "win32") {
    try {
      spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], {
        stdio: "ignore",
        shell: false,
      });
    } catch {
      try {
        child.kill();
      } catch {
      }
    }
    return;
  }
  try {
    child.kill(signal);
  } catch {
  }
}

const rootDir = process.cwd();
const webDir = resolve(rootDir, "web");
const dotEnvPath = resolve(rootDir, ".env");

const configuredHttpPort = process.env.HTTP_PORT || readEnvVarFromDotEnv(dotEnvPath, "HTTP_PORT") || "3000";
const backendEnv = { ...process.env };
if (!backendEnv.HTTP_PORT && !readEnvVarFromDotEnv(dotEnvPath, "HTTP_PORT")) {
  backendEnv.HTTP_PORT = configuredHttpPort;
}
const webEnv = {
  ...process.env,
  HTTP_PORT: configuredHttpPort,
};

const tsxCliPath = resolve(rootDir, "node_modules/tsx/dist/cli.mjs");
const viteCliPath = resolve(webDir, "node_modules/vite/bin/vite.js");

if (!existsSync(tsxCliPath)) {
  process.stderr.write("Missing backend dependencies. Run `npm ci` first.\n");
  process.exit(1);
}
if (!existsSync(viteCliPath)) {
  process.stderr.write("Missing frontend dependencies. Run `npm --prefix web ci` first.\n");
  process.exit(1);
}

const backendChild = spawnProcess(
  "api",
  process.execPath,
  [tsxCliPath, "watch", "--env-file-if-exists=.env", "src/index.ts"],
  { cwd: rootDir, env: backendEnv }
);

const webChild = spawnProcess(
  "web",
  process.execPath,
  [viteCliPath],
  { cwd: webDir, env: webEnv }
);

const children = [backendChild, webChild];
let shuttingDown = false;
let exitCode = 0;

function terminateAll(signal) {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  for (const child of children) {
    killProcessTree(child, signal);
  }
  const forceExitTimer = setTimeout(() => {
    process.exit(exitCode);
  }, 5000);
  forceExitTimer.unref();
}

process.on("SIGINT", () => terminateAll("SIGINT"));
process.on("SIGTERM", () => terminateAll("SIGTERM"));

let remaining = children.length;
for (const child of children) {
  child.on("exit", (code) => {
    remaining -= 1;
    if (!shuttingDown && typeof code === "number" && code !== 0) {
      exitCode = code;
      terminateAll("SIGTERM");
    }
    if (remaining <= 0) {
      process.exit(exitCode);
    }
  });
}
