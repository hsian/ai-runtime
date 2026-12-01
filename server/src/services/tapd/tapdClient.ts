import { getTapdConfig, type TapdConfig } from "../../config.js";
import { isBackendTaskName } from "@ai-runtime/shared/tapd-task";
import { queueTapdRequest } from "./requestQueue.js";
import { sortIterations } from "./iterationOrder.js";

interface TapdApiEnvelope<T> {
  status: number;
  data: T;
  info: string;
}

interface TapdTokenData {
  access_token: string;
  expires_in: number;
  token_type: string;
}

export interface TapdStory {
  id: string;
  name: string;
  description?: string;
  modified?: string;
  status?: string;
  owner?: string;
  priority_label?: string;
  iteration_id?: string;
  parent_id?: string;
  children_id?: string;
}

export interface TapdTask {
  id: string;
  name: string;
  description?: string;
  status?: string;
  owner?: string;
  priority_label?: string;
  story_id?: string;
  iteration_id?: string;
  modified?: string;
  completed?: string;
}

export interface TapdBug {
  id: string;
  reporter?: string;
  title?: string;
  name?: string;
  description?: string;
  status?: string;
  owner?: string;
  current_owner?: string;
  priority_label?: string;
  priority?: string;
  iteration_id?: string;
}

export interface TapdWorkspace {
  id: string;
  name?: string;
  pretty_name?: string;
  status?: string;
}

export interface TapdIteration {
  id: string;
  name: string;
  status?: string;
  startdate?: string;
  enddate?: string;
}

export interface TapdStoryWithTasks extends TapdStory {
  tasks: TapdTask[];
}

export interface TapdIterationWorkItems {
  workspaceId: string;
  iterationId: string;
  stories: TapdStoryWithTasks[];
  orphanTasks: TapdTask[];
  backendDependencies?: Record<string, TapdTask[]>;
  backendDependencyError?: string;
}

/** Include same-story backend tasks from any iteration, without changing the personal list. */
export async function loadBackendDependencies(items: TapdIterationWorkItems, cfg: TapdConfig = getTapdConfig()): Promise<Record<string, TapdTask[]>> {
  const fronts = [...items.stories.flatMap(story => story.tasks.map(task => ({ ...task, story_id: task.story_id || story.id }))), ...items.orphanTasks];
  const stories = new Set(fronts.map(task => task.story_id).filter(id => id && id !== "0"));
  if (!stories.size) return {};
  const all: TapdTask[] = [];
  const storyIds = [...stories] as string[];
  for (let index = 0; index < storyIds.length; index += 50) {
    for (const name of ["后端", "数据"]) {
      all.push(...await fetchAllPages<TapdTask>(cfg, "/tasks", { workspace_id: items.workspaceId, story_id: storyIds.slice(index, index + 50).join(","), name }, "Task"));
    }
  }
  const backend = [...new Map(all.filter(task => isBackendTaskName(task.name) && stories.has(task.story_id))
    .map(task => [task.id, task])).values()];
  return Object.fromEntries(fronts.map(task => [task.id, backend.filter(candidate => candidate.story_id === task.story_id && candidate.id !== task.id)]));
}

const cachedTokens = new Map<string, { value: string; expiresAt: number }>();
const pendingTokens = new Map<string, Promise<string>>();
const pendingReads = new Map<string, Promise<TapdApiEnvelope<unknown>>>();
const credentialsKey = (cfg: TapdConfig) => JSON.stringify([cfg.apiBase, cfg.clientId, cfg.clientSecret]);

async function readResponse<T>(res: Response): Promise<TapdApiEnvelope<T>> {
  if (res.status === 429) {
    await res.body?.cancel();
    throw new Error("TAPD 请求过于频繁，自动重试后仍被限流，请稍后再手动刷新");
  }
  const body = await res.json() as TapdApiEnvelope<T>;
  if (!res.ok || body.status !== 1) throw new Error(body.info || `TAPD API 请求失败: ${res.status}`);
  return body;
}

function unwrapRecords<T>(data: unknown, key: string): T[] {
  if (!Array.isArray(data)) return [];
  const items: T[] = [];
  for (const row of data) {
    if (row && typeof row === "object" && key in row) {
      items.push((row as Record<string, T>)[key]);
    }
  }
  return items;
}

