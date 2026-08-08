import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  type DashboardConfig,
  resolveConfig,
  type SynthOutcome,
  type UnifiedProject,
  SqliteStore,
} from "@ai-dashboard/core/node";
import { createApp, type ServerDeps } from "./app.js";

let store: SqliteStore;
let cfg: DashboardConfig;
let collected: UnifiedProject[];

beforeEach(() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "addb-srv-"));
  cfg = resolveConfig();
  store = new SqliteStore(path.join(dir, "test.db"));
  collected = [makeProject("D:/Foo"), makeProject("D:/Bar")];
});

function makeProject(cp: string): UnifiedProject {
  return {
    canonicalPath: cp,
    displayPath: cp.replace(/\//g, "\\"),
    name: cp.split("/").filter(Boolean).pop() ?? cp,
    sources: ["claude-code"],
    lastActiveMs: 1.7e12,
    recencyBucket: "today",
    liveStatus: "none",
    synthStale: false,
    signalsBySource: {},
  };
}

function freshOutcome(): SynthOutcome {
  return {
    ok: true,
    result: {
      stage: "building",
      summary: "正在搞",
      nextStep: "继续写测试",
      blockers: [],
      model: "glm-4.7-flash",
      provider: "zhipu",
      generatedAtMs: 123,
      inputHash: "h",
    },
    fromCache: false,
  };
}

function deps(): ServerDeps {
  return { config: cfg, store, collect: async () => collected, synthesize: async () => freshOutcome() };
}

function enc(p: string): string {
  return Buffer.from(p, "utf8").toString("base64url");
}

async function readNdjson(response: Response): Promise<any[]> {
  return (await response.text())
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

describe("createApp", () => {
  it("GET /api/health returns ok with dataRoot and dbPath", async () => {
    const res = await createApp(deps()).request("/api/health");
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.ok).toBe(true);
    expect(body).toHaveProperty("dataRoot");
    expect(body).toHaveProperty("dbPath");
  });

  it("GET /api/health reports the product version when provided", async () => {
    const res = await createApp({ ...deps(), version: "1.2.3" }).request("/api/health");
    const body = (await res.json()) as any;
    expect(body.version).toBe("1.2.3");

    const noVersion = await createApp(deps()).request("/api/health");
    expect(((await noVersion.json()) as any).version).toBeNull();
  });

  it("POST /api/models requires only requestUrl (apiKey is optional)", async () => {
    const res = await createApp(deps()).request("/api/models", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ apiKey: "k" }),
    });
    expect(res.status).toBe(400);

    // No API Key at all still reaches the provider.
    const listModels = async (_url: string, apiKey: string) => [apiKey || "anonymous"];
    const ok = await createApp({ ...deps(), listModels }).request("/api/models", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ requestUrl: "https://example.com/v1/" }),
    });
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as any).models).toEqual(["anonymous"]);
  });

  it("POST /api/models returns the provider's model ids", async () => {
    const listModels = async () => ["glm-4-air", "glm-4-flash"];
    const res = await createApp({ ...deps(), listModels }).request("/api/models", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ requestUrl: "https://example.com/v1/", apiKey: "k" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.models).toEqual(["glm-4-air", "glm-4-flash"]);
  });

  it("POST /api/models surfaces provider failures as 502 with the message", async () => {
    const listModels = async () => {
      throw new Error("API Key 无效或没有访问权限（HTTP 401）");
    };
    const res = await createApp({ ...deps(), listModels }).request("/api/models", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ requestUrl: "https://example.com/v1/", apiKey: "bad" }),
    });
    expect(res.status).toBe(502);
    const body = (await res.json()) as any;
    expect(body.error).toContain("API Key 无效");
  });

  it("POST /api/check-connection uses unsaved values and never echoes the key", async () => {
    const checkConnection = vi.fn(async (requestUrl: string, apiKey: string, model: string) => {
      expect({ requestUrl, apiKey, model }).toEqual({
        requestUrl: "https://api.example.test/v1/",
        apiKey: "sk-secret",
        model: "example-model",
      });
      return { model };
    });
    const res = await createApp({ ...deps(), checkConnection }).request("/api/check-connection", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        requestUrl: "https://api.example.test/v1/",
        apiKey: "sk-secret",
        model: "example-model",
      }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      model: "example-model",
      message: "连接成功（模型可达、Key 有效）",
    });
    expect(checkConnection).toHaveBeenCalledOnce();
  });

  it("POST /api/check-connection validates required fields and classifies failures", async () => {
    const app = createApp({
      ...deps(),
      checkConnection: async () => {
        throw new Error("API Key 无效或没有访问权限（HTTP 401）");
      },
    });
    const missing = await app.request("/api/check-connection", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ requestUrl: "https://example.com/v1/", model: "m" }),
    });
    expect(missing.status).toBe(400);
    expect((await missing.json() as any).error).toContain("API Key");

    const failed = await app.request("/api/check-connection", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ requestUrl: "https://example.com/v1/", model: "m", apiKey: "sk-secret" }),
    });
    expect(failed.status).toBe(502);
    const body = await failed.text();
    expect(body).toContain("API Key 无效");
    expect(body).not.toContain("sk-secret");
  });

  it("GET /api/projects returns the collected projects", async () => {
    const res = await createApp(deps()).request("/api/projects");
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.projects).toHaveLength(2);
    expect(body.projects.map((p: UnifiedProject) => p.canonicalPath)).toContain("D:/Foo");
  });

  it("POST /api/refresh recomputes", async () => {
    const res = await createApp(deps()).request("/api/refresh", { method: "POST" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.generatedAtMs).toBeGreaterThan(0);
  });

  it("PATCH /api/projects/:enc/stage persists the override", async () => {
    const res = await createApp(deps()).request(`/api/projects/${enc("D:/Foo")}/stage`, {
      method: "PATCH",
      body: JSON.stringify({ stage: "done" }),
      headers: { "content-type": "application/json" },
    });
    expect(res.status).toBe(200);
    expect(store.getStageOverride("D:/Foo")).toBe("done");
  });

  it("PATCH rejects an invalid stage with 400", async () => {
    const res = await createApp(deps()).request(`/api/projects/${enc("D:/Foo")}/stage`, {
      method: "PATCH",
      body: JSON.stringify({ stage: "nope" }),
      headers: { "content-type": "application/json" },
    });
    expect(res.status).toBe(400);
  });

  it("PUT /api/settings keeps unverified OpenAI-compatible providers usable", async () => {
    const res = await createApp(deps()).request("/api/settings", {
      method: "PUT",
      body: JSON.stringify({
        provider: "openai",
        requestUrl: "https://api.openai.com/v1/",
        model: "gpt-4o-mini",
        apiKey: "sk-secret",
      }),
      headers: { "content-type": "application/json" },
    });
    expect(res.status).toBe(200);
    expect(store.getSettings().provider).toBe("openai");
  });

  it("PUT /api/settings keeps Anthropic visible but rejects its unsupported protocol", async () => {
    const res = await createApp(deps()).request("/api/settings", {
      method: "PUT",
      body: JSON.stringify({ provider: "anthropic", apiKey: "sk-secret" }),
      headers: { "content-type": "application/json" },
    });
    expect(res.status).toBe(400);
    expect(store.getSettings().provider).toBe("zhipu");
  });

  it("PUT and GET /api/settings return the saved key for the current provider", async () => {
    const app = createApp(deps());
    const res = await app.request("/api/settings", {
      method: "PUT",
      body: JSON.stringify({ provider: "zhipu", zhipuApiKey: "sk-secret" }),
      headers: { "content-type": "application/json" },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.provider).toBe("zhipu");
    expect(body.hasZhipuKey).toBe(true);
    expect(body.apiKey).toBe("sk-secret");

    const get = await app.request("/api/settings");
    expect(get.status).toBe(200);
    expect((await get.json() as any).apiKey).toBe("sk-secret");
  });

  it("PUT /api/settings returns the saved key for an OpenAI-compatible preset", async () => {
    const res = await createApp(deps()).request("/api/settings", {
      method: "PUT",
      body: JSON.stringify({
        provider: "deepseek",
        requestUrl: "https://api.deepseek.com/v1/",
        model: "deepseek-chat",
        apiKey: "deep-secret",
      }),
      headers: { "content-type": "application/json" },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body).toMatchObject({ provider: "deepseek", requestUrl: "https://api.deepseek.com/v1/", hasApiKey: true });
    expect(body.apiKey).toBe("deep-secret");
    expect(store.getApiKey("deepseek")).toBe("deep-secret");
  });

  it("refresh keeps mechanical results when refresh-time synthesis is disabled", async () => {
    const synth = vi.fn(async (): Promise<SynthOutcome> => freshOutcome());
    const response = await createApp({ ...deps(), synthesize: synth }).request("/api/refresh", {
      method: "POST",
    });
    const body = (await response.json()) as any;
    expect(response.status).toBe(200);
    expect(synth).not.toHaveBeenCalled();
    expect(body.synthesis).toBeUndefined();
    expect(body.projects).toHaveLength(2);
  });

  it("refresh-time synthesis runs only for live projects and reports failures without rolling back collection", async () => {
    store.setSettings({ synthOnRefresh: true });
    store.archive("D:/Bar", 123);
    const seen: string[] = [];
    const synth = vi.fn(async (project: UnifiedProject): Promise<SynthOutcome> => {
      seen.push(project.canonicalPath);
      return { ok: false, error: "no key" };
    });
    const response = await createApp({ ...deps(), synthesize: synth }).request("/api/refresh", {
      method: "POST",
    });
    const body = (await response.json()) as any;
    expect(response.status).toBe(200);
    expect(seen).toEqual(["D:/Foo"]);
    expect(body.projects).toHaveLength(2);
    expect(body.synthesis).toMatchObject({ enabled: true, total: 1, fresh: 0, cached: 0, failed: 1 });
    expect(body.synthesis.errors[0]).toContain("no key");
  });

  it("PUT then GET /api/focus-preferences preserves order and same-day dismissals", async () => {
    const put = await createApp(deps()).request("/api/focus-preferences", {
      method: "PUT",
      body: JSON.stringify({
        pinnedPaths: ["D:/Bar", "D:/Foo"],
        dismissedPaths: ["D:/Later"],
        localDate: "2026-07-28",
      }),
      headers: { "content-type": "application/json" },
    });
    expect(put.status).toBe(200);
    const putBody = (await put.json()) as any;
    expect(putBody.pinnedPaths).toEqual(["d:/bar", "d:/foo"]);

    const get = await createApp(deps()).request(
      "/api/focus-preferences?localDate=2026-07-28",
    );
    expect(get.status).toBe(200);
    const getBody = (await get.json()) as any;
    expect(getBody).toEqual({
      pinnedPaths: ["d:/bar", "d:/foo"],
      dismissedPaths: ["d:/later"],
      localDate: "2026-07-28",
    });
  });

  it("focus preferences reject invalid dates, duplicate paths, overlap, and four pins", async () => {
    const app = createApp(deps());
    const invalidBodies = [
      { pinnedPaths: [], dismissedPaths: [], localDate: "2026-02-30" },
      { pinnedPaths: ["D:/A", "d:/a"], dismissedPaths: [], localDate: "2026-07-28" },
      { pinnedPaths: ["D:/A"], dismissedPaths: ["d:/a"], localDate: "2026-07-28" },
      {
        pinnedPaths: ["D:/A", "D:/B", "D:/C", "D:/D"],
        dismissedPaths: [],
        localDate: "2026-07-28",
      },
    ];
    for (const body of invalidBodies) {
      const response = await app.request("/api/focus-preferences", {
        method: "PUT",
        body: JSON.stringify(body),
        headers: { "content-type": "application/json" },
      });
      expect(response.status).toBe(400);
    }
  });

  it("returns 500 JSON with the cause when collect throws (for UI diagnosis)", async () => {
    let fail = true;
    const throwing: ServerDeps = {
      config: cfg,
      store,
      collect: async () => {
        if (fail) throw new Error("boom: sqlite locked");
        return collected;
      },
      synthesize: async () => freshOutcome(),
    };
    const app = createApp(throwing);
    const res = await app.request("/api/projects");
    expect(res.status).toBe(500);
    const body = (await res.json()) as any;
    expect(body.error).toBe("internal_error");
    expect(body.message).toContain("boom: sqlite locked");
    fail = false;
    const retry = await app.request("/api/projects");
    expect(retry.status).toBe(200);
  });

  it("POST /api/projects/:enc/synthesize returns the outcome + refreshed project", async () => {
    const synth = vi.fn(async (_p: UnifiedProject): Promise<SynthOutcome> => freshOutcome());
    const d: ServerDeps = { config: cfg, store, collect: async () => collected, synthesize: synth };
    const res = await createApp(d).request(`/api/projects/${enc("D:/Foo")}/synthesize`, { method: "POST" });
    expect(res.status).toBe(200);
    expect(synth).toHaveBeenCalledTimes(1);
    const body = (await res.json()) as any;
    expect(body.outcome.ok).toBe(true);
    expect(body.outcome.result.nextStep).toBe("继续写测试");
    expect(body.project.canonicalPath).toBe("D:/Foo");
  });

  it("synthesize route surfaces a failed outcome without 500ing", async () => {
    const d: ServerDeps = {
      config: cfg,
      store,
      collect: async () => collected,
      synthesize: async () => ({ ok: false, error: "模型调用失败：no key" }),
    };
    const res = await createApp(d).request(`/api/projects/${enc("D:/Foo")}/synthesize`, { method: "POST" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.outcome.ok).toBe(false);
    expect(body.outcome.error).toContain("no key");
  });

  it("POST /api/synthesize-all tallies cached/fresh/failed in its complete event", async () => {
    const d: ServerDeps = {
      config: cfg,
      store,
      collect: async () => collected,
      synthesize: async () => freshOutcome(),
    };
    const res = await createApp(d).request("/api/synthesize-all", { method: "POST" });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/x-ndjson");
    const events = await readNdjson(res);
    expect(events.filter((event) => event.type === "progress")).toHaveLength(2);
    expect(events.at(-1)).toMatchObject({
      type: "complete",
      total: 2,
      fresh: 2,
      failed: 0,
    });
  });

  it("POST /api/synthesize-all emits the first project before the second project finishes", async () => {
    let finishSecond!: (outcome: SynthOutcome) => void;
    const secondOutcome = new Promise<SynthOutcome>((resolve) => {
      finishSecond = resolve;
    });
    const d: ServerDeps = {
      config: cfg,
      store,
      collect: async () => collected,
      synthesize: async (project) =>
        project.canonicalPath === "D:/Foo" ? freshOutcome() : secondOutcome,
    };

    const response = await Promise.race([
      createApp(d).request("/api/synthesize-all", { method: "POST" }),
      new Promise<never>((_, reject) =>
        setTimeout(
          () => reject(new Error("first progress event was blocked by the unfinished project")),
          500,
        ),
      ),
    ]);
    const reader = response.body!.getReader();
    const firstChunk = await reader.read();
    const firstLine = new TextDecoder()
      .decode(firstChunk.value)
      .split("\n")
      .find(Boolean);
    const firstEvent = JSON.parse(firstLine ?? "{}");

    expect(firstEvent).toMatchObject({
      type: "progress",
      canonicalPath: "D:/Foo",
      completed: 1,
      total: 2,
      status: "fresh",
    });

    finishSecond(freshOutcome());
    while (!(await reader.read()).done) {
      // Drain the public response so the request finishes cleanly.
    }
  });

  it("POST /api/synthesize-all includes stale projects and excludes archived projects", async () => {
    collected = [
      { ...makeProject("D:/Old"), recencyBucket: "stale" },
      makeProject("D:/Archived"),
      makeProject("D:/Current"),
    ];
    store.archive("D:/Archived", 1234);
    const seen: string[] = [];
    const d: ServerDeps = {
      config: cfg,
      store,
      collect: async () => collected,
      synthesize: async (project) => {
        seen.push(project.canonicalPath);
        return freshOutcome();
      },
    };

    const res = await createApp(d).request("/api/synthesize-all", { method: "POST" });
    await readNdjson(res);

    expect(res.status).toBe(200);
    expect(seen).toEqual(["D:/Old", "D:/Current"]);
  });

  it("POST /api/synthesize-all continues after a project fails and reports final totals", async () => {
    const seen: string[] = [];
    const d: ServerDeps = {
      config: cfg,
      store,
      collect: async () => collected,
      synthesize: async (project) => {
        seen.push(project.canonicalPath);
        return project.canonicalPath === "D:/Foo"
          ? { ok: false, error: "provider unavailable" }
          : { ...freshOutcome(), fromCache: true };
      },
    };

    const res = await createApp(d).request("/api/synthesize-all", { method: "POST" });
    const events = await readNdjson(res);

    expect(seen).toEqual(["D:/Foo", "D:/Bar"]);
    expect(events.at(-1)).toMatchObject({
      type: "complete",
      total: 2,
      cached: 1,
      fresh: 0,
      failed: 1,
    });
  });

  it("POST /api/synthesize-all runs at most one project synthesis at a time", async () => {
    let active = 0;
    let maxActive = 0;
    const d: ServerDeps = {
      config: cfg,
      store,
      collect: async () => collected,
      synthesize: async () => {
        active++;
        maxActive = Math.max(maxActive, active);
        await Promise.resolve();
        active--;
        return freshOutcome();
      },
    };

    const response = await createApp(d).request("/api/synthesize-all", { method: "POST" });
    await readNdjson(response);

    expect(maxActive).toBe(1);
  });

  it("GET /api/activity returns the merged cross-project timeline, newest-first", async () => {
    collected = [
      {
        ...makeProject("D:/Foo"),
        signalsBySource: {
          "claude-code": { source: "claude-code", canonicalPath: "D:/Foo", lastActiveMs: 1.7e12, lastActionOneLiner: "CC: edit foo" },
        },
      },
      {
        ...makeProject("D:/Bar"),
        git: {
          branch: "main",
          headSha: "s",
          headCommit: { subject: "feat: bar", author: "a", dateMs: 1.7e12 + 1000 },
          dirtyFileCount: 0,
          aheadBehind: { ahead: 0, behind: 0, hasUpstream: true },
        },
      },
    ];
    const res = await createApp(deps()).request("/api/activity");
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.items.map((i: any) => [i.project, i.source])).toEqual([
      ["Bar", "git"], // 1.7e12 + 1000 (newer)
      ["Foo", "claude-code"], // 1.7e12
    ]);
  });

  it("GET /api/activity is empty when no project has actionable signals", async () => {
    // default fixtures have empty signalsBySource + no git -> no items
    const res = await createApp(deps()).request("/api/activity");
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.items).toEqual([]);
  });

  it("GET /api/activity applies source and project filters", async () => {
    const now = Date.now();
    collected = [
      {
        ...makeProject("D:/Foo"),
        signalsBySource: {
          codex: { source: "codex", canonicalPath: "D:/Foo", lastActiveMs: now, lastActionOneLiner: "foo" },
        },
      },
      {
        ...makeProject("D:/Bar"),
        signalsBySource: {
          git: { source: "git", canonicalPath: "D:/Bar", lastActiveMs: now, lastActionOneLiner: "bar" },
        },
      },
    ];
    const res = await createApp(deps()).request("/api/activity?sources=codex&project=Foo");
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.items.map((item: any) => [item.project, item.source])).toEqual([["Foo", "codex"]]);
  });

  it("GET /api/projects excludes archived projects by default", async () => {
    store.archive("D:/Foo", 1234);
    const res = await createApp(deps()).request("/api/projects");
    const body = (await res.json()) as any;
    expect(body.projects.map((p: any) => p.canonicalPath)).toEqual(["D:/Bar"]);
  });

  it("GET /api/projects?includeArchived=true keeps them with archivedAtMs", async () => {
    store.archive("D:/Foo", 1234);
    const res = await createApp(deps()).request("/api/projects?includeArchived=true");
    const body = (await res.json()) as any;
    const foo = body.projects.find((p: any) => p.canonicalPath === "D:/Foo");
    expect(foo).toBeTruthy();
    expect(foo.archivedAtMs).toBe(1234);
  });

  it("POST then DELETE /api/projects/:enc/archive archives and restores", async () => {
    store.setFocusPreferences({
      pinnedPaths: ["D:/Foo"],
      dismissedPaths: [],
      localDate: "2026-07-28",
    });
    const archiveRes = await createApp(deps()).request(`/api/projects/${enc("D:/Foo")}/archive`, {
      method: "POST",
    });
    expect(archiveRes.status).toBe(200);
    expect(store.allArchived().has("d:/foo")).toBe(true);
    expect(store.getFocusPreferences("2026-07-28").pinnedPaths).toEqual([]);

    const listRes = await createApp(deps()).request("/api/projects");
    const listBody = (await listRes.json()) as any;
    expect(listBody.projects.map((p: any) => p.canonicalPath)).toEqual(["D:/Bar"]);

    const restoreRes = await createApp(deps()).request(`/api/projects/${enc("D:/Foo")}/archive`, {
      method: "DELETE",
    });
    expect(restoreRes.status).toBe(200);
    expect(store.allArchived().has("d:/foo")).toBe(false);
  });

  it("GET /api/activity hides archived projects", async () => {
    collected = [
      {
        ...makeProject("D:/Foo"),
        signalsBySource: {
          "claude-code": { source: "claude-code", canonicalPath: "D:/Foo", lastActiveMs: 1.7e12, lastActionOneLiner: "hi" },
        },
      },
    ];
    store.archive("D:/Foo", 1234);
    const res = await createApp(deps()).request("/api/activity");
    const body = (await res.json()) as any;
    expect(body.items).toEqual([]); // Foo would normally appear, but it's archived
  });
});
