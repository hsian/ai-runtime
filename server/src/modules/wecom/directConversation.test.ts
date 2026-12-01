import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { EventType, type EventMessage, type TemplateCard, type WSClient } from "@wecom/aibot-node-sdk";
import type { MessageFrame } from "./client.js";

const directory = mkdtempSync(join(tmpdir(), "wecom-direct-"));
process.env.DATABASE_PATH = join(directory, "test.sqlite");
process.env.GIT_ACCESS_TOKEN = "test-only";
process.env.OPERATION_LOG_ENABLED = "false";
Object.assign(process.env, { TAPD_CLIENT_ID: "test", TAPD_CLIENT_SECRET: "test", TAPD_WORKSPACE_ID: "123",
  TAPD_WORKSPACES: "123:村财项目,456:产权项目", TAPD_API_BASE: "https://tapd.invalid", WECOM_FORMA_ORIGIN: "http://forma.invalid:6060" });
const store = await import("./sessionStore.js");
const { getRecentStory, rememberStory } = await import("./tapdStore.js");
const { closeDatabase } = await import("../../services/database.js");
const { createUser } = await import("../../services/auth.js");
const { createJob, getJob, updateJob } = await import("../../services/jobStore.js");
const { appendJobEvent } = await import("../../services/jobEvents.js");
const { getProject } = await import("../../services/projectRegistry.js");
const { parseConversationAnswer, ProjectReadPreparationError, runDirectConversation } = await import("./directConversation.js");
const { createDirectMessageHandler } = await import("./directMessageHandler.js");
const { createConversationActions } = await import("./conversationActions.js");
const { ResponseCoordinator } = await import("./responseCoordinator.js");
const options = { botId: "direct-test", secret: "test", projectId: "b2b-composite", codeAllowedUserIds: ["alice"] };
const prepareFixtureRepository = async (id: string) => {
  assert.equal(id, options.projectId);
  return getProject(id).workspaceDir;
};
store.initWecomStore();
after(() => { closeDatabase(); rmSync(directory, { recursive: true, force: true }); });

function callback(taskId: string, sender = "alice", target = "alice", key = "confirm"): EventMessage {
  return { aibotid: options.botId, msgid: "click", create_time: 0, chattype: target === sender ? "single" : "group",
    chatid: target, from: { userid: sender }, msgtype: "event",
    event: { eventtype: EventType.TemplateCardEvent, task_id: taskId, event_key: `${key}_${taskId}` } };
}

test("a natural-language request can be clarified and creates exactly one TAPD story after its requester confirms", { timeout: 7000 }, async (t) => {
  createUser({ username: "story-author", displayName: "测试作者", tapdOwnerName: "TAPD作者", password: "test-only", role: "member" });
  const settings = { ...options, workbenchRecipients: { "story-author": "alice" }, codeAllowedUserIds: [] };
  const posts: Record<string, string>[] = [];
  t.mock.method(globalThis, "fetch", async (input: URL, init: RequestInit) => {
    assert.equal(input.hostname, "tapd.invalid");
    assert.equal(init.method, "POST");
    if (input.pathname === "/tokens/request_token") {
      return Response.json({ status: 1, data: { access_token: "test", expires_in: 3600 } });
    }
    assert.equal(input.pathname, "/stories");
    posts.push(Object.fromEntries(new URLSearchParams(String(init.body))));
    return Response.json({ status: 1, data: { Story: { id: "1012345678901234567" } } });
  });

  let finishClarification!: (text: string) => void;
  const clarification = new Promise<string>(resolve => { finishClarification = resolve; });
  let finishCard!: (card: TemplateCard) => void;
  const cardSent = new Promise<TemplateCard>(resolve => { finishCard = resolve; });
  let finishNotice!: (text: string) => void;
  const notice = new Promise<string>(resolve => { finishNotice = resolve; });
  const fake = {
    async replyStream(frame: MessageFrame, _stream: string, text: string, finish: boolean) {
      if (frame.headers.req_id === "story-request" && finish) finishClarification(text);
    },
    async replyTemplateCard(frame: MessageFrame, card: TemplateCard) {
      assert.equal(frame.headers.req_id, "story-project");
      finishCard(card);
    },
    async updateTemplateCard(_frame: unknown, card: TemplateCard) {
      assert.match(card.sub_title_text!, /已确认创建/);
    },
    async sendMessage(target: string, payload: { markdown: { content: string } }) {
      assert.equal(target, "alice");
      finishNotice(payload.markdown.content);
    },
  } as unknown as WSClient;
  const handler = createDirectMessageHandler(fake, settings, undefined, (session, project, text, attachments) =>
    runDirectConversation(session, project, text, attachments, async (_cwd, input, _context, _event, request) => {
      assert.match(request!.systemPrompt!, /帮我在村财项目提个需求/);
      const payload = JSON.parse(input);
      assert.ok(payload.tapdWorkspaces.some((workspace: { id: string }) => workspace.id === "123"));
      const firstMessage = text === "帮我提个需求，导出时按日期筛选";
      if (!firstMessage) assert.match(JSON.stringify(payload.history), /导出时按日期筛选.*请补充TAPD 项目/);
      const proposal = { action: "create_story", title: "导出增加日期筛选",
        description: "支持金额 < 100\n并按日期筛选", ...(firstMessage ? {} : { workspaceId: "123" }) };
      return { summary: `XIAODI_PROPOSAL ${JSON.stringify(proposal)}` };
    }, prepareFixtureRepository));
  const send = (msgid: string, content: string) => handler.handle({ headers: { req_id: msgid }, body: {
    aibotid: options.botId, msgid, chattype: "single", from: { userid: "alice" }, msgtype: "text", text: { content },
  } } as MessageFrame);
  const click = (cardId: string, sender = "alice") => handler.handleConfirmation({
    headers: { req_id: "story-confirm" }, body: callback(cardId, sender),
  });
  try {
    send("story-request", "帮我提个需求，导出时按日期筛选");
    assert.match(await clarification, /请补充TAPD 项目.*\n可选项目：.*村财项目/);
    send("story-project", "村财项目");
    const card = await cardSent;
    assert.equal(card.main_title?.title, "确认创建 TAPD 需求");
    assert.deepEqual(posts, []);
    await click(card.task_id!, "bob");
    assert.deepEqual(posts, []);
    await Promise.all([click(card.task_id!), click(card.task_id!)]);
    assert.match(await notice, /TAPD 需求已创建。\n\[打开需求\]\(https:\/\/www\.tapd\.cn\/tapd_fe\/123\/story\/detail\/1012345678901234567\)/);
    assert.deepEqual(posts, [{ workspace_id: "123", name: "导出增加日期筛选", creator: "TAPD作者",
      description: "支持金额 &lt; 100<br>并按日期筛选" }]);
    const session = store.getSession(options.botId, "alice", "alice", options.projectId);
    assert.equal(getRecentStory(session)?.storyId, "1012345678901234567");
  } finally { handler.stop(); }
});

