import type { Stats } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

import {
  createWebMatchApi,
  isWebMatchApiHostAllowed,
  isWebMatchApiOriginAllowed,
  validateWebMatchTemplate,
  type WebMatchApi,
  type WebMatchApiOptions,
  type WebMatchJobsService,
  type WebMatchTemplate,
} from "./web-match-api.ts";
import { readViewerExportInputFile } from "./viewer-export.ts";
import { createWebBenchmarkApi, type WebBenchmarkApi } from "./web-benchmark-api.ts";
import { createCanonicalWebMatchJobsService } from "./web-match-jobs-adapter.ts";

export const WEB_PREVIEW_HOST = "127.0.0.1";
export const WEB_PREVIEW_DEFAULT_PORT = 4790;

export interface WebPreviewOptions {
  readonly distDir: string;
  readonly commit: string;
  readonly port?: number;
  readonly version?: string;
  readonly matchJobs?: WebMatchJobsService | null;
  readonly matchTemplates?: readonly WebMatchTemplate[];
  readonly matchTemplatePaths?: readonly string[];
  readonly matchStoreDir?: string;
  readonly benchmarkLibraryDir?: string;
  readonly maxConcurrentMutations?: number;
  readonly maxConcurrentJobs?: number;
}

export interface WebPreviewServer {
  readonly server: Server;
  readonly host: string;
  readonly port: number;
  readonly url: string;
  close(): Promise<void>;
}

interface HandlerConfig {
  readonly distRoot: string;
  readonly commit: string;
  readonly version?: string;
  readonly matchApi: WebMatchApi;
  readonly benchmarkApi: WebBenchmarkApi;
}

interface ParsedPath {
  readonly segments: readonly string[];
  readonly trailingSlash: boolean;
}

function hasControlCharacters(value: string): boolean {
  return /[\u0000-\u001f\u007f]/.test(value);
}

function validateCommit(commit: unknown): string {
  if (typeof commit !== "string" || commit.trim().length === 0) {
    throw new Error(
      "Web preview commit must be an explicit non-empty build SHA",
    );
  }
  if (hasControlCharacters(commit)) {
    throw new Error("Web preview commit contains control characters");
  }
  return commit;
}

function validateVersion(version: unknown): string | undefined {
  if (version === undefined) {
    return undefined;
  }
  if (typeof version !== "string" || version.trim().length === 0) {
    throw new Error("Web preview version must be a non-empty string");
  }
  if (hasControlCharacters(version)) {
    throw new Error("Web preview version contains control characters");
  }
  return version;
}

function validatePort(port: unknown): number {
  if (
    typeof port !== "number" ||
    !Number.isInteger(port) ||
    port < 0 ||
    port > 65535
  ) {
    throw new Error(
      `Web preview port must be an integer between 0 and 65535, got ${String(port)}`,
    );
  }
  return port;
}

async function resolveDistRoot(distDir: unknown): Promise<string> {
  if (typeof distDir !== "string" || distDir.length === 0) {
    throw new Error("Web preview dist directory path is required");
  }
  const absolute = path.resolve(distDir);
  let info: Stats;
  try {
    info = await stat(absolute);
  } catch (error) {
    const code =
      typeof error === "object" && error !== null && "code" in error
        ? String((error as { code?: unknown }).code)
        : "";
    if (code === "ENOENT") {
      throw new Error(`Web preview dist directory is missing: ${absolute}`);
    }
    throw new Error(
      `Web preview dist directory is inaccessible: ${absolute}`,
    );
  }
  if (!info.isDirectory()) {
    throw new Error(`Web preview dist path is not a directory: ${absolute}`);
  }
  return realpath(absolute);
}

