import { load } from "cheerio";
import { getTapdConfig } from "../../config.js";
import { getStory, storyTextToHtml, updateStory } from "../../services/tapd/tapdClient.js";
import type { ConversationStory } from "./tapdStore.js";

export type StoryDescriptionEdit =
  | { mode: "append" | "replace"; text: string }
  | { mode: "replace_text"; before: string; text: string };

export interface PreparedStoryEdit {
  target: ConversationStory;
  original: { title: string; html: string; modified?: string };
  changes: { title?: string; descriptionHtml?: string };
  preview: string;
}

export class StoryEditError extends Error {}

export function storyUrl(workspaceId: string, storyId: string): string {
  return `https://www.tapd.cn/tapd_fe/${workspaceId}/story/detail/${storyId}`;
}

export function storyTextSummary(html: string): string {
  const $ = load(html, undefined, false);
  $("script, style, template, noscript").remove();
  $("br").replaceWith("\n");
  $("p, div, li, tr, h1, h2, h3").append("\n");
  return $.root().text().trim().slice(0, 12_000);
}

async function readEditableStory(target: ConversationStory) {
  const cfg = getTapdConfig();
  if (!cfg.workspaces.some(workspace => workspace.id === target.workspaceId)) {
    throw new StoryEditError("这个 TAPD 项目未开放给小迪。");
  }
  const story = await getStory(target.storyId, target.workspaceId, cfg);
  if (!story || story.id !== target.storyId) throw new StoryEditError("TAPD 找不到这条需求，请核对需求链接。");
  return { title: story.name, html: story.description ?? "", modified: story.modified };
}

function replaceText(html: string, before: string, after: string): string {
  const $ = load(html, { sourceCodeLocationInfo: true }, false);
  const matches = [];
  for (const node of $.root().find("*").add($.root()).contents().toArray()) {
    if (node.type !== "text" || $(node).parents("script, style, template, noscript").length) continue;
    const index = node.data.indexOf(before);
    if (index < 0) continue;
    const location = node.sourceCodeLocation;
    if (!location || node.data.indexOf(before, index + 1) >= 0) {
      throw new StoryEditError("正文中有多处相同文字，请提供带上下文的原句。");
    }
    matches.push({ location, text: node.data.slice(0, index) + after + node.data.slice(index + before.length) });
  }
  if (matches.length !== 1) throw new StoryEditError(matches.length
    ? "正文中有多处相同文字，请提供带上下文的原句。"
    : "正文中没有找到可单独替换的这段文字，请核对原句。");
  const [{ location, text }] = matches;
  return html.slice(0, location.startOffset) + storyTextToHtml(text) + html.slice(location.endOffset);
}

export async function prepareStoryEdit(target: ConversationStory, title?: string, description?: StoryDescriptionEdit): Promise<PreparedStoryEdit> {
  const original = await readEditableStory(target);
  const changes: PreparedStoryEdit["changes"] = {};
  const differences: string[] = [];
  if (title && title !== original.title) {
    changes.title = title;
    differences.push(`标题\n原：${original.title}\n改为：${title}`);
  }
  if (description?.mode === "append") {
    changes.descriptionHtml = `${original.html}<p>${storyTextToHtml(description.text)}</p>`;
    differences.push(`追加到正文末尾\n${description.text}`);
  } else if (description?.mode === "replace") {
    changes.descriptionHtml = `<p>${description.text ? storyTextToHtml(description.text) : "<br>"}</p>`;
    differences.push(`整篇正文将替换，原正文中的配图和格式也会被替换。\n\n新正文\n${description.text || "（清空正文）"}`);
  } else if (description?.mode === "replace_text" && description.before !== description.text) {
    changes.descriptionHtml = replaceText(original.html, description.before, description.text);
    differences.push(`正文片段\n原：${description.before}\n改为：${description.text || "（删除这段文字）"}`);
  }
  if (changes.descriptionHtml === original.html) {
    delete changes.descriptionHtml;
    differences.pop();
  }
  if (!differences.length) throw new StoryEditError("需求内容没有变化，请说明要修改的地方。");
  return { target, original, changes, preview: differences.join("\n\n") };
}

export async function saveStoryEdit(edit: PreparedStoryEdit, operator: string) {
  const current = await readEditableStory(edit.target);
  if (current.title !== edit.original.title || current.html !== edit.original.html || current.modified !== edit.original.modified) {
    throw new StoryEditError("这条需求在确认前已被更新。请重新发起编辑，核对最新内容后再保存。");
  }
  return updateStory({ ...edit.changes, workspaceId: edit.target.workspaceId, storyId: edit.target.storyId, operator });
}