test("editing a story previews only the changes, retains rich text, and refuses to overwrite a newer version",
  { timeout: 17_000 }, async t => {
    createUser({ username: "story-editor", displayName: "测试编辑", tapdOwnerName: "TAPD编辑", password: "test-only", role: "member" });
    const settings = { ...options, workbenchRecipients: { "story-editor": "alice" } };
    const session = store.getSession(options.botId, "edit-group", "alice", options.projectId);
    const storyId = "1012345678901234567";
    let current = { id: storyId, name: "客户端环境", description: '<p>旧内容 &amp; 说明</p><img src="https://www.tapd.cn/example.png">',
      modified: "2026-12-01 09:00:00" };
    rememberStory(session, { workspaceId: "123", storyId, title: current.name });
    const writes: Record<string, string>[] = [];
    t.mock.method(globalThis, "fetch", async (input: URL, init: RequestInit) => {
      assert.equal(input.hostname, "tapd.invalid");
      if (input.pathname === "/tokens/request_token") {
        return Response.json({ status: 1, data: { access_token: "test", expires_in: 3600 } });
      }
      assert.equal(input.pathname, "/stories");
      if ((init.method ?? "GET") === "GET") {
        assert.equal(input.searchParams.get("id"), storyId);
        return Response.json({ status: 1, data: [{ Story: current }] });
      }
      const patch = Object.fromEntries(new URLSearchParams(String(init.body)));
      writes.push(patch);
      current = { ...current, name: patch.name ?? current.name, description: patch.description ?? current.description };
      return Response.json({ status: 1, data: { Story: current } });
    });
    const actions = createConversationActions(settings);
    const propose = async (description: object, title?: string) => {
      const reply = await runDirectConversation(session, options.projectId, "先加吧", [], async (_cwd, input) => {
        assert.deepEqual(JSON.parse(input).editableStories.map((story: { storyId: string }) => story.storyId), [storyId]);
        return { summary: `XIAODI_PROPOSAL ${JSON.stringify({ action: "edit_story", workspaceId: "123", storyId, description, title })}` };
      }, prepareFixtureRepository);
      assert.equal(reply.proposal?.action, "edit_story", reply.text);
      assert.ok(reply.storyEdit);
      return { ...actions.offer(session, options.projectId, reply.proposal, "先加吧", reply.storyEdit), edit: reply.storyEdit };
    };
    const submit = (id: string) => {
      let outcome: Promise<string> | undefined;
      const event = callback(id, "alice", "edit-group");
      assert.match(actions.confirm(event, undefined, undefined, (_target, result) => { outcome = result; }) as string, /已确认编辑/);
      assert.equal(actions.confirm(event), undefined);
      return outcome!;
    };
    const oldHtml = current.description;
    const offer = await propose({ mode: "append", text: "补充要求 < 100" }, "客户端环境监控");
    assert.match(offer.text, /追加到正文末尾/);
    assert.match(offer.text, /客户端环境监控/);
    assert.deepEqual(writes, []);
    assert.match(await submit(offer.card!.task_id!), /需求已更新/);
    assert.deepEqual(writes, [{ workspace_id: "123", id: storyId, name: "客户端环境监控", current_user: "TAPD编辑",
      description: `${oldHtml}<p>补充要求 &lt; 100</p>` }]);
    const second = await propose({ mode: "replace_text", before: "旧内容 & 说明", text: "修改说明" });
    assert.match(second.text, /修改说明/);
    assert.equal(second.edit.changes.descriptionHtml, current.description.replace("旧内容 &amp; 说明", "修改说明"));
    current = { ...current, description: current.description + "<p>别人刚加的内容</p>" };
    assert.match(await submit(second.card!.task_id!), /确认前已被更新/);
    assert.equal(writes.length, 1);
  });