function parseRawPath(rawPath: string): ParsedPath | null {
  if (!rawPath.startsWith("/")) {
    return null;
  }
  if (
    rawPath.includes("\\") ||
    rawPath.includes("#") ||
    rawPath.includes("//") ||
    hasControlCharacters(rawPath)
  ) {
    return null;
  }
  if (rawPath === "/") {
    return { segments: Object.freeze([]), trailingSlash: true };
  }
  const trailingSlash = rawPath.endsWith("/");
  const body = trailingSlash ? rawPath.slice(1, -1) : rawPath.slice(1);
  if (body.length === 0) {
    return trailingSlash ? { segments: Object.freeze([]), trailingSlash } : null;
  }
  const rawSegments = body.split("/");
  const segments: string[] = [];
  for (const rawSegment of rawSegments) {
    if (rawSegment.length === 0) {
      return null;
    }
    let decoded: string;
    try {
      decoded = decodeURIComponent(rawSegment);
    } catch {
      return null;
    }
    if (
      decoded.length === 0 ||
      decoded.startsWith(".") ||
      decoded.includes("/") ||
      decoded.includes("\\") ||
      hasControlCharacters(decoded)
    ) {
      return null;
    }
    segments.push(decoded);
  }
  return { segments: Object.freeze(segments), trailingSlash };
}

function isWithin(root: string, candidate: string): boolean {
  if (candidate === root) {
    return true;
  }
  const prefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
  return candidate.startsWith(prefix);
}

function contentTypeFor(filePath: string): string {
  const extension = path.extname(filePath).toLowerCase();
  switch (extension) {
    case ".html":
    case ".htm":
      return "text/html; charset=utf-8";
    case ".js":
    case ".mjs":
      return "text/javascript; charset=utf-8";
    case ".css":
      return "text/css; charset=utf-8";
    case ".json":
    case ".map":
      return "application/json; charset=utf-8";
    case ".svg":
      return "image/svg+xml";
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".gif":
      return "image/gif";
    case ".webp":
      return "image/webp";
    case ".ico":
      return "image/x-icon";
    case ".woff":
      return "font/woff";
    case ".woff2":
      return "font/woff2";
    case ".ttf":
      return "font/ttf";
    case ".txt":
      return "text/plain; charset=utf-8";
    case ".wasm":
      return "application/wasm";
    default:
      return "application/octet-stream";
  }
}

function respond(
  res: ServerResponse,
  status: number,
  body: Buffer,
  contentType: string,
  head: boolean,
  extraHeaders: Readonly<Record<string, string>> = {},
): void {
  const headers: Record<string, string | number> = {
    "Content-Type": contentType,
    "Content-Length": body.byteLength,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...extraHeaders,
  };
  res.writeHead(status, headers);
  if (head) {
    res.end();
  } else {
    res.end(body);
  }
}

function respondText(
  res: ServerResponse,
  status: number,
  text: string,
  head: boolean,
  extraHeaders?: Readonly<Record<string, string>>,
): void {
  respond(
    res,
    status,
    Buffer.from(text, "utf8"),
    "text/plain; charset=utf-8",
    head,
    extraHeaders,
  );
}

async function serveStatic(
  res: ServerResponse,
  parsed: ParsedPath,
  head: boolean,
  distRoot: string,
): Promise<void> {
  let candidate =
    parsed.segments.length === 0
      ? distRoot
      : path.resolve(distRoot, ...parsed.segments);
  if (!isWithin(distRoot, candidate)) {
    respondText(res, 403, "Forbidden\n", head);
    return;
  }

  let info: Stats;
  try {
    info = await stat(candidate);
  } catch {
    respondText(res, 404, "Not Found\n", head);
    return;
  }

  if (parsed.trailingSlash && parsed.segments.length > 0 && !info.isDirectory()) {
    respondText(res, 404, "Not Found\n", head);
    return;
  }

  if (info.isDirectory()) {
    candidate = path.join(candidate, "index.html");
    if (!isWithin(distRoot, candidate)) {
      respondText(res, 403, "Forbidden\n", head);
      return;
    }
    try {
      info = await stat(candidate);
    } catch {
      respondText(res, 404, "Not Found\n", head);
      return;
    }
  }

  if (!info.isFile()) {
    respondText(res, 404, "Not Found\n", head);
    return;
  }

  let realCandidate: string;
  try {
    realCandidate = await realpath(candidate);
  } catch {
    respondText(res, 404, "Not Found\n", head);
    return;
  }
  if (!isWithin(distRoot, realCandidate)) {
    respondText(res, 403, "Forbidden\n", head);
    return;
  }

  let realInfo: Stats;
  try {
    realInfo = await stat(realCandidate);
  } catch {
    respondText(res, 404, "Not Found\n", head);
    return;
  }
  if (!realInfo.isFile()) {
    respondText(res, 404, "Not Found\n", head);
    return;
  }

  let data: Buffer;
  try {
    data = await readFile(realCandidate);
  } catch {
    respondText(res, 404, "Not Found\n", head);
    return;
  }
  respond(res, 200, data, contentTypeFor(realCandidate), head);
}

