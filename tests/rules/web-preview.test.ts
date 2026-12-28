import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  WEB_PREVIEW_DEFAULT_PORT,
  WEB_PREVIEW_HOST,
  startWebPreviewServer,
  type WebPreviewOptions,
  type WebPreviewServer,
} from "../../src/web-preview.ts";

const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const VERSION = "1.2.3-preview-test";
const WEB_PREVIEW_SCRIPT = fileURLToPath(
  new URL("../../src/web-preview.ts", import.meta.url),
);

const INDEX_HTML =
  "<!doctype html><html><body><div id=\"root\">AI Arena preview</div></body></html>\n";
const APP_JS = "export const preview = \"ok\";\n";
const APP_CSS = "body { color: #0f172a; }\n";
const DATA_JSON = "{\"fixture\":true}\n";
const LOGO_SVG = "<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>\n";
const PIXEL_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0xff, 0x7f,
]);

interface Fixture {
  readonly root: string;
  readonly dist: string;
}

async function createFixture(): Promise<Fixture> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "aiarena-web-preview-"));
  const dist = path.join(root, "dist");
  await fs.mkdir(path.join(dist, "assets"), { recursive: true });
  await fs.writeFile(path.join(dist, "index.html"), INDEX_HTML, "utf8");
  await fs.writeFile(path.join(dist, "assets", "app.js"), APP_JS, "utf8");
  await fs.writeFile(path.join(dist, "assets", "app.css"), APP_CSS, "utf8");
  await fs.writeFile(path.join(dist, "assets", "data.json"), DATA_JSON, "utf8");
  await fs.writeFile(path.join(dist, "assets", "logo.svg"), LOGO_SVG, "utf8");
  await fs.writeFile(path.join(dist, "assets", "pixel.png"), PIXEL_PNG);
  await fs.writeFile(path.join(root, "secret.txt"), "TOP SECRET\n", "utf8");
  await fs.writeFile(path.join(dist, ".env"), "SECRET_ENV=1\n", "utf8");
  await fs.symlink(
    path.join(root, "secret.txt"),
    path.join(dist, "leak.txt"),
  );
  return { root, dist };
}

interface RawResponse {
  readonly status: number;
  readonly headers: http.IncomingHttpHeaders;
  readonly body: Buffer;
}

function rawRequest(
  port: number,
  requestPath: string,
  options: {
    readonly method?: string;
    readonly headers?: Record<string, string>;
  } = {},
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: requestPath,
        method: options.method ?? "GET",
        headers: options.headers,
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

function listenOnEphemeral(
  server: http.Server,
): Promise<AddressInfo> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        reject(new Error("expected TCP address"));
        return;
      }
      resolve(address);
    });
  });
}

