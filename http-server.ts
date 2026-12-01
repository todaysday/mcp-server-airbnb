import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { isIP } from "node:net";
import { timingSafeEqual } from "node:crypto";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

// Optional private HTTP deployment, adapted from danielk-am's 1157202. The
// application remains stdio by default; HTTP never starts during module import.
const BODY_LIMIT = 1024 * 1024;
const BODY_TIMEOUT_MS = 10000;
const REQUEST_TIMEOUT_MS = 120000;
const MAX_ACTIVE_REQUESTS = 32;
const CORS_HEADERS = ["authorization", "content-type", "accept", "mcp-protocol-version"];
type Logger = (level: "info" | "warn" | "error", message: string, data?: Record<string, unknown>) => void;

function csv(value: string | undefined, name: string): string[] {
  if (value === undefined || value === "") return [];
  const entries = value.split(",").map(part => part.trim());
  if (entries.some(part => !part)) throw new Error(`${name} must be a comma-separated list without empty entries`);
  return [...new Set(entries)];
}

function authority(value: string): URL {
  if (!value || /[\s/@\\?#*]/.test(value)) throw new Error("Invalid HTTP host");
  const url = new URL(`http://${value}`);
  if (url.username || url.password || url.pathname !== "/" || !url.hostname) throw new Error("Invalid HTTP host");
  return url;
}

export function readHttpConfig(env: NodeJS.ProcessEnv = process.env) {
  if (env.MCP_TRANSPORT !== undefined && !["stdio", "http"].includes(env.MCP_TRANSPORT)) {
    throw new Error("MCP_TRANSPORT must be stdio or http");
  }
  const token = env.MCP_AUTH_TOKEN;
  if (!token || !/^[\x21-\x7e]{32,512}$/.test(token)) {
    throw new Error("HTTP mode requires MCP_AUTH_TOKEN with 32 to 512 printable non-whitespace characters");
  }
  const portText = env.PORT ?? "3000";
  if (!/^[1-9]\d{0,4}$/.test(portText) || Number(portText) > 65535) throw new Error("PORT must be a whole number between 1 and 65535");
  const host = env.MCP_HTTP_HOST ?? "127.0.0.1";
  if (host !== "localhost" && !isIP(host)) throw new Error("MCP_HTTP_HOST must be localhost or an IP address");
  const hosts = csv(env.MCP_ALLOWED_HOSTS, "MCP_ALLOWED_HOSTS");
  if (!["localhost", "127.0.0.1", "::1"].includes(host) && hosts.length === 0) {
    throw new Error("A non-loopback MCP_HTTP_HOST requires explicit MCP_ALLOWED_HOSTS");
  }
  const allowedHosts = (hosts.length ? hosts : ["localhost", "127.0.0.1", "[::1]"]).map(value => {
    try {
      const parsed = authority(value);
      return { hostname: parsed.hostname, port: /:\d+$/.test(value) ? parsed.port || "80" : undefined };
    }
    catch { throw new Error("MCP_ALLOWED_HOSTS must contain hostnames or IP addresses with optional ports, without wildcards or URL paths"); }
  });
  const allowedOrigins = csv(env.MCP_ALLOWED_ORIGINS, "MCP_ALLOWED_ORIGINS").map(value => {
    try {
      const url = new URL(value);
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.pathname !== "/" || url.search || url.hash || value.includes("*")) throw new Error();
      return url.origin;
    } catch { throw new Error("MCP_ALLOWED_ORIGINS must contain exact HTTP or HTTPS origins without paths, credentials or wildcards"); }
  });
  return { token, host, port: Number(portText), allowedHosts, allowedOrigins };
}

function bearerMatches(header: string | undefined, expected: string): boolean {
  const match = header?.match(/^Bearer ([\x21-\x7e]+)$/i);
  if (!match) return false;
  const provided = Buffer.from(match[1]);
  const secret = Buffer.from(expected);
  return provided.length === secret.length && timingSafeEqual(provided, secret);
}

class HttpError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

function json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", ...headers });
  res.end(JSON.stringify(body));
}

function readBody(req: IncomingMessage): Promise<unknown> {
  if (Number(req.headers["content-length"]) > BODY_LIMIT) return Promise.reject(new HttpError(413, "Request body exceeds 1 MiB"));
  return new Promise((resolve, reject) => {
    let bytes = 0;
    const chunks: Buffer[] = [];
    const timer = setTimeout(() => finish(new HttpError(408, "Request body timed out")), BODY_TIMEOUT_MS);
    const cleanup = () => {
      clearTimeout(timer);
      req.off("data", onData); req.off("end", onEnd); req.off("error", onError); req.off("aborted", onAborted);
    };
    const finish = (error?: Error, body?: unknown) => { cleanup(); error ? reject(error) : resolve(body); };
    const onData = (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > BODY_LIMIT) { finish(new HttpError(413, "Request body exceeds 1 MiB")); return; }
      chunks.push(chunk);
    };
    const onEnd = () => {
      try { finish(undefined, JSON.parse(Buffer.concat(chunks).toString("utf8"))); }
      catch { finish(new HttpError(400, "Invalid JSON body")); }
    };
    const onError = () => finish(new HttpError(400, "Request body could not be read"));
    const onAborted = () => finish(new HttpError(400, "Request body was interrupted"));
    req.on("data", onData); req.once("end", onEnd); req.once("error", onError); req.once("aborted", onAborted);
  });
}

