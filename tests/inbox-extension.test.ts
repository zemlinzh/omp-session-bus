import { expect, test } from "bun:test";
import * as typebox from "@oh-my-pi/omptype/typebox";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sessionBus from "../src/index";
import { LocalPeer } from "../src/transport";
import { ConversationBook } from "../src/conversations";
import type { InboxPage, InboxStatus } from "../src/inbox";
import type { AgentMessage, MessageDisposition, PeerInfo } from "../src/protocol";
import type { QueuedPromptHost } from "../src/queued-prompts";

type Tool = { name:string; execute: (id: string, params: unknown, signal: undefined, update: undefined, ctx: ExtensionContext) => Promise<{ details: unknown; content: Array<{type:string; text?:string}> }> };
type Handler = (event: unknown, ctx: ExtensionContext) => unknown;
type Listed = { pending:AgentMessage[]; inbox:InboxStatus };

// Only the extension host facade is supplied here. Native IPC, ConversationBook,
// BatchInbox and actual agent-core queue objects are the real implementations.
test("real IPC finals and requests use one inbox wake and exact model-tool correlation", async () => {
  const directory = await mkdtemp(join(tmpdir(), "bus-batch-extension-"));
  const oldDir = process.env.OMP_SESSION_BUS_DIR;
  const oldRoot = process.env.OMP_SESSION_BUS_PROJECT_ROOT;
  process.env.OMP_SESSION_BUS_DIR = join(directory, "ipc");
  delete process.env.OMP_SESSION_BUS_PROJECT_ROOT;
  const handlers = new Map<string, Handler>();
  const tools = new Map<string, Tool>();
  const persisted: Array<{type:string; data:unknown}> = [];
  const directMessages: unknown[] = [];
  class Owner {
    isStreaming = true;
    sessionManager = { getSessionId: () => "batch-extension-session" };
    agent = new Agent();
    async promptCustomMessage(payload: Parameters<QueuedPromptHost["promptCustomMessage"]>[0], options: Parameters<QueuedPromptHost["promptCustomMessage"]>[1]) {
      await Promise.resolve(); // The real host normalizes asynchronously.
      expect(options?.queueOnly).toBe(true);
      const message = {...payload, role:"custom" as const, timestamp:Date.now()};
      this.agent.followUp(message);
      options?.onPromptQueued?.([message]);
      return true;
    }
  }
  const owner = new Owner();
  // Minimal in-process host facade; native peer and queue implementations remain real.
  const ctx = { cwd:directory, agent:{id:"main",kind:"main"}, sessionManager:owner.sessionManager, hasUI:false,
    isIdle:()=>!owner.isStreaming, ui:{notify:()=>{},setStatus:()=>{}},setTimeout:()=>{} } as unknown as ExtensionContext;
  const api = {
    typebox,
    pi:{AgentSession:Owner,AgentRegistry:{global:()=>({get:()=>({session:owner})})}},
    registerTool:(tool:Tool)=>tools.set(tool.name,tool),registerCommand:()=>{},
    on:(name:string,handler:Handler)=>handlers.set(name,handler),
    appendEntry:(type:string,data:unknown)=>persisted.push({type,data}),
    sendMessage:(...args:unknown[])=>directMessages.push(args),logger:{error:()=>{}},
  } as unknown as ExtensionAPI;
  let remote:LocalPeer|undefined;
  try {
    sessionBus(api);
    await handlers.get("session_start")!({},ctx);
    const invoke = async (name:string,params:unknown={}) => (await tools.get(name)!.execute("test",params,undefined,undefined,ctx)).details;
    const self=(await invoke("session_identity") as {self:PeerInfo}).self;
    let remoteBook:ConversationBook;
    const received:AgentMessage[]=[];
    remote=await LocalPeer.start({rootDir:process.env.OMP_SESSION_BUS_DIR,metadata:{cwd:directory,sessionId:"other",projectId:self.projectId,projectName:self.projectName},getState:()=>"idle",onMessage:message=>{const outcome=remoteBook.receive(message);received.push(message);return outcome==="duplicate"?"duplicate":"accepted";}});
    remoteBook=new ConversationBook(remote.agentId,self.projectId);
    const sentFinals:AgentMessage[]=[];
    for(let index=0;index<20;index++) {
      await invoke("session_send",{to:remote.agentId,text:`Independent request ${index}`,maxTurns:2});
      const request=received.at(-1)!;
      const final=remoteBook.reply(request.messageId,`Exact final ${index}`,true);
      sentFinals.push(final);
      await remote.send(final);
    }
    const request=remoteBook.start(self.agentId,"One actual reply-required item");
    await remote.send(request);
    expect(owner.agent.getFollowUpMode()).toBe("one-at-a-time");
    expect(owner.agent.peekFollowUpQueue()).toHaveLength(1);
    expect(directMessages).toEqual([]); // No terminal per-message triggerTurn path.
    const state=await invoke("session_list") as Listed;
    expect(state.pending.map(m=>m.messageId)).toEqual([request.messageId]);
    expect(state.inbox.unread).toBe(21);
    const page=await invoke("session_inbox",{action:"read",batchId:null,offset:null}) as InboxPage;
    expect(page.total).toBe(21);
    expect(page.nextOffset).toBeNull();
    expect(page.entries.map(entry=>entry.message)).toEqual([...sentFinals,request]);
    expect(page.entries.map(entry=>entry.sequence)).toEqual(Array.from({length:21},(_,i)=>i+1));
    expect(owner.agent.peekFollowUpQueue()).toEqual([]);
    await expect(invoke("session_inbox",{action:"complete",batchId:page.batchId,offset:null})).rejects.toThrow();
    await invoke("session_reply",{replyTo:request.messageId,text:"Exact single reply"});
    expect(received.at(-1)?.inReplyTo).toBe(request.messageId);
    expect((await invoke("session_inbox",{action:"read",batchId:page.batchId,offset:null}) as InboxPage).entries.at(-1)?.requiresReply).toBe(false);
    await invoke("session_inbox",{action:"complete",batchId:page.batchId,offset:null});
    expect((await invoke("session_list") as Listed).inbox.unread).toBe(0);
    expect(owner.agent.peekFollowUpQueue()).toEqual([]);
    expect(persisted.filter(entry=>entry.type==="session-bus-final-delivery")).toHaveLength(20);
    // Exercise the actual registered serializer, not only details or core pages.
    const large: AgentMessage[] = [];
    for (let index=0; index<8; index++) {
      await invoke("session_send",{to:remote.agentId,text:`Large original ${index}`,maxTurns:2});
      const final=remoteBook.reply(received.at(-1)!.messageId,"x".repeat(130_000),true);
      large.push(final);await remote.send(final);
    }
    let raw=await tools.get("session_inbox")!.execute("size",{action:"read",batchId:null,offset:null},undefined,undefined,ctx);
    const actual: AgentMessage[]=[];
    while (true) {
      const result=raw.details as InboxPage;
      expect(raw.content[0].text).toBe(JSON.stringify(result));
      expect(Buffer.byteLength(raw.content[0].text!,"utf8")).toBeLessThanOrEqual(1024*1024);
      actual.push(...result.entries.map(entry=>entry.message));
      if(result.nextOffset===null){await invoke("session_inbox",{action:"complete",batchId:result.batchId,offset:null});break;}
      raw=await tools.get("session_inbox")!.execute("size",{action:"read",batchId:result.batchId,offset:result.nextOffset},undefined,undefined,ctx);
    }
    expect(actual).toEqual(large);
  } finally {
    await remote?.close();
    await handlers.get("session_shutdown")?.({},ctx);
    if(oldDir===undefined)delete process.env.OMP_SESSION_BUS_DIR;else process.env.OMP_SESSION_BUS_DIR=oldDir;
    if(oldRoot===undefined)delete process.env.OMP_SESSION_BUS_PROJECT_ROOT;else process.env.OMP_SESSION_BUS_PROJECT_ROOT=oldRoot;
    await rm(directory,{recursive:true,force:true});
  }
});