test("the conversation calls one read-only agent with concise, owned task facts", async () => {
  const session = store.getSession(options.botId, "direct-group", "alice", options.projectId);
  const own = createJob({ prompt: "合同变更", ownerId: session.owner_id, projectId: options.projectId, taskMode: "code" });
  const foreign = createJob({ prompt: "不能泄露的任务", ownerId: "someone-else", projectId: options.projectId, taskMode: "code" });
  store.bindJob(session, own.jobId);
  store.bindJob(session, foreign.jobId, false);
  updateJob(own.jobId, { status: "awaiting_confirm", planSummary: "不要复述这份长方案" });
  store.recordChatExchange(session, "前一句", "上轮回复");
  let calls = 0;
  const result = await runDirectConversation(session, options.projectId, "改好没？", [],
    async (cwd, input, _context, _event, request) => {
      calls++;
      assert.equal(cwd, getProject(options.projectId).workspaceDir);
      assert.equal(request?.mode, "conversation");
      assert.equal(request?.conversationRepoTools, true);
      assert.equal(request?.jsonSchema, undefined);
      assert.match(input, /方案待确认，还未开始修改/);
      assert.match(input, /前一句/);
      assert.doesNotMatch(input, /不能泄露的任务|不要复述这份长方案/);
      return { summary: "还没改，方案在等确认。" };
    }, prepareFixtureRepository);
  assert.equal(calls, 1);
  assert.deepEqual(result, { text: "还没改，方案在等确认。" });
});

test("Forma preview reads the fixed page and preserves its source while clarifying a TAPD draft", async t => {
  const session = store.getSession(options.botId, "forma-group", "alice", options.projectId);
  const url = "http://forma.invalid:6060/preview?projectId=project-1&versionId=version-1&pageId=page-1";
  const versionPath = "/api/mcp/projects/project-1/versions/version-1";
  const paths: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: string, options: RequestInit) => {
    const request = new URL(input);
    assert.equal(request.origin, "http://forma.invalid:6060");
    assert.equal(options.redirect, "error");
    paths.push(request.pathname);
    if (request.pathname === versionPath) return Response.json({
      project: { id: "project-1", name: "Forma 村财原型" }, version: { id: "version-1", name: "1.0" },
      pages: [{ id: "page-1", name: "客户端环境" }, { id: "page-2", name: "另一页面" }],
    });
    assert.equal(request.pathname, `${versionPath}/pages/page-1`);
    return Response.json({ document: {
      elements: [
        { id: "open", name: "新增按钮", kind: "button", action: "modal", modalId: "edit" },
        { id: "name", name: "环境名称", kind: "input", parentId: "edit", required: true },
        { id: "list", name: "环境列表", kind: "table", table: {
          columns: [{ key: "name", title: "环境名称" }], rows: [{ name: "模拟记录不进入提示" }],
        }, component: { src: "data:image/png;base64,不读取原型图片" } },
      ],
      dialogs: [{ id: "edit", title: "新增环境" }],
      annotations: [{ id: "note", title: "校验", content: "环境名称不能为空", dialogId: "edit" }],
    } });
  });
  const message = `按这个原型创建 TAPD 需求 [${url}](${url.replace(/&/g, "\\&")})`;
  const run = (text: string, current: boolean) => runDirectConversation(session, options.projectId, text, [],
    async (_cwd, input) => {
      const data = JSON.parse(input).formaPrototype;
      assert.equal(data.current, current);
      assert.equal(data.data.page.name, "客户端环境");
      assert.equal(data.data.version.id, "version-1");
      assert.equal(data.data.elements.items[0].modalId, "edit");
      assert.equal(data.data.annotations.items[0].content, "环境名称不能为空");
      assert.doesNotMatch(input, /模拟记录不进入提示|不读取原型图片|另一页面/);
      return { summary: `XIAODI_PROPOSAL ${JSON.stringify({
        action: "create_story", title: "客户端环境管理", usePrototype: true,
        description: "新增环境时校验环境名称", ...(!current ? { workspaceId: "123" } : {}),
      })}` };
    }, prepareFixtureRepository);
  const original = await run(message, true);
  assert.equal(original.proposal?.action, "create_story");
  store.recordChatExchange(session, message, "请补充 TAPD 项目。");
  const followUp = await run("村财项目", false);
  assert.deepEqual(followUp.proposal, { action: "create_story", title: "客户端环境管理", workspaceId: "123",
    usePrototype: true, description: `新增环境时校验环境名称\n\n原型来源：${url}` });
  assert.deepEqual(paths, [versionPath, `${versionPath}/pages/page-1`, versionPath, `${versionPath}/pages/page-1`]);
});

