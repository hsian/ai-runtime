import assert from "node:assert/strict";
import test from "node:test";

test("手动刷新绕过缓存、保留失败原因，并给慢文档足够下载时间", async (context) => {
  const originalSources = process.env.API_DOC_SOURCES;
  const originalFetch = globalThis.fetch;
  process.env.API_DOC_SOURCES = JSON.stringify([{ name: "测试服务", url: "https://mock.example/api/base/doc.html" }]);
  let downloads = 0;
  globalThis.fetch = async () => {
    downloads += 1;
    const path = downloads === 1 ? "/old/list" : "/new/list";
    return new Response(JSON.stringify({ swagger: "2.0", basePath: "/api/base", paths: { [path]: { get: { summary: "列表" } } } }), {
      status: 200, headers: { "content-type": "application/json" },
    });
  };
  try {
    const { searchApiDocs, refreshApiDocs } = await import("./apiDocs.js");
    assert.equal((await searchApiDocs("/old/list")).results.length, 1);
    assert.equal((await searchApiDocs("/old/list")).results.length, 1);
    assert.equal(downloads, 1);
    assert.equal((await refreshApiDocs("/new/list")).results.length, 1);
    assert.equal(downloads, 2);
    assert.equal((await searchApiDocs("/old/list")).results.length, 0);

    globalThis.fetch = async (input) => String(input).endsWith("/v2/api-docs")
      ? new Response(null, { status: 503 })
      : new Response(null, { status: 401 });
    const failed = await refreshApiDocs("");
    assert.deepEqual(failed.sources, [{
      name: "测试服务",
      count: 0,
      error: "/api/base/v2/api-docs：HTTP 503；/api/base/v3/api-docs：HTTP 401",
    }]);

    let timeoutMs = 0;
    const originalTimeout = AbortSignal.timeout;
    context.mock.method(AbortSignal, "timeout", (milliseconds: number) => {
      timeoutMs = milliseconds;
      return originalTimeout(milliseconds);
    });
    const requested: string[] = [];
    globalThis.fetch = async (input) => {
      requested.push(new URL(String(input)).pathname);
      if (timeoutMs <= 15_000 || !String(input).endsWith("/v2/api-docs")) {
        return Response.json({ message: "需要登录" });
      }
      return Response.json({ swagger: "2.0", paths: { "/slow/list": { get: {} } } });
    };
    const recovered = await refreshApiDocs("/slow/list");
    assert.deepEqual(requested, ["/api/base/v2/api-docs"]);
    assert.equal(recovered.results.length, 1);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalSources === undefined) delete process.env.API_DOC_SOURCES;
    else process.env.API_DOC_SOURCES = originalSources;
  }
});