async function transitionFixture() {
  const directory = await mkdtemp(join(tmpdir(), "bus-transition-extension-"));
  const oldDir = process.env.OMP_SESSION_BUS_DIR;
  const oldRoot = process.env.OMP_SESSION_BUS_PROJECT_ROOT;
  process.env.OMP_SESSION_BUS_DIR = join(directory, "ipc");
  delete process.env.OMP_SESSION_BUS_PROJECT_ROOT;
  const handlers = new Map<string, Handler>();
  const tools = new Map<string, Tool>();
  const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> }>();
  const entries: Array<{ type: string; data: unknown }> = [];
  const statuses: string[] = [];
  const diagnostics: unknown[] = [];
  let sessionId = "transition-original";
  class Owner {
    isStreaming = true;
    sessionManager = { getSessionId: () => sessionId };
    agent = new Agent();
    async promptCustomMessage(payload: Parameters<QueuedPromptHost["promptCustomMessage"]>[0], options: Parameters<QueuedPromptHost["promptCustomMessage"]>[1]) {
      await Promise.resolve();
      const queued = { ...payload, role: "custom" as const, timestamp: 0 };
      this.agent.followUp(queued);
      options?.onPromptQueued?.([queued]);
      return true;
    }
  }
  const owner = new Owner();
  const ctx = { cwd: directory, agent: { id: "main", kind: "main" }, sessionManager: owner.sessionManager, hasUI: true, isIdle: () => false,
    ui: { notify: (...args: unknown[]) => diagnostics.push(args), setStatus: (_key: string, value: string) => statuses.push(value) }, setTimeout: () => {} } as unknown as ExtensionContext;
  const api = { typebox, pi: { AgentSession: Owner, AgentRegistry: { global: () => ({ get: () => ({ session: owner }) }) } },
    registerTool: (tool: Tool) => tools.set(tool.name, tool), registerCommand: (name: string, command: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) => commands.set(name, command),
    on: (name: string, handler: Handler) => handlers.set(name, handler), appendEntry: (type: string, data: unknown) => entries.push({ type, data: structuredClone(data) }),
    logger: { error: (...args: unknown[]) => diagnostics.push(args), info: (...args: unknown[]) => diagnostics.push(args) } } as unknown as ExtensionAPI;
  let remote: LocalPeer | undefined;
  const gates = new Map<string, PromiseWithResolvers<void>>();
  const observed = Promise.withResolvers<AgentMessage>();
  try {
    sessionBus(api);
    await handlers.get("session_start")!({}, ctx);
    const invoke = async (name: string, params: unknown = {}) => (await tools.get(name)!.execute("test", params, undefined, undefined, ctx)).details;
    const self = (await invoke("session_identity") as { self: PeerInfo }).self;
    let remoteBook: ConversationBook;
    const received: AgentMessage[] = [];
    remote = await LocalPeer.start({ rootDir: process.env.OMP_SESSION_BUS_DIR, metadata: { cwd: directory, sessionId: "remote", projectId: self.projectId, projectName: self.projectName }, getState: () => "idle", onMessage: async message => {
      const result = remoteBook.receive(message);
      received.push({ ...message });
      if (message.text === "hold ACK") { observed.resolve(message); await gates.get("hold")!.promise; }
      return (result === "duplicate" ? "duplicate" : "accepted") as MessageDisposition;
    } });
    remoteBook = new ConversationBook(remote.agentId, self.projectId);
    gates.set("hold", Promise.withResolvers<void>());
    return { invoke, remote, remoteBook, self, received, observed, entries, statuses, diagnostics, owner,
      command: (name: string, args: string) => commands.get(name)!.handler(args, ctx),
      rpc: (text: string) => handlers.get("input")!({ text, source: "rpc" }, ctx),
      release: () => gates.get("hold")!.resolve(),
      switch: async () => { sessionId = "transition-new"; await handlers.get("session_switch")!({}, ctx); },
      close: async () => { gates.get("hold")!.resolve(); await remote?.close(); await handlers.get("session_shutdown")?.({}, ctx);
        if (oldDir === undefined) delete process.env.OMP_SESSION_BUS_DIR; else process.env.OMP_SESSION_BUS_DIR = oldDir;
        if (oldRoot === undefined) delete process.env.OMP_SESSION_BUS_PROJECT_ROOT; else process.env.OMP_SESSION_BUS_PROJECT_ROOT = oldRoot;
        await rm(directory, { recursive: true, force: true }); },
    };
  } catch (error) {
    gates.get("hold")?.resolve(); await remote?.close(); await handlers.get("session_shutdown")?.({}, ctx);
    if (oldDir === undefined) delete process.env.OMP_SESSION_BUS_DIR; else process.env.OMP_SESSION_BUS_DIR = oldDir;
    if (oldRoot === undefined) delete process.env.OMP_SESSION_BUS_PROJECT_ROOT; else process.env.OMP_SESSION_BUS_PROJECT_ROOT = oldRoot;
    await rm(directory, { recursive: true, force: true }); throw error;
  }
}