test("untrusted and draft Forma links are rejected before any fetch or proposal", async t => {
  const session = store.getSession(options.botId, "forma-invalid", "alice", options.projectId);
  const fetcher = t.mock.method(globalThis, "fetch", async () => assert.fail("must not fetch"));
  const run = (text: string) => runDirectConversation(session, options.projectId, text, [],
    async () => assert.fail("must not invoke the agent"), prepareFixtureRepository);
  for (const [url, reason] of [
    ["http://other.invalid:6060/preview?projectId=p&versionId=v&pageId=a", /不属于/],
    ["http://forma.invalid:6060/preview?projectId=p&versionId=v&pageId=%2e%2e", /固定版本/],
  ] as const) {
    const answer = await run(`按这个原型创建需求 ${url}`);
    assert.match(answer.text, reason);
    assert.equal(answer.proposal, undefined);
  }
  const draft = "按这个原型创建需求 http://forma.invalid:6060/preview?projectId=p&pageId=a";
  const answer = await run(draft);
  assert.match(answer.text, /Forma 链接打开的是工作草稿.*版本管理.*查看版本/);
  assert.equal(answer.proposal, undefined);
  store.recordChatExchange(session, draft, answer.text);
  assert.deepEqual(await run("这个就是啊"), answer);
  assert.deepEqual(await run("再试试"), answer);
  assert.equal(fetcher.mock.callCount(), 0);
});

test("the same work-only policy sees the latest message and context in one agent call", async () => {
  const session = store.getSession(options.botId, "scope-group", "alice", options.projectId);
  store.recordChatExchange(session, "合同变更执行失败了。", "这个任务上次没执行完。");
  for (const message of ["你好，帮我看看合同变更", "再试下", "讲个笑话"]) {
    let calls = 0;
    await runDirectConversation(session, options.projectId, message, [], async (_cwd, input, _context, _event, request) => {
      calls++;
      assert.equal(JSON.parse(input).message, message);
      assert.match(input, /合同变更执行失败/);
      assert.match(request!.systemPrompt!, /只处理工作相关请求.*不按关键词拦截/);
      assert.match(request!.systemPrompt!, /招呼里带着工作请求就直接处理/);
      assert.match(request!.systemPrompt!, /简短追问先联系工作上文/);
      assert.match(request!.systemPrompt!, /明确无关.*不用工具查找.*不附加操作提议/);
      return { summary: "测试回复" };
    }, prepareFixtureRepository);
    assert.equal(calls, 1);
  }
});

test("repository preparation failures do not query an empty directory or invoke the agent", async () => {
  const session = store.getSession(options.botId, "no-checkout", "alice", options.projectId);
  await assert.rejects(runDirectConversation(session, options.projectId, "列表字是什么颜色？", [],
    async () => assert.fail("must not invoke the agent"),
    async () => { throw new Error("checkout failed"); }), ProjectReadPreparationError);
});

test("ordinary messages are forwarded verbatim once, including former command strings", { timeout: 3000 }, async () => {
  const replied: string[] = [];
  const inputs: string[] = [];
  let resolveReplies!: () => void;
  const completed = new Promise<void>(resolve => { resolveReplies = resolve; });
  const fake = { async replyStream(_frame: unknown, _stream: string, text: string, finish: boolean) {
    if (finish) replied.push(text);
    if (replied.length === 2) resolveReplies();
  } } as unknown as WSClient;
  const handler = createDirectMessageHandler(fake, options, undefined, async (_session, _project, input) => {
    inputs.push(input);
    return { text: "Codex 原文" };
  });
  try {
    for (const [msgid, content] of [["hello", "你好"], ["former", "/help"]]) {
      const frame = { headers: { req_id: msgid }, body: { aibotid: options.botId, msgid, chattype: "single",
        from: { userid: "alice" }, msgtype: "text", text: { content } } } as MessageFrame;
      handler.handle(frame);
      handler.handle(frame);
    }
    await completed;
    assert.deepEqual(inputs, ["你好", "/help"]);
    assert.deepEqual(replied, ["Codex 原文", "Codex 原文"]);
  } finally { handler.stop(); }
});