async function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
  config: HandlerConfig,
): Promise<void> {
  const method = req.method ?? "GET";
  const head = method === "HEAD";
  const rawUrl = req.url;
  if (typeof rawUrl !== "string" || !rawUrl.startsWith("/")) {
    respondText(res, 400, "Bad Request\n", head);
    return;
  }
  if (rawUrl.includes("\\") || hasControlCharacters(rawUrl)) {
    respondText(res, 403, "Forbidden\n", head);
    return;
  }
  const queryIndex = rawUrl.indexOf("?");
  const rawPath = queryIndex === -1 ? rawUrl : rawUrl.slice(0, queryIndex);
  const parsed = parseRawPath(rawPath);
  if (parsed === null) {
    respondText(res, 403, "Forbidden\n", head);
    return;
  }

  const route = {
    segments: parsed.segments,
    trailingSlash: parsed.trailingSlash,
    hasQuery: queryIndex !== -1,
  };
  if (await config.matchApi.handle(req, res, route)) {
    return;
  }
  if (await config.benchmarkApi.handle(req, res, route)) {
    return;
  }

  if (method !== "GET" && method !== "HEAD") {
    respondText(res, 405, "Method Not Allowed\n", false, {
      Allow: "GET, HEAD",
    });
    return;
  }

  if (parsed.segments.length > 0 && parsed.segments[0] === "api") {
    if (
      !isWebMatchApiHostAllowed(req) ||
      !isWebMatchApiOriginAllowed(req, false)
    ) {
      respondText(res, 403, "Forbidden\n", head);
      return;
    }
    if (
      parsed.segments.length === 2 &&
      parsed.segments[1] === "health" &&
      !parsed.trailingSlash
    ) {
      const payload =
        config.version === undefined
          ? { ok: true, commit: config.commit }
          : { ok: true, commit: config.commit, version: config.version };
      respond(
        res,
        200,
        Buffer.from(JSON.stringify(payload), "utf8"),
        "application/json; charset=utf-8",
        head,
      );
      return;
    }
    respondText(res, 404, "Not Found\n", head);
    return;
  }

  await serveStatic(res, parsed, head, config.distRoot);
}

const MATCH_TEMPLATE_FILE_LIMIT_BYTES = 128 * 1024;

