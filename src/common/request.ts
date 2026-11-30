import { createHash } from "node:crypto";

export const MAX_REQUEST_ID_LENGTH = 128;

export interface IncrementPayload {
  counterId: number;
  amount: number;
}

export interface IncrementResult extends IncrementPayload {
  requestId: string;
  value: string;
}

export class RequestValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RequestValidationError";
  }
}

export class PayloadConflictError extends Error {
  constructor() {
    super("This request ID was already used with a different payload.");
    this.name = "PayloadConflictError";
  }
}

export function validateRequestId(value: string | string[] | undefined): string {
  if (typeof value !== "string") {
    throw new RequestValidationError("Idempotency-Key header is required and must be a single value.");
  }
  if (value.trim().length === 0) {
    throw new RequestValidationError("Idempotency-Key must not be empty.");
  }
  if (value.length > MAX_REQUEST_ID_LENGTH) {
    throw new RequestValidationError(`Idempotency-Key must be at most ${MAX_REQUEST_ID_LENGTH} characters.`);
  }
  return value;
}

export function validateIncrementPayload(input: unknown): IncrementPayload {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    throw new RequestValidationError("Request body must be a JSON object.");
  }

  const value = input as Record<string, unknown>;
  const keys = Object.keys(value).sort();
  if (keys.length !== 2 || keys[0] !== "amount" || keys[1] !== "counterId") {
    throw new RequestValidationError("Request body must contain only counterId and amount.");
  }
  if (!Number.isSafeInteger(value.counterId) || (value.counterId as number) <= 0) {
    throw new RequestValidationError("counterId must be a positive safe integer.");
  }
  if (!Number.isSafeInteger(value.amount) || (value.amount as number) <= 0) {
    throw new RequestValidationError("amount must be a positive safe integer.");
  }

  return { counterId: value.counterId as number, amount: value.amount as number };
}

export function canonicalPayload(payload: IncrementPayload): string {
  return JSON.stringify([payload.counterId, payload.amount]);
}

export function hashPayload(payload: IncrementPayload): string {
  return createHash("sha256").update(canonicalPayload(payload), "utf8").digest("hex");
}

export function assertPayloadMatches(storedHash: string, incomingHash: string): void {
  if (storedHash !== incomingHash) {
    throw new PayloadConflictError();
  }
}