test("a slow reply sends one progress message and replaces it in the same stream", { timeout: 5000 }, async () => {
  const replies: { id: string; text: string; finish: boolean }[] = [];
  let finishConversation!: () => void;
  const waiting = new Promise<void>(resolve => { finishConversation = resolve; });
  let finishReply!: () => void;
  const completed = new Promise<void>(resolve => { finishReply = resolve; });
  const fake = { async replyStream(_frame: unknown, id: string, text: string, finish: boolean) {
    replies.push({ id, text, finish });
    if (finish) finishReply();
    else finishConversation();
  } } as unknown as WSClient;
  const handler = createDirectMessageHandler(fake, options, undefined, async () => {
    await waiting;
    return { text: "最终回复" };
  });
  try {
    handler.handle({ headers: { req_id: "slow-progress" }, body: { aibotid: options.botId, msgid: "slow-progress",
      chattype: "single", from: { userid: "alice" }, msgtype: "text", text: { content: "查一下合同变更" } } } as MessageFrame);
    await completed;
    assert.equal(replies.length, 2);
    assert.equal(replies[0].finish, false);
    assert.ok(replies[0].text.trim());
    assert.notEqual(replies[0].text, "最终回复");
    assert.deepEqual(replies[1], { id: replies[0].id, text: "最终回复", finish: true });
  } finally {
    handler.stop();
    finishConversation();
  }
});

test("execution keeps the proposal above the card and uses a separate progress stream", { timeout: 3000 }, async () => {
  let cardSent!: (card: TemplateCard) => void;
  const sent = new Promise<TemplateCard>(resolve => { cardSent = resolve; });
  let finishProposal!: () => void;
  const proposalFinished = new Promise<void>(resolve => { finishProposal = resolve; });
  const executed: string[] = [];
  const sentParts: string[] = [];
  const streamIds: string[] = [];
  const fake = {
    async replyStream(frame: MessageFrame, stream: string, text: string, finish: boolean) {
      assert.equal(frame.headers.req_id, "card-reply");
      streamIds.push(stream);
      if (text.includes("待确认的修改范围")) {
        sentParts.push(finish ? "scope-final" : "scope");
        if (finish) finishProposal();
      } else if (finish) {
        assert.match(text, /改好了/);
        sentParts.push("final");
      } else {
        assert.equal(text, "已确认执行。");
        sentParts.push("execution");
      }
    },
    async replyTemplateCard(frame: MessageFrame, card: TemplateCard) {
      assert.equal(frame.headers.req_id, "card-reply");
      assert.deepEqual(sentParts, ["scope"]);
      sentParts.push("card");
      cardSent(card);
    },
    async sendMessage() { assert.fail("must not send an unsolicited card"); },
    async updateTemplateCard() { assert.fail("execution must not reply using the click callback"); },
  } as unknown as WSClient;
  const responses = new ResponseCoordinator(fake);
  const actions = createConversationActions(options, {
    executePlannedJob(jobId) { executed.push(jobId); },
    requestTaskMerge() { assert.fail("must not merge"); },
  });
  const handler = createDirectMessageHandler(fake, options, responses,
    async () => ({ text: "可以改。", proposal: { action: "change", plan: "只改账套列表文字颜色" } }), actions);
  try {
    handler.handle({ headers: { req_id: "card-reply" }, body: { aibotid: options.botId, msgid: "card-reply",
      chattype: "single", from: { userid: "alice" }, msgtype: "text", text: { content: "改一下账套标题颜色" } } } as MessageFrame);
    const card = await sent;
    await proposalFinished;
    assert.deepEqual(sentParts, ["scope", "card", "scope-final"]);
    assert.deepEqual(executed, []);
    assert.deepEqual(card.button_list?.map(button => button.text), ["确认执行", "取消"]);
    const body = {
      ...callback(card.task_id!),
      event: {
        eventtype: EventType.TemplateCardEvent as const,
        template_card_event: {
          card_type: "button_interaction",
          event_key: card.button_list![0].key,
          task_id: card.task_id,
        },
      },
    };
    const frame = { headers: { req_id: "card-click" }, body };
    handler.handleConfirmation(frame);
    handler.handleConfirmation(frame);
    assert.equal(executed.length, 1);
    assert.equal(await responses.finish(executed[0], "改好了"), true);
    assert.deepEqual(sentParts, ["scope", "card", "scope-final", "execution", "final"]);
    assert.equal(streamIds[0], streamIds[1]);
    assert.equal(streamIds[2], streamIds[3]);
    assert.notEqual(streamIds[0], streamIds[2]);
  } finally { handler.stop(); responses.stop(); }
});