test("real index old native ACK timeout preserves the newer reply right and exact attempt", async () => {
  const f = await transitionFixture();
  try {
    const sending = f.invoke("session_send", { to: f.remote.agentId, text: "hold ACK" }).catch(error => error);
    const request = await f.observed.promise;
    const newer = f.remoteBook.reply(request.messageId, "Substantive clarification", false);
    await f.remote.send(newer);
    const page = await f.invoke("session_inbox", { action: "read", batchId: null, offset: null }) as InboxPage;
    const newerFooter = f.statuses.at(-1);
    const error = await sending;
    f.release();
    expect(error).toBeInstanceOf(Error);
    expect((error as Error & { details: unknown }).details).toMatchObject({ status: "unknown", outgoing: request, attempt: 1 });
    expect(f.statuses.at(-1)).toBe(newerFooter);
    const listed = await f.invoke("session_list") as Listed & { deliveries: Array<{ message: AgentMessage; status: string; replyObserved: boolean }> };
    expect(listed.pending).toEqual([newer]);
    expect(listed.deliveries[0]).toMatchObject({ message: request, status: "reply-observed", replyObserved: true });
    expect((await f.invoke("session_inbox", { action: "read", batchId: page.batchId, offset: null }) as InboxPage).entries[0].requiresReply).toBe(true);
    await f.invoke("session_reply", { replyTo: newer.messageId, text: "One final answer" });
    expect(f.received.at(-1)?.finished).toBe(true);
    const completion = await f.invoke("session_inbox", { action: "complete", batchId: page.batchId, offset: null });
    expect(await f.invoke("session_inbox", { action: "complete", batchId: page.batchId, offset: null })).toEqual({ ...(completion as object), replayed: true });
  } finally { await f.close(); }
}, 20_000);

