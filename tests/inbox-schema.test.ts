import { expect, test } from "bun:test";
import { normalizeTools } from "@oh-my-pi/pi-agent-core";
import { validateAgentToolArguments } from "@oh-my-pi/pi-agent-core/tool-arguments";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { InbandTool } from "@oh-my-pi/pi-ai/dialect/types";
import { renderToolInventory } from "@oh-my-pi/pi-ai/dialect/inventory";
import { convertTools, streamOpenAIResponses } from "@oh-my-pi/pi-ai/providers/openai-responses";
import { streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import { toolWireSchema, validateJsonSchemaValue } from "@oh-my-pi/pi-ai/utils/schema";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { RegisteredToolAdapter, ExtensionToolWrapper } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/wrapper";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { decodeInboxArguments } from "../src/inbox-arguments.js";
import sessionBus from "../src/index.js";

const spec = {
  id: "gpt-5", name: "Offline inbox contract", provider: "openai", baseUrl: "https://api.openai.com/v1",
  reasoning: true, input: ["text"] as ("text" | "image")[],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 4096,
};
const responsesModel = buildModel({ ...spec, api: "openai-responses" });
const completionsModel = buildModel({ ...spec, api: "openai-completions" });

async function inboxTool() {
  // Real ConcreteExtensionAPI and its legacy TypeBox facade, not a registerTool mock.
  const extension = await loadExtensionFromFactory(sessionBus, process.cwd(), new EventBus(), new ExtensionRuntime(), "src/index.ts");
  const registered = extension.tools.get("session_inbox");
  if (!registered) throw new Error("Inbox tool was not registered");
  // No lifecycle is started. Description guidance is the only runner operation used.
  const runner = { getNativeDelegationGuidance: () => undefined } as unknown as ExtensionRunner;
  return new ExtensionToolWrapper(new RegisteredToolAdapter(registered, runner), runner);
}

function assertWire(schema: unknown, injectIntent: boolean) {
  const json = structuredClone(schema) as Record<string, unknown>;
  expect((json.required as string[]).slice().sort()).toEqual(injectIntent ? ["action", "batchId", "i", "offset"] : ["action", "batchId", "offset"]);
  expect(json.additionalProperties).toBe(false);
  const intent = injectIntent ? { i: "Reading the inbox" } : {};
  for (const args of [
    { action: "read", batchId: null, offset: null },
    { action: "read", batchId: "exact-batch-ID", offset: 0 },
    { action: "read", batchId: "exact-batch-ID", offset: 32 },
    { action: "complete", batchId: "exact-batch-ID", offset: null },
  ]) expect(validateJsonSchemaValue(json, { ...args, ...intent }).success).toBe(true);
  for (const args of [
    { action: "read" }, { action: "read", batchId: null },
    { action: "read", batchId: 1, offset: null },
    { action: "read", batchId: "exact-batch-ID", offset: "invalid" },
    { action: "unknown", batchId: null, offset: null },
  ]) expect(validateJsonSchemaValue(json, { ...args, ...intent }).success).toBe(false);
}

async function capture(api: "openai-responses" | "openai-completions", tools: InbandTool[]) {
  let payload: unknown;
  let networkAttempts = 0;
  const stop = new Error("OFFLINE_INBOX_PAYLOAD_CAPTURED");
  const options = {
    apiKey: "offline-placeholder-not-a-credential", maxHttpAttempts: 1,
    fetch: Object.assign(async () => { networkAttempts++; throw new Error("OFFLINE_NETWORK_FORBIDDEN"); }, { preconnect: () => {} }) as typeof fetch,
    onPayload: async (value: unknown) => { payload = structuredClone(value); throw stop; },
  };
  const context = { messages: [{ role: "user" as const, content: "Offline inbox schema capture", timestamp: 0 }], tools };
  const stream = api === "openai-responses"
    ? streamOpenAIResponses(responsesModel, context, options)
    : streamOpenAICompletions(completionsModel, context, options);
  for await (const _event of stream) { /* Drain the actual provider's capture-stop event. */ }
  expect(networkAttempts).toBe(0);
  expect(payload).toBeDefined();
  return payload as { tools: Array<{ type: string; name?: string; parameters?: unknown; function?: { name: string; parameters: unknown } }> };
}

// Optional promotion or nullability loss must fail at real registration, both
// final request builders, and the native namespace declaration consumer boundary.
// This cannot identify an inaccessible external embedding producer or prove loading.
test("required nullable inbox contract survives real host wrappers and both OpenAI final payloads", async () => {
  const wrapped = await inboxTool();
  const original = JSON.stringify(toolWireSchema(wrapped));
  assertWire(toolWireSchema(wrapped), false);
  for (const injectIntent of [false, true]) {
    for (const pruneDescriptions of [false, true]) {
      // A host roundtrip may lose opt-out metadata or force strict mode. The
      // required-nullable shape must not depend on false surviving that boundary.
      for (const strict of [undefined, false, true]) {
        const projected = { ...wrapped, strict, execute: wrapped.execute.bind(wrapped) };
        const normalized = normalizeTools([projected], { injectIntent, pruneDescriptions }) ?? [];
        expect(normalized).toHaveLength(1);
        assertWire(toolWireSchema(normalized[0]!), injectIntent);
        const inventory = renderToolInventory(normalized);
        expect(inventory).toMatch(/type session_inbox =/);
        expect(inventory).toMatch(/\bbatchId: (?:string \| null|null \| string),/);
        expect(inventory).toMatch(/\boffset: (?:number \| null|null \| number),/);
        expect(inventory).not.toMatch(/\b(?:batchId|offset)\?:/);
        for (const strictMode of [false, true]) {
          const emitted = convertTools(normalized, strictMode, responsesModel);
          expect(emitted).toHaveLength(1);
          const tool = emitted[0];
          if (tool?.type !== "function") throw new Error("Inbox must remain a function tool");
          assertWire(tool.parameters, injectIntent);
        }
        for (const api of ["openai-responses", "openai-completions"] as const) {
          const payload = await capture(api, normalized);
          const tool = payload.tools.find(item => (item.function?.name ?? item.name) === "session_inbox");
          expect(tool).toBeDefined();
          assertWire(tool?.function?.parameters ?? tool?.parameters, injectIntent);
        }
      }
    }
  }
  expect(JSON.stringify(toolWireSchema(wrapped))).toBe(original);
}, 30000);

test("real host validation retains required nulls for the shared bus decoder", async () => {
  const tool = await inboxTool();
  const validate = (arguments_: Record<string, unknown>) => validateAgentToolArguments(tool, {
    type: "toolCall", id: "inbox-contract", name: "session_inbox", arguments: arguments_,
  }, "payload");
  const begin = validate({ action: "read", batchId: null, offset: null });
  expect(begin).toEqual({ action: "read", batchId: null, offset: null });
  expect(decodeInboxArguments(begin)).toEqual({ action: "read" });
  const page = validate({ action: "read", batchId: "exact-unknown-ID", offset: 0 });
  expect(decodeInboxArguments(page)).toEqual({ action: "read", batchId: "exact-unknown-ID", offset: 0 });
  const complete = validate({ action: "complete", batchId: "exact-ID", offset: null });
  expect(decodeInboxArguments(complete)).toEqual({ action: "complete", batchId: "exact-ID" });
  expect(() => validate({ action: "read" })).toThrow();
  expect(() => validate({ action: "read", batchId: "", offset: null })).toThrow();
  // Offset zero passes representation validation but must fail the action guard.
  expect(() => decodeInboxArguments(validate({ action: "complete", batchId: "exact-ID", offset: 0 }))).toThrow();
  expect(() => decodeInboxArguments(validate({ action: "complete", batchId: null, offset: null }))).toThrow();
});