export async function startHttpServer(options: {
  createServer: () => Server;
  env?: NodeJS.ProcessEnv;
  log?: Logger;
  // Explicit override for ephemeral-port tests; production environment ports
  // remain fixed and validated.
  listenPort?: number;
}) {
  const config = readHttpConfig(options.env);
  const port = options.listenPort ?? config.port;
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("listenPort must be between 0 and 65535");
  const log = options.log ?? (() => {});
  const active = new Set<ServerResponse>();
  const sessions = new Set<{ mcp: Server; transport: StreamableHTTPServerTransport }>();
  let closing = false;

  const httpServer = createHttpServer(async (req, res) => {
    let session: { mcp: Server; transport: StreamableHTTPServerTransport } | undefined;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const dispose = async () => {
      clearTimeout(deadline);
      active.delete(res);
      if (session) {
        const current = session;
        session = undefined;
        sessions.delete(current);
        await Promise.allSettled([current.transport.close(), current.mcp.close()]);
      }
    };
    res.once("close", () => { void dispose(); });
    try {
      let host: URL;
      try { host = authority(req.headers.host ?? ""); }
      catch { throw new HttpError(403, "Host is not allowed"); }
      if (!config.allowedHosts.some(allowed => allowed.hostname === host.hostname && (allowed.port === undefined || allowed.port === (host.port || "80")))) {
        throw new HttpError(403, "Host is not allowed");
      }
      const origin = req.headers.origin;
      if (origin !== undefined && !config.allowedOrigins.includes(origin)) throw new HttpError(403, "Origin is not allowed");
      if (origin) {
        res.setHeader("Access-Control-Allow-Origin", origin);
        res.setHeader("Access-Control-Expose-Headers", "WWW-Authenticate, Retry-After, MCP-Protocol-Version");
        res.setHeader("Vary", "Origin");
      }
      if (closing) throw new HttpError(503, "Server is shutting down");
      if (req.method === "GET" && req.url === "/healthz") { json(res, 200, { status: "ok" }); return; }
      if (req.url !== "/mcp") throw new HttpError(404, "Not found");
      if (req.method === "OPTIONS") {
        if (!origin || req.headers["access-control-request-method"] !== "POST") throw new HttpError(403, "Only allowed-origin POST preflights are supported");
        const requested = String(req.headers["access-control-request-headers"] ?? "").split(",").map(header => header.trim().toLowerCase()).filter(Boolean);
        if (requested.some(header => !CORS_HEADERS.includes(header))) throw new HttpError(403, "Requested header is not allowed");
        res.writeHead(204, {
          "Access-Control-Allow-Methods": "POST",
          "Access-Control-Allow-Headers": CORS_HEADERS.join(", "),
          "Access-Control-Max-Age": "600",
          Vary: "Origin, Access-Control-Request-Headers",
        });
        res.end();
        return;
      }
      if (!bearerMatches(req.headers.authorization, config.token)) {
        json(res, 401, { error: "Unauthorized" }, { "WWW-Authenticate": 'Bearer realm="airbnb-mcp"', Connection: "close" });
        return;
      }
      if (req.method !== "POST") {
        json(res, 405, { error: "Stateless MCP accepts POST requests" }, { Allow: "POST" });
        return;
      }
      if (!/^application\/json(?:\s*;|$)/i.test(req.headers["content-type"] ?? "")) throw new HttpError(415, "Content-Type must be application/json");
      if (active.size >= MAX_ACTIVE_REQUESTS) {
        json(res, 503, { error: "Too many active requests" }, { "Retry-After": "1", Connection: "close" });
        return;
      }
      active.add(res);
      deadline = setTimeout(() => {
        if (!res.headersSent) json(res, 504, { error: "MCP request timed out" }, { Connection: "close" });
        else res.destroy();
        void dispose();
      }, REQUEST_TIMEOUT_MS);
      const body = await readBody(req);
      if (res.destroyed || res.writableEnded) return;
      session = {
        mcp: options.createServer(),
        transport: new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true }),
      };
      sessions.add(session);
      await session.mcp.connect(session.transport);
      await session.transport.handleRequest(req, res, body);
    } catch (error) {
      if (error instanceof HttpError) json(res, error.status, { error: error.message }, { Connection: "close" });
      else {
        // Request headers, bodies and exception text can contain credentials.
        log("error", "HTTP MCP request failed");
        if (!res.headersSent) json(res, 500, { error: "Internal server error" }, { Connection: "close" });
        else res.destroy();
      }
    }
  });
  httpServer.headersTimeout = BODY_TIMEOUT_MS;
  httpServer.requestTimeout = BODY_TIMEOUT_MS;
  httpServer.keepAliveTimeout = 5000;
  httpServer.maxHeadersCount = 50;
  await new Promise<void>((resolve, reject) => {
    const failed = (error: Error) => { httpServer.off("listening", ready); reject(error); };
    const ready = () => { httpServer.off("error", failed); resolve(); };
    httpServer.once("error", failed);
    httpServer.once("listening", ready);
    httpServer.listen(port, config.host);
  });
  httpServer.on("error", () => log("error", "HTTP MCP listener failed"));
  const address = httpServer.address();
  const actualPort = typeof address === "object" && address !== null ? address.port : port;
  log("info", "Airbnb MCP HTTP server listening", { host: config.host, port: actualPort, authRequired: true });

  let closePromise: Promise<void> | undefined;
  function close(): Promise<void> {
    if (closePromise) return closePromise;
    closing = true;
    closePromise = new Promise<void>(resolve => {
      const timer = setTimeout(() => {
        for (const res of active) res.destroy();
        httpServer.closeAllConnections();
      }, 2000);
      httpServer.close(() => { clearTimeout(timer); resolve(); });
      httpServer.closeIdleConnections();
    }).then(async () => {
      await Promise.allSettled([...sessions].flatMap(({ mcp, transport }) => [mcp.close(), transport.close()]));
    });
    return closePromise;
  }
  return { server: httpServer, host: config.host, port: actualPort, close };
}