export async function tapdRequest<T>(
  cfg: TapdConfig,
  path: string,
  params: Record<string, string | number | undefined> = {}
): Promise<TapdApiEnvelope<T>> {
  const url = new URL(path, cfg.apiBase);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== "") {
      url.searchParams.set(key, String(value));
    }
  }

  url.searchParams.sort();
  const key = `${credentialsKey(cfg)}:${url.href}`;
  const existing = pendingReads.get(key);
  if (existing) return existing as Promise<TapdApiEnvelope<T>>;
  const request = (async () => {
    const token = await getAccessToken(cfg);
    const res = await queueTapdRequest(() => fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(30_000),
    }));
    return readResponse<T>(res);
  })().finally(() => pendingReads.delete(key));
  pendingReads.set(key, request);
  return request;
}

export interface TapdComment {
  id: string;
  title?: string;
  description?: string;
  author?: string;
  created?: string;
  modified?: string;
}

interface TapdCommentRecord extends TapdComment {
  entry_type?: string;
  root_id?: string;
  reply_id?: string;
}

export async function tapdPost<T>(
  cfg: TapdConfig,
  path: string,
  params: Record<string, string | number | undefined>
): Promise<TapdApiEnvelope<T>> {
  const token = await getAccessToken(cfg);
  const bodyParams = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== "") {
      bodyParams.set(key, String(value));
    }
  }

  const res = await queueTapdRequest(() => fetch(new URL(path, cfg.apiBase), {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: bodyParams.toString(),
    signal: AbortSignal.timeout(30_000),
  }));
  return readResponse<T>(res);
}

async function fetchAllPages<T>(
  cfg: TapdConfig,
  path: string,
  params: Record<string, string | number | undefined>,
  recordKey: string
): Promise<T[]> {
  const pageSize = 200;
  const all: T[] = [];
  for (let page = 1; page <= 50; page += 1) {
    const body = await tapdRequest<unknown[]>(cfg, path, {
      ...params,
      limit: pageSize,
      page,
    });
    const batch = unwrapRecords<T>(body.data, recordKey);
    all.push(...batch);
    if (batch.length < pageSize) return all;
  }
  throw new Error("TAPD 查询超过分页上限，请缩小查询范围");
}

