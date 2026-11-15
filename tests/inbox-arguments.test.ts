import { describe, expect, test } from "bun:test";
import { decodeInboxArguments } from "../src/inbox-arguments.js";
import { BatchInbox } from "../src/inbox.js";
import { newConversationId, newMessageId, type AgentMessage } from "../src/protocol.js";

function fixture() {
  return new BatchInbox({ isPending: () => false, enqueueWake: async () => {}, cancelWake: () => {} });
}

function finalMessage(text: string): AgentMessage {
  return {
    version: 2, projectId: "project-11111111111111111111111111111111",
    messageId: newMessageId(), conversationId: newConversationId(),
    from: "omp-0000000000000001", to: "omp-0000000000000002",
    inReplyTo: newMessageId(), kind: "reply", text, turn: 1, maxTurns: 8, finished: true,
  };
}

function read(inbox: BatchInbox, raw: unknown) {
  const args = decodeInboxArguments(raw);
  if (args.action !== "read") throw new Error("Expected read");
  return inbox.read(args.batchId, args.offset);
}

function complete(inbox: BatchInbox, raw: unknown) {
  const args = decodeInboxArguments(raw);
  if (args.action !== "complete") throw new Error("Expected complete");
  return inbox.complete(args.batchId);
}

describe("required nullable inbox wire arguments", () => {
  // Removing the explicit decoder must fail: required nulls survive host validation.
  test("null alone becomes canonical omission without mutating the wire payload", () => {
    const raw = Object.freeze({ action: "read", batchId: null, offset: null });
    const args = decodeInboxArguments(raw);
    expect(args).toEqual({ action: "read" });
    expect(Object.hasOwn(args, "batchId")).toBe(false);
    expect(Object.hasOwn(args, "offset")).toBe(false);
    expect(raw).toEqual({ action: "read", batchId: null, offset: null });
    expect(decodeInboxArguments({ action: "read", batchId: " exact ID ", offset: 0 }))
      .toEqual({ action: "read", batchId: " exact ID ", offset: 0 });
    expect(decodeInboxArguments({ action: "complete", batchId: "exact ID", offset: null }))
      .toEqual({ action: "complete", batchId: "exact ID" });
  });

  test.each([
    null, [], {}, { action: "read" }, { action: "read", batchId: null },
    { action: "read", offset: null }, { action: "read", batchId: undefined, offset: null },
    { action: "read", batchId: null, offset: undefined },
    { action: "read", batchId: "", offset: null },
    { action: "read", batchId: 1, offset: null },
    { action: "read", batchId: null, offset: 0 },
    { action: "read", batchId: "batch", offset: -1 },
    { action: "read", batchId: "batch", offset: 0.5 },
    { action: "read", batchId: "batch", offset: Number.MAX_SAFE_INTEGER + 1 },
    { action: "read", batchId: "batch", offset: NaN },
    { action: "read", batchId: "batch", offset: Infinity },
    { action: "read", batchId: "batch", offset: "0" },
    { action: "complete", batchId: null, offset: null },
    { action: "complete", batchId: "", offset: null },
    { action: "complete", batchId: "batch", offset: 0 },
    { action: "unknown", batchId: null, offset: null },
  ].map(raw => ({ raw })))("rejects malformed or action-inapplicable wire input %#", ({ raw }) => {
    expect(() => decodeInboxArguments(raw)).toThrow();
  });

  test("nullable initial read and exact empty completion reach the real inbox", () => {
    const inbox = fixture();
    const page = read(inbox, { action: "read", batchId: null, offset: null });
    expect(page.total).toBe(0);
    expect(page.entries).toEqual([]);
    expect(page.nextOffset).toBeNull();
    const result = complete(inbox, { action: "complete", batchId: page.batchId, offset: null });
    expect(result).toMatchObject({ batchId: page.batchId, consumed: 0, remaining: 0 });
    expect(inbox.status().activeBatch).toBeNull();
  });

  test("exact paging preserves original envelopes and defers later arrivals", () => {
    const inbox = fixture();
    const messages = Array.from({ length: 33 }, (_, i) => finalMessage(`Original result ${i}`));
    for (const message of messages) inbox.receive(message, false);
    const first = read(inbox, { action: "read", batchId: null, offset: null });
    expect(first.total).toBe(33);
    expect(first.entries.map(entry => entry.message)).toEqual(messages.slice(0, 32));
    expect(first.nextOffset).toBe(32);
    expect(() => complete(inbox, { action: "complete", batchId: first.batchId, offset: null })).toThrow();
    const later = finalMessage("Later result");
    inbox.receive(later, false);
    const last = read(inbox, { action: "read", batchId: first.batchId, offset: first.nextOffset });
    expect(last.entries.map(entry => entry.message)).toEqual(messages.slice(32));
    expect(last.nextOffset).toBeNull();
    expect(complete(inbox, { action: "complete", batchId: first.batchId, offset: null }))
      .toMatchObject({ batchId: first.batchId, consumed: 33, remaining: 1 });
    expect(read(inbox, { action: "read", batchId: null, offset: null }).entries.map(entry => entry.message))
      .toEqual([later]);
  });

  test("unknown IDs and complete offset zero cannot select or consume the active batch", () => {
    const inbox = fixture();
    const message = finalMessage("Retained result");
    inbox.receive(message, false);
    const page = read(inbox, { action: "read", batchId: null, offset: null });
    const unknown = "inbox-batch-not-the-returned-ID";
    expect(decodeInboxArguments({ action: "read", batchId: unknown, offset: 0 }))
      .toEqual({ action: "read", batchId: unknown, offset: 0 });
    expect(() => read(inbox, { action: "read", batchId: unknown, offset: 0 })).toThrow();
    expect(() => complete(inbox, { action: "complete", batchId: unknown, offset: null })).toThrow();
    expect(() => complete(inbox, { action: "complete", batchId: page.batchId, offset: 0 })).toThrow();
    expect(inbox.status().activeBatch?.batchId).toBe(page.batchId);
    expect(inbox.status().unread).toBe(1);
    expect(complete(inbox, { action: "complete", batchId: page.batchId, offset: null }))
      .toMatchObject({ consumed: 1, remaining: 0 });
  });
});