test("only the requester can cancel a confirmation and neither button can be used again", () => {
  const session = store.getSession(options.botId, "cancel-card-group", "alice", options.projectId);
  const actions = createConversationActions(options, {
    executePlannedJob() { assert.fail("cancel must not execute"); },
    requestTaskMerge() { assert.fail("cancel must not merge"); },
  });
  const count = store.listBindings().length;
  const execution = actions.offer(session, options.projectId, { action: "change", plan: "改字色" });
  const executionCardId = execution.card!.task_id!;
  const reasons: string[] = [];
  const ignored = (reason: string) => { reasons.push(reason); };
  assert.equal(actions.confirm(callback(executionCardId, "bob", "cancel-card-group", "cancel"), ignored), undefined);
  assert.equal(actions.confirm(callback(executionCardId, "alice", "other-group", "cancel"), ignored), undefined);
  assert.deepEqual(reasons, ["sender_mismatch", "chat_mismatch"]);
  const nestedCancelEvent = {
    ...callback(executionCardId, "alice", "cancel-card-group"),
    event: {
      eventtype: EventType.TemplateCardEvent as const,
      template_card_event: { event_key: execution.card!.button_list![1].key, task_id: executionCardId },
    },
  };
  const conflictingEvent = { ...nestedCancelEvent, event: { ...nestedCancelEvent.event, event_key: execution.card!.button_list![0].key } };
  assert.equal(actions.confirm(conflictingEvent, ignored), undefined);
  assert.equal(reasons.at(-1), "conflicting_card_payload");
  assert.equal(actions.confirm(nestedCancelEvent), "已取消本次确认，没有开始执行。");
  assert.equal(actions.confirm(callback(executionCardId, "alice", "cancel-card-group")), undefined);
  assert.equal(store.listBindings().length, count);

  const job = createJob({ prompt: "合同变更", ownerId: session.owner_id, projectId: options.projectId, taskMode: "code" });
  store.bindJob(session, job.jobId);
  updateJob(job.jobId, { status: "awaiting_merge", branch: "feature", sourceCommitSha: "a".repeat(40) });
  const merge = actions.offer(session, options.projectId, { action: "merge", jobId: job.jobId });
  assert.deepEqual(merge.card!.button_list?.map(button => button.text), ["确认合并", "取消"]);
  const mergeCardId = merge.card!.task_id!;
  assert.equal(actions.confirm(callback(mergeCardId, "alice", "cancel-card-group", "cancel")), "已取消本次确认，没有开始合并。");
  assert.equal(actions.confirm(callback(mergeCardId, "alice", "cancel-card-group")), undefined);
  assert.equal(getJob(job.jobId)?.status, "awaiting_merge");
});

test("the card cancels only its own running execution and cannot execute it twice", async () => {
  const session = store.getSession(options.botId, "running-card-group", "alice", options.projectId);
  const executed: string[] = [];
  const unrelated = createJob({ prompt: "另一项任务", projectId: options.projectId, ownerId: session.owner_id, taskMode: "code" });
  store.bindJob(session, unrelated.jobId);
  updateJob(unrelated.jobId, { status: "running" });
  const actions = createConversationActions(options, {
    executePlannedJob(jobId) {
      executed.push(jobId);
      updateJob(jobId, { status: "running" });
    },
    requestTaskMerge() { assert.fail("must not merge"); },
  });
  const card = actions.offer(session, options.projectId, { action: "change", plan: "只改账套标题" }).card!;
  const cardId = card.task_id!;
  const click = (key: string, sender = "alice") => callback(cardId, sender, "running-card-group", key);
  assert.equal(actions.confirm(click("confirm")), "已确认执行。");
  assert.equal(actions.confirm(click("confirm")), undefined);
  assert.equal(actions.confirm(click("cancel", "bob")), undefined);
  assert.equal(executed.length, 1);
  assert.equal(getJob(executed[0])?.status, "running");
  const cancellation = actions.confirm(click("cancel"));
  assert.ok(cancellation instanceof Promise);
  await cancellation;
  assert.equal(getJob(executed[0])?.status, "cancelled");
  assert.equal(getJob(unrelated.jobId)?.status, "running");
  assert.equal(actions.confirm(click("cancel")), undefined);
});

test("a running card cannot cancel once commit or merge has started", () => {
  const session = store.getSession(options.botId, "committing-card-group", "alice", options.projectId);
  for (const phase of ["commit", "merge"]) {
    let runningJobId: string | undefined;
    const actions = createConversationActions(options, {
      executePlannedJob(jobId) {
        runningJobId = jobId;
        updateJob(jobId, { status: "running" });
        appendJobEvent(jobId, { type: "stage", phase });
      },
      requestTaskMerge() { assert.fail("must not merge"); },
      async cancelOwnedJob() { assert.fail("must not cancel after commit or merge begins"); },
    });
    const card = actions.offer(session, options.projectId, { action: "change", plan: "改账套标题颜色" }).card!;
    assert.equal(actions.confirm(callback(card.task_id!, "alice", "committing-card-group")), "已确认执行。");
    assert.equal(actions.confirm(callback(card.task_id!, "alice", "committing-card-group", "cancel")), "已进入提交或合并阶段，不能再取消。");
    assert.equal(getJob(runningJobId!)?.status, "running");
  }
});