test("retired mailbox ACK never becomes current session receipt or footer state", async () => {
  const f = await transitionFixture();
  try {
    const oldIdentity = await f.invoke("session_identity") as { mailboxEpoch: string };
    const sending = f.invoke("session_send", { to: f.remote.agentId, text: "hold ACK" });
    const original = await f.observed.promise;
    await f.switch();
    const next = await f.invoke("session_identity") as { mailboxEpoch: string };
    expect(next.mailboxEpoch).not.toBe(oldIdentity.mailboxEpoch);
    const entryCount = f.entries.length;
    const statusCount = f.statuses.length;
    f.release(); await sending;
    expect(f.entries.slice(entryCount).some(entry => entry.type === "session-bus-receipt")).toBe(false);
    expect(f.statuses.slice(statusCount).some(status => status?.includes(`ack ${original.messageId.slice(4, 12)}`))).toBe(false);
    expect((await f.invoke("session_list") as Listed).pending).toEqual([]);
    expect(JSON.stringify(f.diagnostics)).toContain(oldIdentity.mailboxEpoch);
  } finally { await f.close(); }
}, 20_000);

test("model command and RPC replies default final with explicit discussion and rejected obsolete flags", async () => {
  const f = await transitionFixture();
  try {
    for (const channel of ["command", "rpc", "model"] as const) {
      const request = f.remoteBook.start(f.self.agentId, `Task through ${channel}`);
      await f.remote.send(request);
      if (channel === "command") await f.command("session-reply", `${request.messageId} One final`);
      else if (channel === "rpc") await f.rpc(`/session-reply ${request.messageId} One final`);
      else await f.invoke("session_reply", { replyTo: request.messageId, text: "One final" });
      expect(f.received.at(-1)?.inReplyTo).toBe(request.messageId);
      expect(f.received.at(-1)?.finished).toBe(true);
    }
    const request = f.remoteBook.start(f.self.agentId, "Substantive discussion");
    await f.remote.send(request);
    const before = f.received.length;
    for (const flag of ["--done", "--unknown", "--continue --unknown"]) await expect(f.command("session-reply", `${request.messageId} ${flag} body`)).rejects.toThrow(/flag/);
    await expect(f.command("session-send", `${f.remote.agentId} --unknown body`)).rejects.toThrow(/flag/);
    expect(f.received).toHaveLength(before);
    await f.command("session-reply", `${request.messageId} --continue Clarification question`);
    const discussion = f.received.at(-1)!;
    expect(discussion.finished).toBe(false);
    await expect(f.invoke("session_reply", { replyTo: request.messageId, text: "Cannot reuse old request" })).rejects.toThrow(/pending/);
    const followup = f.remoteBook.reply(discussion.messageId, "Answer clarification", false);
    await f.remote.send(followup);
    await f.rpc(`/session-reply ${followup.messageId} Completed final`);
    expect(f.received.at(-1)?.finished).toBe(true);
  } finally { await f.close(); }
}, 20_000);