export async function getAccessToken(cfg: TapdConfig = getTapdConfig()): Promise<string> {
  const now = Date.now();
  const key = credentialsKey(cfg);
  const cachedToken = cachedTokens.get(key);
  if (cachedToken && cachedToken.expiresAt > now + 60_000) {
    return cachedToken.value;
  }
  const pending = pendingTokens.get(key);
  if (pending) return pending;
  const request = (async () => {
    const res = await queueTapdRequest(() => fetch(new URL("/tokens/request_token", cfg.apiBase), {
      method: "POST",
      signal: AbortSignal.timeout(30_000),
      headers: {
        Authorization: `Basic ${Buffer.from(`${cfg.clientId}:${cfg.clientSecret}`).toString("base64")}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: "grant_type=client_credentials",
    }));
    const body = await readResponse<TapdTokenData>(res);
    if (!body.data?.access_token) throw new Error("TAPD 换取 access_token 失败");
    cachedTokens.set(key, { value: body.data.access_token, expiresAt: Date.now() + body.data.expires_in * 1000 });
    return body.data.access_token;
  })().finally(() => pendingTokens.delete(key));
  pendingTokens.set(key, request);
  return request;
}

export async function listIterations(
  workspaceId?: string,
  cfg: TapdConfig = getTapdConfig()
): Promise<TapdIteration[]> {
  const wsId = workspaceId ?? cfg.workspaceId;
  const iterations = await fetchAllPages<TapdIteration>(cfg, "/iterations", { workspace_id: wsId }, "Iteration");
  return sortIterations(iterations);
}

export async function listIterationTasks(
  iterationId: string,
  options?: { workspaceId?: string; prefix?: string; modified?: string },
  cfg: TapdConfig = getTapdConfig()
): Promise<TapdTask[]> {
  const wsId = options?.workspaceId ?? cfg.workspaceId;
  const tasks = await fetchAllPages<TapdTask>(
    cfg,
    "/tasks",
    { workspace_id: wsId, iteration_id: iterationId, modified: options?.modified, order: "id ASC" },
    "Task"
  );
  const prefix = options?.prefix?.trim();
  if (!prefix) return tasks;
  return tasks.filter((task) => (task.name ?? "").startsWith(prefix));
}

export async function listIterationBugs(
  iterationId: string,
  options?: { workspaceId?: string; prefix?: string },
  cfg: TapdConfig = getTapdConfig()
): Promise<TapdBug[]> {
  const wsId = options?.workspaceId ?? cfg.workspaceId;
  const bugs = await fetchAllPages<TapdBug>(
    cfg,
    "/bugs",
    { workspace_id: wsId, iteration_id: iterationId },
    "Bug"
  );
  const prefix = options?.prefix?.trim();
  if (!prefix) return bugs;
  return bugs.filter((bug) => (bug.title ?? bug.name ?? "").startsWith(prefix));
}

export async function listStoryTasks(storyId: string, workspaceId: string, cfg: TapdConfig = getTapdConfig()): Promise<TapdTask[]> {
  return fetchAllPages<TapdTask>(cfg, "/tasks", { workspace_id: workspaceId, story_id: storyId, order: "id ASC" }, "Task");
}

export function storyTextToHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;")
    .replace(/>/g, "&gt;").replace(/\r\n?|\n/g, "<br>");
}

export async function createStory(
  input: { workspaceId: string; title: string; description?: string; creator: string },
  cfg: TapdConfig = getTapdConfig()
): Promise<TapdStory> {
  if (!cfg.workspaces.some(workspace => workspace.id === input.workspaceId)) {
    throw new Error("TAPD 项目未配置");
  }
  const body = await tapdPost<{ Story?: TapdStory }>(cfg, "/stories", {
    workspace_id: input.workspaceId,
    name: input.title,
    description: input.description === undefined ? undefined : storyTextToHtml(input.description),
    creator: input.creator,
  });
  const story = body.data?.Story;
  if (!story?.id || typeof story.id !== "string" || !/^\d+$/.test(story.id)) {
    throw new Error("TAPD 未返回有效的需求 ID");
  }
  return story;
}

export async function updateStory(
  input: { workspaceId: string; storyId: string; title?: string; descriptionHtml?: string; operator: string },
  cfg: TapdConfig = getTapdConfig()
): Promise<TapdStory> {
  if (!/^\d+$/.test(input.storyId) || !cfg.workspaces.some(workspace => workspace.id === input.workspaceId)) {
    throw new Error("TAPD 需求或项目无效");
  }
  const body = await tapdPost<{ Story?: TapdStory }>(cfg, "/stories", {
    workspace_id: input.workspaceId,
    id: input.storyId,
    name: input.title,
    description: input.descriptionHtml,
    current_user: input.operator,
  });
  const story = body.data?.Story;
  if (!story || story.id !== input.storyId) throw new Error("TAPD 未返回已更新的需求");
  return story;
}

export async function createBug(
  input: {
    title: string;
    description: string;
    iterationId: string;
    workspaceId?: string;
  },
  cfg: TapdConfig = getTapdConfig()
): Promise<TapdBug> {
  const wsId = input.workspaceId ?? cfg.workspaceId;
  const body = await tapdPost<{ Bug?: TapdBug }>(cfg, "/bugs", {
    workspace_id: wsId,
    title: input.title,
    description: input.description,
    iteration_id: input.iterationId,
  });
  const bug = body.data?.Bug;
  if (!bug?.id) {
    throw new Error("TAPD 创建缺陷成功但未返回缺陷 ID");
  }
  return bug;
}

export async function uploadBugAttachment(
  input: { workspaceId: string; bugId: string; filename: string; mimeType: string; data: Buffer },
  cfg: TapdConfig = getTapdConfig()
): Promise<string> {
  const token = await getAccessToken(cfg);
  const form = new FormData();
  form.set("workspace_id", input.workspaceId);
  form.set("type", "bug");
  form.set("entry_id", input.bugId);
  form.set("file", new Blob([new Uint8Array(input.data)], { type: input.mimeType }), input.filename);
  const response = await queueTapdRequest(() => fetch(new URL("/files/upload_attachment", cfg.apiBase), {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
    body: form,
  }));
  const body = await readResponse<{ Attachment?: { id?: string } }>(response);
  if (!response.ok || body.status !== 1 || !body.data?.Attachment?.id) {
    throw new Error(body.info || `TAPD 附件上传失败: ${response.status}`);
  }
  return body.data.Attachment.id;
}

export async function getIterationWorkItems(
  iterationId: string,
  workspaceId?: string,
  cfg: TapdConfig = getTapdConfig()
): Promise<TapdIterationWorkItems> {
  const wsId = workspaceId ?? cfg.workspaceId;
  const [stories, tasks] = await Promise.all([
    fetchAllPages<TapdStory>(
      cfg,
      "/stories",
      { workspace_id: wsId, iteration_id: iterationId },
      "Story"
    ),
    fetchAllPages<TapdTask>(
      cfg,
      "/tasks",
      { workspace_id: wsId, iteration_id: iterationId },
      "Task"
    ),
  ]);

  const tasksByStory = new Map<string, TapdTask[]>();
  const orphanTasks: TapdTask[] = [];

  for (const task of tasks) {
    const storyId = task.story_id?.trim();
    if (!storyId || storyId === "0") {
      orphanTasks.push(task);
      continue;
    }
    const list = tasksByStory.get(storyId) ?? [];
    list.push(task);
    tasksByStory.set(storyId, list);
  }

  const storiesWithTasks: TapdStoryWithTasks[] = stories.map((story) => ({
    ...story,
    tasks: tasksByStory.get(story.id) ?? [],
  }));

  for (const [storyId, storyTasks] of tasksByStory) {
    if (!stories.some((story) => story.id === storyId)) {
      orphanTasks.push(...storyTasks);
    }
  }

  return {
    workspaceId: wsId,
    iterationId,
    stories: storiesWithTasks,
    orphanTasks,
  };
}

export async function getStory(
  storyId: string,
  workspaceId?: string,
  cfg: TapdConfig = getTapdConfig()
): Promise<TapdStory | null> {
  const wsId = workspaceId ?? cfg.workspaceId;
  const body = await tapdRequest<unknown[]>(cfg, "/stories", {
    workspace_id: wsId,
    id: storyId,
  });
  const stories = unwrapRecords<TapdStory>(body.data, "Story");
  return stories[0] ?? null;
}

export async function getTask(
  taskId: string,
  workspaceId?: string,
  cfg: TapdConfig = getTapdConfig()
): Promise<TapdTask | null> {
  const wsId = workspaceId ?? cfg.workspaceId;
  const body = await tapdRequest<unknown[]>(cfg, "/tasks", {
    workspace_id: wsId,
    id: taskId,
  });
  const tasks = unwrapRecords<TapdTask>(body.data, "Task");
  return tasks[0] ?? null;
}

export async function getBug(
  bugId: string,
  workspaceId?: string,
  cfg: TapdConfig = getTapdConfig()
): Promise<TapdBug | null> {
  const wsId = workspaceId ?? cfg.workspaceId;
  const body = await tapdRequest<unknown[]>(cfg, "/bugs", {
    workspace_id: wsId,
    id: bugId,
  });
  const bugs = unwrapRecords<TapdBug>(body.data, "Bug");
  return bugs[0] ?? null;
}

export async function listTapdComments(
  itemType: "story" | "task" | "bug",
  itemId: string,
  workspaceId?: string,
  cfg: TapdConfig = getTapdConfig()
): Promise<TapdComment[]> {
  const wsId = workspaceId ?? cfg.workspaceId;
  const entryType = itemType === "story" ? "stories" : itemType === "task" ? "tasks" : "bug|bug_remark";
  const comments = await fetchAllPages<TapdCommentRecord>(
    cfg,
    "/comments",
    { workspace_id: wsId, entry_type: entryType, entry_id: itemId, order: "created ASC" },
    "Comment"
  );
  return comments
    .map((comment) => ({
      id: comment.id,
      title: comment.title,
      description: (comment.description || "").slice(0, 300_000),
      author: comment.author,
      created: comment.created,
      modified: comment.modified,
    }))
    .sort((left, right) => (left.created || "").localeCompare(right.created || ""));
}

interface TapdAttachmentDownload {
  download_url?: string;
  content_type?: string;
}

/** TAPD 富文本配图：用官方 API 换取临时下载链接（直接 fetch 图片地址会 403） */
export async function getTapdImageDownloadUrl(
  workspaceId: string,
  imagePath: string,
  cfg: TapdConfig = getTapdConfig()
): Promise<string | null> {
  const body = await tapdRequest<{ Attachment?: TapdAttachmentDownload }>(cfg, "/files/get_image", {
    workspace_id: workspaceId,
    image_path: imagePath,
  });
  return body.data?.Attachment?.download_url?.trim() || null;
}

/** TAPD 附件预览图：用附件 id 换取临时下载链接 */
export async function getTapdAttachmentDownloadUrl(
  workspaceId: string,
  attachmentId: string,
  cfg: TapdConfig = getTapdConfig()
): Promise<string | null> {
  const body = await tapdRequest<{ Attachment?: TapdAttachmentDownload }>(cfg, "/attachments/down", {
    workspace_id: workspaceId,
    id: attachmentId,
  });
  return body.data?.Attachment?.download_url?.trim() || null;
}

export function parseTapdUrl(url: string): {
  workspaceId?: string;
  iterationId?: string;
  itemType?: "story" | "task" | "bug";
  itemId?: string;
  storyId?: string;
  taskId?: string;
  bugId?: string;
} {
  try {
    const parsed = new URL(url);
    const hostname = parsed.hostname.toLowerCase();
    if (
      hostname !== "tapd.cn" &&
      hostname !== "tapd.com" &&
      !hostname.endsWith(".tapd.cn") &&
      !hostname.endsWith(".tapd.com")
    ) {
      return {};
    }
    const parts = parsed.pathname.split("/").filter(Boolean);
    const result: ReturnType<typeof parseTapdUrl> = {};

    const workspaceIndex = parts.findIndex((part) => /^\d+$/.test(part));
    if (workspaceIndex >= 0) {
      result.workspaceId = parts[workspaceIndex];
    }

    const iterationCardIndex = parts.indexOf("card");
    if (iterationCardIndex >= 0 && parts[iterationCardIndex - 1] === "iteration") {
      result.iterationId = parts[iterationCardIndex + 1];
    }

    const storiesIndex = parts.indexOf("stories");
    if (storiesIndex >= 0 && parts[storiesIndex + 1] === "view") {
      result.storyId = parts[storiesIndex + 2];
      result.itemType = "story";
      result.itemId = result.storyId;
    }

    const dialogPreviewId = parsed.searchParams.get("dialog_preview_id");
    const previewMatch = dialogPreviewId?.match(/^(story|task|bug)_(\d+)$/);
    if (previewMatch) {
      const itemType = previewMatch[1] as "story" | "task" | "bug";
      const itemId = previewMatch[2];
      result.itemType = itemType;
      result.itemId = itemId;
      if (itemType === "story") result.storyId = itemId;
      if (itemType === "task") result.taskId = itemId;
      if (itemType === "bug") result.bugId = itemId;
    }

    const tasksIndex = parts.indexOf("tasks");
    if (tasksIndex >= 0 && parts[tasksIndex + 1] === "view") {
      result.taskId = parts[tasksIndex + 2];
      result.itemType = "task";
      result.itemId = result.taskId;
    }

    const bugsIndex = parts.findIndex((part) => part === "bugs" || part === "bug");
    if (
      bugsIndex >= 0 &&
      (parts[bugsIndex + 1] === "view" || parts[bugsIndex + 1] === "detail")
    ) {
      result.bugId = parts[bugsIndex + 2];
      result.itemType = "bug";
      result.itemId = result.bugId;
    }

    const detailIndex = parts.findIndex((part, index) => ["story", "task", "bug"].includes(part)
      && parts[index + 1] === "detail" && /^\d+$/.test(parts[index + 2] ?? ""));
    if (detailIndex >= 0) {
      const itemType = parts[detailIndex] as "story" | "task" | "bug";
      const itemId = parts[detailIndex + 2];
      result.itemType = itemType;
      result.itemId = itemId;
      if (itemType === "story") result.storyId = itemId;
      if (itemType === "task") result.taskId = itemId;
      if (itemType === "bug") result.bugId = itemId;
    }

    return result;
  } catch {
    return {};
  }
}