function closeHttpServer(server: http.Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

test("web-preview constants require loopback-only default port", () => {
  assert.equal(WEB_PREVIEW_HOST, "127.0.0.1");
  assert.equal(WEB_PREVIEW_DEFAULT_PORT, 4790);
});

test("health endpoint returns explicit commit/version, no CORS, and loopback URL", { timeout: 10000 }, async (t) => {
  const fixture = await createFixture();
  t.after(async () => {
    await fs.rm(fixture.root, { recursive: true, force: true });
  });

  const server = await startWebPreviewServer({
    distDir: fixture.dist,
    commit: COMMIT,
    version: VERSION,
    port: 0,
  });
  t.after(async () => {
    await server.close();
  });

  assert.equal(server.host, "127.0.0.1");
  assert.ok(server.port > 0);
  assert.equal(server.url, `http://127.0.0.1:${server.port}/`);
  const address = server.server.address();
  assert.ok(address !== null && typeof address !== "string");
  assert.equal(address.address, "127.0.0.1");

  const response = await rawRequest(server.port, "/api/health");
  assert.equal(response.status, 200);
  assert.equal(
    response.headers["content-type"],
    "application/json; charset=utf-8",
  );
  assert.equal(response.headers["cache-control"], "no-store");
  assert.equal(response.headers["x-content-type-options"], "nosniff");
  assert.equal(response.headers["access-control-allow-origin"], undefined);
  const expectedPayload = { ok: true, commit: COMMIT, version: VERSION };
  assert.deepEqual(JSON.parse(response.body.toString("utf8")), expectedPayload);
  assert.deepEqual(response.body, Buffer.from(JSON.stringify(expectedPayload)));

  const crossOrigin = await rawRequest(server.port, "/api/health", {
    headers: { Origin: "http://evil.example" },
  });
  assert.equal(crossOrigin.status, 403);
  assert.equal(crossOrigin.headers["access-control-allow-origin"], undefined);

  const sameOrigin = await rawRequest(server.port, "/api/health", {
    headers: { Origin: `http://127.0.0.1:${server.port}` },
  });
  assert.equal(sameOrigin.status, 200);

  const options = await rawRequest(server.port, "/api/health", {
    method: "OPTIONS",
  });
  assert.equal(options.status, 405);
  assert.equal(options.headers["access-control-allow-origin"], undefined);

  const post = await rawRequest(server.port, "/api/health", {
    method: "POST",
  });
  assert.equal(post.status, 405);

  const unknownApi = await rawRequest(server.port, "/api/other");
  assert.equal(unknownApi.status, 404);
  const trailingApi = await rawRequest(server.port, "/api/health/");
  assert.equal(trailingApi.status, 404);

  const serverWithoutVersion = await startWebPreviewServer({
    distDir: fixture.dist,
    commit: COMMIT,
    port: 0,
  });
  t.after(async () => {
    await serverWithoutVersion.close();
  });
  const bare = await rawRequest(serverWithoutVersion.port, "/api/health");
  assert.equal(bare.status, 200);
  assert.deepEqual(JSON.parse(bare.body.toString("utf8")), {
    ok: true,
    commit: COMMIT,
  });
});

test("serves fixture build files with exact bytes and content types", { timeout: 10000 }, async (t) => {
  const fixture = await createFixture();
  t.after(async () => {
    await fs.rm(fixture.root, { recursive: true, force: true });
  });
  const server = await startWebPreviewServer({
    distDir: fixture.dist,
    commit: COMMIT,
    port: 0,
  });
  t.after(async () => {
    await server.close();
  });

  const cases: Array<{
    readonly requestPath: string;
    readonly bytes: Buffer;
    readonly contentType: string;
  }> = [
    {
      requestPath: "/",
      bytes: Buffer.from(INDEX_HTML, "utf8"),
      contentType: "text/html; charset=utf-8",
    },
    {
      requestPath: "/index.html",
      bytes: Buffer.from(INDEX_HTML, "utf8"),
      contentType: "text/html; charset=utf-8",
    },
    {
      requestPath: "/assets/app.js",
      bytes: Buffer.from(APP_JS, "utf8"),
      contentType: "text/javascript; charset=utf-8",
    },
    {
      requestPath: "/assets/app.js?v=1",
      bytes: Buffer.from(APP_JS, "utf8"),
      contentType: "text/javascript; charset=utf-8",
    },
    {
      requestPath: "/assets/app.css",
      bytes: Buffer.from(APP_CSS, "utf8"),
      contentType: "text/css; charset=utf-8",
    },
    {
      requestPath: "/assets/data.json",
      bytes: Buffer.from(DATA_JSON, "utf8"),
      contentType: "application/json; charset=utf-8",
    },
    {
      requestPath: "/assets/logo.svg",
      bytes: Buffer.from(LOGO_SVG, "utf8"),
      contentType: "image/svg+xml",
    },
    {
      requestPath: "/assets/pixel.png",
      bytes: PIXEL_PNG,
      contentType: "image/png",
    },
  ];

  for (const entry of cases) {
    const response = await rawRequest(server.port, entry.requestPath);
    assert.equal(response.status, 200, entry.requestPath);
    assert.equal(response.headers["content-type"], entry.contentType);
    assert.equal(response.headers["x-content-type-options"], "nosniff");
    assert.equal(response.headers["access-control-allow-origin"], undefined);
    assert.equal(
      Number(response.headers["content-length"]),
      entry.bytes.byteLength,
    );
    assert.deepEqual(response.body, entry.bytes, entry.requestPath);
  }

  const head = await rawRequest(server.port, "/assets/app.js", {
    method: "HEAD",
  });
  assert.equal(head.status, 200);
  assert.equal(
    head.headers["content-type"],
    "text/javascript; charset=utf-8",
  );
  assert.equal(head.body.byteLength, 0);
  assert.equal(
    Number(head.headers["content-length"]),
    Buffer.byteLength(APP_JS, "utf8"),
  );

  const directoryWithoutIndex = await rawRequest(server.port, "/assets/");
  assert.equal(directoryWithoutIndex.status, 404);
  const missing = await rawRequest(server.port, "/missing.js");
  assert.equal(missing.status, 404);
});

test("rejects traversal, dotfiles, and symlink escapes without leaking outside bytes", { timeout: 10000 }, async (t) => {
  const fixture = await createFixture();
  t.after(async () => {
    await fs.rm(fixture.root, { recursive: true, force: true });
  });
  const server = await startWebPreviewServer({
    distDir: fixture.dist,
    commit: COMMIT,
    port: 0,
  });
  t.after(async () => {
    await server.close();
  });

  const forbiddenPaths = [
    "/../secret.txt",
    "/assets/../../secret.txt",
    "/assets/../app.js",
    "/%2e%2e/secret.txt",
    "/%2E%2E/secret.txt",
    "/..%2fsecret.txt",
    "/%2e%2e%2fsecret.txt",
    "/assets/%2e%2e/%2e%2e/secret.txt",
    "/%5c..%5csecret.txt",
    "/assets//app.js",
    "/.env",
    "/assets/.env",
    "/%2e",
    "/%2e%2e",
    "/leak.txt",
    "/assets/app.js%00",
  ];
  for (const forbiddenPath of forbiddenPaths) {
    const response = await rawRequest(server.port, forbiddenPath);
    assert.equal(response.status, 403, forbiddenPath);
    const text = response.body.toString("utf8");
    assert.ok(!text.includes("TOP SECRET"), forbiddenPath);
    assert.ok(!text.includes("SECRET_ENV"), forbiddenPath);
  }
});

test("hard-fails on missing/non-directory dist, invalid options, and occupied port", { timeout: 10000 }, async (t) => {
  const fixture = await createFixture();
  t.after(async () => {
    await fs.rm(fixture.root, { recursive: true, force: true });
  });

  const leakedServers: WebPreviewServer[] = [];
  t.after(async () => {
    while (leakedServers.length > 0) {
      const server = leakedServers.pop();
      if (server !== undefined) {
        await server.close();
      }
    }
  });
  const expectRejectedStart = async (
    options: WebPreviewOptions,
    pattern: RegExp,
  ): Promise<void> => {
    leakedServers.length = 0;
    await assert.rejects(async () => {
      leakedServers.push(await startWebPreviewServer(options));
    }, pattern);
    if (leakedServers.length > 0) {
      const server = leakedServers.pop();
      if (server !== undefined) {
        await server.close();
      }
      throw new Error("server started when it should have failed");
    }
  };

  await expectRejectedStart(
    {
      distDir: path.join(fixture.root, "missing-dist"),
      commit: COMMIT,
      port: 0,
    },
    /dist.*missing|missing.*dist|directory/i,
  );
  await expectRejectedStart(
    {
      distDir: path.join(fixture.root, "secret.txt"),
      commit: COMMIT,
      port: 0,
    },
    /directory|dist/i,
  );
  await expectRejectedStart(
    { distDir: fixture.dist, commit: "", port: 0 },
    /commit/i,
  );
  await expectRejectedStart(
    { distDir: fixture.dist, commit: "   ", port: 0 },
    /commit/i,
  );
  await expectRejectedStart(
    { distDir: fixture.dist, commit: COMMIT, port: -1 },
    /port/i,
  );
  await expectRejectedStart(
    { distDir: fixture.dist, commit: COMMIT, port: 70000 },
    /port/i,
  );

  const holder = http.createServer((_req, res) => {
    res.end("holder");
  });
  const holderAddress = await listenOnEphemeral(holder);
  t.after(async () => {
    await closeHttpServer(holder);
  });

  await expectRejectedStart(
    { distDir: fixture.dist, commit: COMMIT, port: holderAddress.port },
    /in use|EADDRINUSE/i,
  );
});

test("clean shutdown stops accepting connections and releases the port", { timeout: 10000 }, async (t) => {
  const fixture = await createFixture();
  t.after(async () => {
    await fs.rm(fixture.root, { recursive: true, force: true });
  });
  const server = await startWebPreviewServer({
    distDir: fixture.dist,
    commit: COMMIT,
    port: 0,
  });
  let alreadyClosed = false;
  t.after(async () => {
    if (!alreadyClosed) {
      await server.close();
    }
  });

  const port = server.port;
  const health = await rawRequest(port, "/api/health");
  assert.equal(health.status, 200);

  await server.close();
  alreadyClosed = true;
  await server.close();

  await assert.rejects(rawRequest(port, "/api/health"), /ECONNREFUSED|connect/i);

  const probe = http.createServer((_req, res) => {
    res.end("probe");
  });
  const probeAddress = await listenOnEphemeralOn(probe, port);
  assert.equal(probeAddress.port, port);
  await closeHttpServer(probe);
});

function listenOnEphemeralOn(
  server: http.Server,
  port: number,
): Promise<AddressInfo> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        reject(new Error("expected TCP address"));
        return;
      }
      resolve(address);
    });
  });
}