test("a proposal starts only after a scoped, single-use click and follows project auto-merge settings", () => {
  const session = store.getSession(options.botId, "alice", "alice", options.projectId);
  const executed: string[] = [];
  const actions = createConversationActions(options, {
    executePlannedJob(jobId, ownerId) {
      const job = getJob(jobId)!;
      assert.equal(job.ownerId, ownerId);
      assert.equal(job.requireMergeConfirmation, false);
      assert.equal(job.conversationHistory, undefined);
      executed.push(jobId);
    },
    requestTaskMerge() { assert.fail("the execution worker handles automatic merging after modification"); },
  });
  const parsed = parseConversationAnswer('我准备改这里。\nXIAODI_PROPOSAL {"action":"change","plan":"只改合同变更页并验证两种合同类型"}');
  assert.equal(parsed.text, "我准备改这里。");
  const offer = actions.offer(session, options.projectId, parsed.proposal!);
  assert.match(offer.text, /只改合同变更页/);
  assert.match(offer.text, /自动合并到 `test`/);
  assert.equal(executed.length, 0);
  const cardId = offer.card!.task_id!;
  const rewritten = callback(cardId);
  if (rewritten.event.eventtype === EventType.TemplateCardEvent) rewritten.event.task_id = "platform-card-id";
  assert.equal(actions.confirm(callback(cardId, "bob", "alice")), undefined);
  assert.equal(actions.confirm(callback(cardId, "alice", "other-group")), undefined);
  assert.equal(actions.confirm(rewritten), "已确认执行。");
  assert.equal(actions.confirm(callback(cardId)), undefined);
  assert.equal(executed.length, 1);
});

test("merge approval expires, is bound to the exact version, and requires an allowlisted owner", () => {
  const session = store.getSession(options.botId, "alice", "alice", options.projectId);
  const job = createJob({ prompt: "合同变更", ownerId: session.owner_id, projectId: options.projectId, taskMode: "code" });
  const firstCommit = "a".repeat(40);
  const secondCommit = "b".repeat(40);
  store.bindJob(session, job.jobId);
  updateJob(job.jobId, { status: "awaiting_merge", branch: "feature", sourceCommitSha: firstCommit });
  let now = 0;
  const merges: unknown[] = [];
  const actions = createConversationActions(options, {
    executePlannedJob() { assert.fail("must not execute on merge approval"); },
    requestTaskMerge(id, input) { merges.push({ id, ...input }); return 0; },
  }, () => now);
  const proposal = { action: "merge", jobId: job.jobId } as const;
  const foreign = store.getSession(options.botId, "bob", "bob", options.projectId);
  assert.equal(actions.offer(foreign, options.projectId, proposal).card, undefined);
  const expired = actions.offer(session, options.projectId, proposal).card!.task_id!;
  now += 10 * 60_000;
  assert.equal(actions.confirm(callback(expired)), "这张确认卡已过期，请重新说明要处理的事项。");
  const stale = actions.offer(session, options.projectId, proposal).card!.task_id!;
  updateJob(job.jobId, { sourceCommitSha: secondCommit });
  assert.equal(actions.confirm(callback(stale)), "任务状态、提交或目标分支已变化，请重新确认。");
  assert.deepEqual(merges, []);
  const current = actions.offer(session, options.projectId, proposal).card!.task_id!;
  assert.equal(actions.confirm(callback(current)), `已确认合并到 ${getProject(options.projectId).defaultBranch}，结果稍后通知你。`);
  assert.deepEqual(merges, [{ id: job.jobId,
    confirmedVersion: { commit: secondCommit, targetBranch: getProject(options.projectId).defaultBranch } }]);
});