function loadOperatorMatchTemplateFile(filename: string): WebMatchTemplate {
  if (typeof filename !== "string" || filename.trim().length === 0) {
    throw new Error("Web match template path must be a non-empty path");
  }
  let raw: string;
  try {
    raw = readViewerExportInputFile(filename, {
      maxInputBytes: MATCH_TEMPLATE_FILE_LIMIT_BYTES,
    });
  } catch {
    throw new Error(
      "Web match template file must be a readable regular JSON file",
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("Web match template file is not valid JSON");
  }
  return validateWebMatchTemplate(parsed);
}

function loadOperatorMatchTemplates(
  options: WebPreviewOptions,
): readonly WebMatchTemplate[] {
  const templates: WebMatchTemplate[] = [];
  if (options.matchTemplates !== undefined) {
    if (!Array.isArray(options.matchTemplates)) {
      throw new Error("Web match templates must be an array");
    }
    for (const template of options.matchTemplates) {
      templates.push(validateWebMatchTemplate(template));
    }
  }
  if (options.matchTemplatePaths !== undefined) {
    if (!Array.isArray(options.matchTemplatePaths)) {
      throw new Error("Web match template paths must be an array");
    }
    for (const filename of options.matchTemplatePaths) {
      templates.push(loadOperatorMatchTemplateFile(filename));
    }
  }
  return templates;
}

export async function startWebPreviewServer(
  options: WebPreviewOptions,
): Promise<WebPreviewServer> {
  const commit = validateCommit(options.commit);
  const version = validateVersion(options.version);
  const port = validatePort(options.port ?? WEB_PREVIEW_DEFAULT_PORT);
  const distRoot = await resolveDistRoot(options.distDir);
  if (
    options.matchStoreDir !== undefined &&
    (typeof options.matchStoreDir !== "string" ||
      options.matchStoreDir.trim().length === 0)
  ) {
    throw new Error("Web match store directory must be a non-empty path");
  }
  if (
    options.benchmarkLibraryDir !== undefined &&
    (typeof options.benchmarkLibraryDir !== "string" ||
      options.benchmarkLibraryDir.trim().length === 0)
  ) {
    throw new Error("Web benchmark library directory must be a non-empty path");
  }
  const operatorTemplates = loadOperatorMatchTemplates(options);
  const matchService =
    options.matchJobs === null
      ? undefined
      : options.matchJobs ??
        createCanonicalWebMatchJobsService({ storeDir: options.matchStoreDir });
  const matchApiOptions: WebMatchApiOptions = {
    service: matchService,
    templates: operatorTemplates,
    maxConcurrentMutations: options.maxConcurrentMutations,
    maxConcurrentJobs: options.maxConcurrentJobs,
  };
  const matchApi = createWebMatchApi(matchApiOptions);
  const benchmarkApi = createWebBenchmarkApi(
    options.benchmarkLibraryDir === undefined
      ? {}
      : { libraryDir: options.benchmarkLibraryDir },
  );

  const server = createServer((req, res) => {
    void handleRequest(req, res, {
      distRoot,
      commit,
      version,
      matchApi,
      benchmarkApi,
    }).catch(() => {
      if (!res.headersSent) {
        try {
          respondText(res, 500, "Internal Server Error\n", false);
        } catch {
          res.destroy();
        }
      } else {
        res.destroy();
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (error: NodeJS.ErrnoException): void => {
      server.removeListener("listening", onListening);
      if (error.code === "EADDRINUSE") {
        reject(
          new Error(
            `Web preview port ${port} is already in use on ${WEB_PREVIEW_HOST}`,
          ),
        );
      } else if (error.code === "EACCES") {
        reject(
          new Error(
            `Web preview cannot bind ${WEB_PREVIEW_HOST}:${port}: permission denied`,
          ),
        );
      } else {
        reject(
          new Error(
            `Web preview failed to listen on ${WEB_PREVIEW_HOST}:${port}: ${error.message}`,
          ),
        );
      }
    };
    const onListening = (): void => {
      server.removeListener("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, WEB_PREVIEW_HOST);
  });

  const address = server.address();
  if (address === null || typeof address === "string") {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    throw new Error("Web preview failed to obtain a TCP listen address");
  }
  if (address.address !== WEB_PREVIEW_HOST) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    throw new Error(
      `Web preview bound unexpected host ${address.address} instead of ${WEB_PREVIEW_HOST}`,
    );
  }
  const actualPort = address.port;

  let closing: Promise<void> | null = null;
  const close = (): Promise<void> => {
    if (closing !== null) {
      return closing;
    }
    closing = new Promise<void>((resolve, reject) => {
      if (!server.listening) {
        resolve();
        return;
      }
      server.close((error) => {
        if (error) {
          reject(error);
        } else {
          resolve();
        }
      });
      server.closeAllConnections();
    });
    return closing;
  };

  return Object.freeze({
    server,
    host: WEB_PREVIEW_HOST,
    port: actualPort,
    url: `http://${WEB_PREVIEW_HOST}:${actualPort}/`,
    close,
  });
}

export function parseWebPreviewArgs(
  argv: readonly string[],
): WebPreviewOptions {
  let distDir = "web/dist";
  let commit: string | undefined;
  let port: number | undefined;
  let version: string | undefined;
  let matchStoreDir: string | undefined;
  let benchmarkLibraryDir: string | undefined;
  const matchTemplatePaths: string[] = [];

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    let flag = arg;
    let inlineValue: string | undefined;
    const equalsIndex = arg.indexOf("=");
    if (arg.startsWith("--") && equalsIndex > 2) {
      flag = arg.slice(0, equalsIndex);
      inlineValue = arg.slice(equalsIndex + 1);
    }
    const takeValue = (): string => {
      if (inlineValue !== undefined) {
        return inlineValue;
      }
      const next = argv[index + 1];
      if (next === undefined || next.startsWith("--")) {
        throw new Error(`Missing value for ${flag}`);
      }
      index += 1;
      return next;
    };
    switch (flag) {
      case "--dist":
        distDir = takeValue();
        break;
      case "--commit":
        commit = takeValue();
        break;
      case "--version":
        version = takeValue();
        break;
      case "--match-store": {
        const value = takeValue();
        if (value.trim().length === 0) {
          throw new Error("Missing value for --match-store");
        }
        if (matchStoreDir !== undefined) {
          throw new Error("Duplicate argument: --match-store");
        }
        matchStoreDir = value;
        break;
      }
      case "--benchmark-library": {
        const value = takeValue();
        if (value.trim().length === 0) {
          throw new Error("Missing value for --benchmark-library");
        }
        if (benchmarkLibraryDir !== undefined) {
          throw new Error("Duplicate argument: --benchmark-library");
        }
        benchmarkLibraryDir = value;
        break;
      }
      case "--match-template": {
        const value = takeValue();
        if (value.trim().length === 0) {
          throw new Error("Missing value for --match-template");
        }
        matchTemplatePaths.push(value);
        break;
      }
      case "--port": {
        const raw = takeValue();
        if (raw.trim().length === 0) {
          throw new Error("Missing value for --port");
        }
        const parsed = Number(raw);
        if (!Number.isInteger(parsed)) {
          throw new Error(`Invalid --port value: ${raw}`);
        }
        port = parsed;
        break;
      }
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (commit === undefined || commit.trim().length === 0) {
    throw new Error("Missing required --commit <sha>");
  }
  return {
    distDir,
    commit,
    port,
    version,
    ...(matchStoreDir === undefined ? {} : { matchStoreDir }),
    ...(benchmarkLibraryDir === undefined
      ? {}
      : { benchmarkLibraryDir }),
    ...(matchTemplatePaths.length === 0
      ? {}
      : { matchTemplatePaths }),
  };
}

export async function runWebPreviewCli(
  argv: readonly string[],
): Promise<number> {
  try {
    const options = parseWebPreviewArgs(argv);
    const server = await startWebPreviewServer(options);
    console.log(
      `AI Arena web preview listening on ${server.url} (commit ${options.commit})`,
    );
    let shutdownFailed = false;
    await new Promise<void>((resolve) => {
      const shutdown = (): void => {
        void server.close().then(
          () => resolve(),
          (error: unknown) => {
            console.error(
              `Web preview shutdown error: ${error instanceof Error ? error.message : String(error)}`,
            );
            shutdownFailed = true;
            resolve();
          },
        );
      };
      process.once("SIGINT", shutdown);
      process.once("SIGTERM", shutdown);
    });
    return shutdownFailed ? 1 : 0;
  } catch (error) {
    console.error(
      `Web preview error: ${error instanceof Error ? error.message : String(error)}`,
    );
    return 1;
  }
}

function isDirectExecution(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) {
    return false;
  }
  try {
    return pathToFileURL(path.resolve(entry)).href === import.meta.url;
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  void runWebPreviewCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
