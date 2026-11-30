import { createServer, IncomingMessage, Server, ServerResponse } from "node:http";
import type { Pool } from "pg";
import { PayloadConflictError, RequestValidationError, validateIncrementPayload, validateRequestId } from "./common/request.js";
import type { ExperimentalDesign } from "./experiments/design.js";
import { createDesignAHandler } from "./experiments/design-a.js";
import { runDesignB } from "./experiments/design-b.js";
import { runDesignC } from "./experiments/design-c.js";

const MAX_BODY_BYTES = 8 * 1024;

class HttpError extends Error {
  constructor(readonly statusCode: number, readonly code: string, message: string) {
    super(message);
  }
}

async function readJsonBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buffer.length;
    if (bytes > MAX_BODY_BYTES) throw new HttpError(413, "BODY_TOO_LARGE", "Request body is too large.");
    chunks.push(buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch {
    throw new HttpError(400, "INVALID_JSON", "Request body must contain valid JSON.");
  }
}

function respond(response: ServerResponse, statusCode: number, body: unknown): void {
  response.writeHead(statusCode, { "content-type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
}

function errorResponse(error: unknown): { statusCode: number; body: { error: { code: string; message: string } } } {
  if (error instanceof HttpError) {
    return { statusCode: error.statusCode, body: { error: { code: error.code, message: error.message } } };
  }
  if (error instanceof RequestValidationError) {
    return { statusCode: 400, body: { error: { code: "INVALID_REQUEST", message: error.message } } };
  }
  if (error instanceof PayloadConflictError) {
    return { statusCode: 409, body: { error: { code: "IDEMPOTENCY_KEY_REUSED", message: error.message } } };
  }
  const databaseError = error as { statusCode?: unknown; code?: unknown; message?: unknown };
  if (databaseError.statusCode === 404 && databaseError.code === "COUNTER_NOT_FOUND") {
    return { statusCode: 404, body: { error: { code: "COUNTER_NOT_FOUND", message: "Counter does not exist." } } };
  }
  console.error("Request failed:", error instanceof Error ? error.message : "unknown error");
  return { statusCode: 500, body: { error: { code: "INTERNAL_ERROR", message: "The request could not be completed." } } };
}

type IncrementHandler = (requestId: string, payload: ReturnType<typeof validateIncrementPayload>) => Promise<unknown>;

async function route(request: IncomingMessage, response: ServerResponse, increment: IncrementHandler): Promise<void> {
  if (request.method === "GET" && request.url === "/health") {
    respond(response, 200, { status: "ok" });
    return;
  }
  if (request.method !== "POST" || request.url !== "/increment") {
    respond(response, 404, { error: { code: "NOT_FOUND", message: "Route not found." } });
    return;
  }

  const requestId = validateRequestId(request.headers["idempotency-key"]);
  const payload = validateIncrementPayload(await readJsonBody(request));
  const result = await increment(requestId, payload);
  respond(response, 200, result);
}

export function createHttpServer(pool: Pool, design: ExperimentalDesign = "B"): Server {
  const increment: IncrementHandler = design === "A"
    ? createDesignAHandler(pool)
    : design === "B"
      ? (requestId, payload) => runDesignB(pool, requestId, payload)
      : (requestId, payload) => runDesignC(pool, requestId, payload);
  return createServer((request, response) => {
    void route(request, response, increment).catch((error: unknown) => {
      const mapped = errorResponse(error);
      respond(response, mapped.statusCode, mapped.body);
    });
  });
}
