import type { TypeBuilder } from "@oh-my-pi/omptype/typebox";

export type InboxArguments =
  | { action: "read"; batchId?: string; offset?: number }
  | { action: "complete"; batchId: string };

/** The public wire contract: all keys required, absence represented only by null. */
export function createInboxParameters(Type: TypeBuilder) {
  return Type.Object({
    action: Type.Union([Type.Literal("read"), Type.Literal("complete")]),
    batchId: Type.Union([Type.String({ minLength: 1 }), Type.Null()], {
      description: "null for initial/current read; otherwise the exact returned batchId. Required for complete and paging; never use a blank or guessed ID.",
    }),
    offset: Type.Union([Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }), Type.Null()], {
      description: "null for initial/current read and complete; otherwise the exact nextOffset from the preceding page with its batchId. Zero is a real offset, not omission.",
    }),
  }, { additionalProperties: false });
}

/** Decode required nullable wire values before the canonical inbox state guards. */
export function decodeInboxArguments(raw: unknown): InboxArguments {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Inbox arguments must be an object with action, batchId and offset");
  }
  const params = raw as Record<string, unknown>;
  if (!Object.hasOwn(params, "action") || !Object.hasOwn(params, "batchId") || !Object.hasOwn(params, "offset")) {
    throw new Error("Inbox action, batchId and offset are required; use null for an absent ID or offset");
  }
  const { action, batchId, offset } = params;
  if (action !== "read" && action !== "complete") throw new Error("Inbox action must be read or complete");
  if (batchId !== null && (typeof batchId !== "string" || batchId.length === 0)) {
    throw new Error("Inbox batchId must be null or an exact nonempty ID");
  }
  if (offset !== null && (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0)) {
    throw new Error("Inbox offset must be null or a nonnegative safe integer");
  }
  if (action === "complete") {
    if (batchId === null || offset !== null) throw new Error("Complete requires an exact batchId and offset:null");
    return { action, batchId: batchId as string };
  }
  if (batchId === null) {
    if (offset !== null) throw new Error("Read without a batchId requires offset:null");
    return { action };
  }
  return offset === null
    ? { action, batchId: batchId as string }
    : { action, batchId: batchId as string, offset: offset as number };
}