test("release proposal requires the exact branch and merges the confirmed source only once", { timeout: 3000 }, async () => {
  const session = store.getSession(options.botId, "alice", "alice", options.projectId);
  const job = createJob({ prompt: "修复收支类型禁用规则", ownerId: session.owner_id, projectId: options.projectId,
    conversationId: session.conversation_id, taskMode: "code" });
  store.bindJob(session, job.jobId);
  const sourceCommit = "c".repeat(40);
  updateJob(job.jobId, { status: "completed", branch: "test", mergedToDefaultBranch: "test",
    mergedToDefaultAt: "2026-11-26", sourceBranch: "plugin-fix/source", sourceCommitSha: sourceCommit });
  const parsed = parseConversationAnswer(`可以同步。\nXIAODI_PROPOSAL {"action":"release","jobId":"${job.jobId}","targetBranch":"20261116"}`);
  assert.equal(parsed.proposal?.action, "release");
  const releases: unknown[] = [];
  const actions = createConversationActions(options, {
    executePlannedJob() { assert.fail("release must not start another code task"); },
    requestTaskMerge() { assert.fail("release must not use default-branch merge"); },
    async releaseConversationJob(scope, request) {
      releases.push({ scope: scope.session_key, ...request });
      return "已把这次改动合并到 20261116。";
    },
  });
  const message = "把收支类型禁用规则的修复合并到 20261116 分支";
  const proposal = parsed.proposal!;
  assert.equal(actions.offer(session, options.projectId, proposal, "合并到 release/20261116").card, undefined);
  const offer = actions.offer(session, options.projectId, proposal, message);
  assert.match(offer.text, /收支类型禁用规则.*cccccccccccc.*20261116/);
  assert.deepEqual(releases, []);
  const staleId = offer.card!.task_id!;
  updateJob(job.jobId, { sourceCommitSha: "d".repeat(40) });
  assert.equal(actions.confirm(callback(staleId)), "源提交已变化或已撤回，请重新确认。");
  updateJob(job.jobId, { sourceCommitSha: sourceCommit });
  const validId = actions.offer(session, options.projectId, proposal, message).card!.task_id!;
  let finishNotice!: (message: string) => void;
  const notice = new Promise<string>(resolve => { finishNotice = resolve; });
  const order: string[] = [];
  const fake = {
    async updateTemplateCard(_frame: unknown, card: TemplateCard) {
      assert.match(card.sub_title_text!, /已确认合并到 20261116/);
      order.push("ack");
    },
    async sendMessage(target: string, message: { markdown: { content: string } }) {
      assert.equal(target, "alice");
      order.push("result");
      finishNotice(message.markdown.content);
    },
  } as unknown as WSClient;
  const handler = createDirectMessageHandler(fake, options, undefined, undefined, actions);
  try {
    const click = { headers: { req_id: "release-click" }, body: callback(validId) };
    await handler.handleConfirmation(click);
    await handler.handleConfirmation(click);
    assert.equal(await notice, "已把这次改动合并到 20261116。");
    assert.deepEqual(order, ["ack", "result"]);
    assert.deepEqual(releases, [{ scope: session.session_key, jobId: job.jobId, targetBranch: "20261116",
      expectedSourceCommit: sourceCommit }]);
    assert.equal(getJob(job.jobId)?.branch, "test");
  } finally { handler.stop(); }
});

test("short branch requests use the current task without calling the model or falling back to an older task", { timeout: 3000 }, async () => {
  const sender = "alice";
  const session = store.getSession(options.botId, "short-release-group", sender, options.projectId);
  const older = createJob({ prompt: "以前的改动", ownerId: session.owner_id, projectId: options.projectId,
    conversationId: session.conversation_id, taskMode: "code" });
  const current = createJob({ prompt: "当前收支类型修复", ownerId: session.owner_id, projectId: options.projectId,
    conversationId: session.conversation_id, taskMode: "code" });
  for (const job of [older, current]) store.bindJob(session, job.jobId);
  const merged = { status: "completed" as const, branch: "test", mergedToDefaultBranch: "test", mergedToDefaultAt: "2026-11-26" };
  updateJob(older.jobId, { ...merged, sourceBranch: "plugin-fix/old", sourceCommitSha: "a".repeat(40) });
  updateJob(current.jobId, { status: "running" });
  let finishReply!: (text: string) => void;
  let finishCard!: (card: TemplateCard) => void;
  const firstReply = new Promise<string>(resolve => { finishReply = resolve; });
  const cardSent = new Promise<TemplateCard>(resolve => { finishCard = resolve; });
  const scopeTexts: string[] = [];
  const fake = {
    async replyStream(frame: MessageFrame, _streamId: string, text: string, finished: boolean) {
      if (frame.headers.req_id === "short-running" && finished) finishReply(text);
      if (frame.headers.req_id === "short-complete") scopeTexts.push(text);
    },
    async replyTemplateCard(frame: MessageFrame, card: TemplateCard) {
      assert.equal(frame.headers.req_id, "short-complete");
      finishCard(card);
    },
  } as unknown as WSClient;
  const handler = createDirectMessageHandler(fake, options, undefined, async () => assert.fail("must not call the model"));
  const send = (msgid: string, content: string) => handler.handle({ headers: { req_id: msgid }, body: {
    aibotid: options.botId, msgid, chattype: "group", chatid: "short-release-group", from: { userid: sender },
    msgtype: "text", text: { content },
  } } as MessageFrame);
  try {
    send("short-running", "合并到20261116分支");
    assert.match(await firstReply, /尚未合并到默认分支/);
    updateJob(current.jobId, { ...merged, sourceBranch: "plugin-fix/current", sourceCommitSha: "b".repeat(40) });
    send("short-complete", "合并到 release/20261116 分支。");
    const card = await cardSent;
    assert.equal(card.main_title?.title, "确认合并到指定分支");
    assert.match(scopeTexts[0], /当前收支类型修复.*bbbbbbbbbbbb.*release\/20261116/);
    assert.doesNotMatch(scopeTexts[0], /以前的改动/);
  } finally { handler.stop(); }
});
