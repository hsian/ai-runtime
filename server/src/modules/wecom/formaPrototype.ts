import { z } from "zod";

const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const SOURCE_ID = /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,199}$/;

class FormaReadError extends Error {}

const namedItem = z.object({ id: z.string(), name: z.string() });
const versionSchema = z.object({
  project: namedItem,
  version: namedItem.extend({ description: z.string().optional() }),
  pages: z.array(namedItem),
});
const elementSchema = z.object({
  id: z.string(),
  name: z.string(),
  kind: z.string(),
  text: z.string().optional(),
  parentId: z.string().optional(),
  hidden: z.boolean().optional(),
  required: z.boolean().optional(),
  inputType: z.string().optional(),
  rowField: z.string().optional(),
  visibleWhen: z.unknown(),
  action: z.string().optional(),
  targetId: z.string().optional(),
  modalId: z.string().optional(),
  actionText: z.string().optional(),
  select: z.unknown(),
  choices: z.unknown(),
  component: z.record(z.unknown()).optional(),
  table: z.object({
    columns: z.array(z.object({ key: z.string(), title: z.string(), visibleWhen: z.unknown() })),
    filters: z.unknown(),
    columnControls: z.unknown(),
    pagination: z.boolean().optional(),
    pageSize: z.number().optional(),
    rowActionText: z.string().optional(),
    rowMessage: z.string().optional(),
    rowActions: z.unknown(),
  }).optional(),
});
const documentSchema = z.object({
  document: z.object({
    elements: z.array(elementSchema),
    dialogs: z.array(z.object({ id: z.string(), title: z.string() })).default([]),
    annotations: z.array(z.object({
      id: z.string(), title: z.string(), content: z.string(), dialogId: z.string().optional(),
    })).default([]),
  }),
});

function findPreviewUrls(text: string): URL[] {
  const urls = new Map<string, URL>();
  for (const match of text.matchAll(/https?:\/\/[^\s<>"'\])，。；！、）]+/gi)) {
    try {
      const url = new URL(match[0].replace(/[}]+$/, "").replace(/\\&/g, "&"));
      if (url.pathname === "/preview" && url.searchParams.has("projectId")
        && (url.searchParams.has("versionId") || url.searchParams.has("pageId"))) urls.set(url.href, url);
    } catch { /* Other text is not a preview link. */ }
  }
  return [...urls.values()];
}

function readTarget(urls: URL[], configuredOrigin: string | undefined) {
  if (urls.length > 1) throw new FormaReadError("请一次发一个 Forma 原型页面链接，避免混用页面。");
  const [url] = urls;
  if (!configuredOrigin) throw new FormaReadError("小迪尚未配置 Forma 原型服务，请联系管理员。");
  const origin = new URL(configuredOrigin).origin;
  if (url.origin !== origin || url.username || url.password) {
    throw new FormaReadError("这个链接不属于小迪已配置的 Forma 服务，请复制该服务的固定版本预览链接。");
  }
  if (!url.searchParams.has("versionId")) {
    throw new FormaReadError("这条 Forma 链接打开的是工作草稿，地址里没有固定版本号。请在 Forma 的「版本管理」里找到对应版本，点「⋮ → 查看版本」，打开目标页面后复制地址。如果要读取草稿里的最新改动，请先点「确认新的迭代版本」。");
  }
  function id(key: string) {
    const values = url.searchParams.getAll(key);
    if (values.length !== 1 || !SOURCE_ID.test(values[0])) {
      throw new FormaReadError("请在 Forma 打开固定版本里的目标页面，再复制完整预览链接。");
    }
    return values[0];
  }
  const projectId = id("projectId");
  const versionId = id("versionId");
  const pageId = id("pageId");
  const query = new URLSearchParams({ projectId, versionId, pageId });
  for (const key of ["dialogId", "annotationId"]) {
    if (url.searchParams.has(key)) query.set(key, id(key));
  }
  return { origin, projectId, versionId, pageId, url: `${origin}/preview?${query}`,
    dialogId: query.get("dialogId") ?? undefined, annotationId: query.get("annotationId") ?? undefined };
}

async function readJson(url: string): Promise<unknown> {
  const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(8_000) });
  if (!response.ok || !response.body || !response.headers.get("content-type")?.includes("application/json")) {
    await response.body?.cancel();
    if (response.status === 404) throw new FormaReadError("Forma 找不到这个固定版本或页面，请核对链接。");
    throw new FormaReadError("Forma 的固定版本读取接口不可用，请联系管理员检查原型服务。");
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        throw new FormaReadError("这个 Forma 页面数据过大，请提供范围更小的原型页面。");
      }
      chunks.push(chunk.value);
    }
  } finally { reader.releaseLock(); }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function withinBudget<T>(items: T[], budget: number) {
  const included: T[] = [];
  for (const item of items) {
    const size = JSON.stringify(item).length + 1;
    if (budget >= size) {
      included.push(item);
      budget -= size;
    }
  }
  return { items: included, omitted: items.length - included.length };
}

const componentFields = [
  "title", "label", "description", "placeholder", "options", "items", "value", "defaultValue", "disabled",
  "required", "mode", "allowClear", "multiple", "min", "max", "step", "format", "checked", "defaultChecked",
  "activeKey", "searchable", "status", "accept", "maxCount", "message",
];

async function readPrototype(urls: URL[], configuredOrigin: string | undefined) {
  const target = readTarget(urls, configuredOrigin);
  const base = `${target.origin}/api/mcp/projects/${encodeURIComponent(target.projectId)}/versions/${encodeURIComponent(target.versionId)}`;
  try {
    const [metadata, pageData] = await Promise.all([
      readJson(base),
      readJson(`${base}/pages/${encodeURIComponent(target.pageId)}`),
    ]);
    const { project, version, pages } = versionSchema.parse(metadata);
    const page = pages.find(item => item.id === target.pageId);
    if (project.id !== target.projectId || version.id !== target.versionId || !page) {
      throw new FormaReadError("Forma 返回的项目、版本或页面与链接不符，请核对链接。");
    }
    const { document } = documentSchema.parse(pageData);
    const elements = document.elements.map(({ component, actionText, ...element }) => ({
      ...element,
      actionText: element.action && element.action !== "none" ? actionText : undefined,
      component: component ? Object.fromEntries(componentFields.filter(key => Object.hasOwn(component, key)).map(key => [key, component[key]])) : undefined,
    }));
    return {
      url: target.url,
      project: project.name.slice(0, 300),
      version: { ...version, name: version.name.slice(0, 300), description: version.description?.slice(0, 1800) },
      page: { id: page.id, name: page.name.slice(0, 300) },
      focus: { dialogId: target.dialogId, annotationId: target.annotationId },
      annotations: withinBudget(document.annotations, 7000),
      dialogs: withinBudget(document.dialogs, 3000),
      elements: withinBudget(elements, 28_000),
    };
  } catch (error) {
    if (error instanceof FormaReadError) throw error;
    throw new FormaReadError("这次没能读取 Forma 原型，请检查原型服务、网络和预览链接后再试。", { cause: error });
  }
}

export async function readConversationPrototype(message: string, recentUserMessages: string[], configuredOrigin: string | undefined) {
  const current = findPreviewUrls(message);
  const urls = current.length ? current : recentUserMessages.map(findPreviewUrls).find(links => links.length > 0);
  if (!urls) return;
  const isCurrent = current.length > 0;
  try { return { data: await readPrototype(urls, configuredOrigin), current: isCurrent }; }
  catch (error) {
    if (!(error instanceof FormaReadError)) throw error;
    return { issue: error.message, current: isCurrent };
  }
}