test("index encoded-frame preflight returns exact not-sent identity without consuming reply right", async () => {
  const f = await transitionFixture();
  try {
    const request = f.remoteBook.start(f.self.agentId, "Preserve pending intent on local frame refusal");
    await f.remote.send(request);
    const identity = await f.invoke("session_identity") as { mailboxEpoch: string };
    const before = f.received.length;
    const error = await f.invoke("session_reply", { replyTo: request.messageId, text: "\u0000".repeat(128 * 1024) }).catch(error => error);
    expect(error).toBeInstanceOf(Error);
    const details = (error as Error & { details: { outgoing: AgentMessage } }).details;
    expect(details).toMatchObject({ mailboxEpoch: identity.mailboxEpoch, status: "not-sent", attempt: 1, outgoing: { inReplyTo: request.messageId, conversationId: request.conversationId, turn: 1, finished: true } });
    expect(details.outgoing.text).toBe("\u0000".repeat(128 * 1024));
    expect((await f.invoke("session_list") as Listed).pending).toEqual([request]);
    expect(f.received).toHaveLength(before);
    await f.invoke("session_reply", { replyTo: request.messageId, text: "One valid final" });
    expect(f.received.at(-1)?.finished).toBe(true);
  } finally { await f.close(); }
}, 20_000);

test("old native timeout cannot replace cancellation footer or reopen work", async () => {
  const f = await transitionFixture();
  try {
    const sending = f.invoke("session_send", { to: f.remote.agentId, text: "hold ACK" }).catch(error => error);
    const request = await f.observed.promise;
    await f.invoke("session_stop", { conversationId: request.conversationId });
    const cancelledFooter = f.statuses.at(-1);
    const error = await sending;
    f.release();
    expect(error).toBeInstanceOf(Error);
    expect(f.statuses.at(-1)).toBe(cancelledFooter);
    expect((await f.invoke("session_list") as Listed).pending).toEqual([]);
    await expect(f.invoke("session_reply", { replyTo: request.messageId, text: "No revival" })).rejects.toThrow();
  } finally { await f.close(); }
}, 20_000);