test("CLI hard-fails with non-zero exit for missing dist, missing commit, and occupied port", { timeout: 15000 }, async (t) => {
  const fixture = await createFixture();
  t.after(async () => {
    await fs.rm(fixture.root, { recursive: true, force: true });
  });

  const missingDist = spawnSync(
    process.execPath,
    [
      WEB_PREVIEW_SCRIPT,
      "--dist",
      path.join(fixture.root, "missing-dist"),
      "--commit",
      COMMIT,
      "--port",
      "0",
    ],
    { encoding: "utf8", timeout: 5000 },
  );
  assert.equal(missingDist.error, undefined);
  assert.equal(missingDist.status, 1, missingDist.stderr);
  assert.match(missingDist.stderr, /dist|missing/i);

  const missingCommit = spawnSync(
    process.execPath,
    [
      WEB_PREVIEW_SCRIPT,
      "--dist",
      fixture.dist,
      "--port",
      "0",
    ],
    { encoding: "utf8", timeout: 5000 },
  );
  assert.equal(missingCommit.error, undefined);
  assert.equal(missingCommit.status, 1, missingCommit.stderr);
  assert.match(missingCommit.stderr, /commit/i);

  const holder = http.createServer((_req, res) => {
    res.end("holder");
  });
  const holderAddress = await listenOnEphemeral(holder);
  t.after(async () => {
    await closeHttpServer(holder);
  });

  const occupiedPort = spawnSync(
    process.execPath,
    [
      WEB_PREVIEW_SCRIPT,
      "--dist",
      fixture.dist,
      "--commit",
      COMMIT,
      "--port",
      String(holderAddress.port),
    ],
    { encoding: "utf8", timeout: 5000 },
  );
  assert.equal(occupiedPort.error, undefined);
  assert.equal(occupiedPort.status, 1, occupiedPort.stderr);
  assert.match(occupiedPort.stderr, /in use|EADDRINUSE|port/i);
});
