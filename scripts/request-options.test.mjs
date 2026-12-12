// Tests for the request settings reader and the request settings file check. Run with: node --test scripts/request-options.test.mjs
// The page below is a trimmed copy of build.nvidia.com's real format for nvidia/nemotron-3-ultra-550b-a55b, read on 2026-12-12.
import assert from "node:assert/strict";
import test from "node:test";
import { readNvidiaPageRequestOptions } from "./request-options/nvidia-request-options.mjs";
import { checkRequestOptions, mergeProviderRequestOptions } from "./request-options/request-options.mjs";

const MODEL = "nvidia/nemotron-3-ultra-550b-a55b";

function example(kwargs, extra = {}) {
  return { name: "an example", requestJson: JSON.stringify({ model: MODEL, messages: [{ role: "user", content: "hi" }], temperature: 1.0, top_p: 0.95, max_tokens: 8192, seed: 42, stream: true, chat_template_kwargs: kwargs, ...extra }) };
}

function page(spec) {
  const rows = [`0:${JSON.stringify(["$", "div", null, { children: "page" }])}`, `5:${JSON.stringify(["$", "section", null, { spec: { openAPISpec: spec } }])}`];
  return new TextEncoder().encode(`${rows.join("\n")}\n`);
}

function ultraSpec(examples) {
  return {
    paths: { "/chat/completions": { post: { requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/ChatRequest" } } } }, "x-nvai-meta": { examples } } } },
    components: { schemas: { ChatRequest: { properties: { model: { type: "string", default: MODEL }, temperature: { type: "number", default: 1 }, reasoning_effort: { enum: ["none", "medium", "high"], default: "high" } } } } },
  };
}

test("NVIDIA: the sampling every example sends and the thinking levels the API takes, for exactly this model", () => {
  const body = page(ultraSpec([example({ enable_thinking: false }), example({ enable_thinking: true }), example({ enable_thinking: true, medium_effort: true })]));
  assert.deepEqual(readNvidiaPageRequestOptions(body, MODEL), {
    sampling: { temperature: 1, top_p: 0.95 },
    reasoningEffort: { field: "reasoning_effort", values: ["none", "medium", "high"], default: "high" },
  });
});

test("NVIDIA: a value the examples disagree on is no recommendation, and a page about another model states nothing", () => {
  const body = page(ultraSpec([example({ enable_thinking: true }), example({ enable_thinking: true }, { temperature: 0.6 })]));
  assert.deepEqual(readNvidiaPageRequestOptions(body, MODEL).sampling, { top_p: 0.95 });
  assert.deepEqual(readNvidiaPageRequestOptions(body, "nvidia/another-model"), {});
  assert.deepEqual(readNvidiaPageRequestOptions(new TextEncoder().encode('0:["$","div",null,{}]\n'), MODEL), {});
});

test("the file check refuses anything Weehzi would refuse", () => {
  const entry = { provider: "nvidia", modelId: MODEL, options: { sampling: { temperature: 1 } }, provenance: { source: "https://build.nvidia.com/x", readAt: "2026-12-12T00:00:00.000Z" } };
  const file = (entries) => ({ schemaVersion: 1, generatedAt: "2026-12-12T00:00:00.000Z", entries });
  assert.deepEqual(checkRequestOptions(file([entry])), []);
  assert.notDeepEqual(checkRequestOptions(file([{ ...entry, options: { sampling: { seed: 42 } } }])), []);
  assert.notDeepEqual(checkRequestOptions(file([{ ...entry, options: { reasoningEffort: { field: "reasoning_effort", values: ["none", "high"], default: "medium" } } }])), []);
  assert.notDeepEqual(checkRequestOptions(file([{ ...entry, options: {} }])), []);
  assert.notDeepEqual(checkRequestOptions(file([entry, entry])), []);
  assert.notDeepEqual(checkRequestOptions({ ...file([entry]), extra: 1 }), []);
});

test("merge: a page that fails or stops stating settings keeps the old entry; a model that left the list is removed", () => {
  const old = [
    { provider: "nvidia", modelId: "a", options: { sampling: { temperature: 1 } }, provenance: { source: "https://build.nvidia.com/a", readAt: "2026-12-01T00:00:00.000Z" } },
    { provider: "nvidia", modelId: "b", options: { sampling: { temperature: 1 } }, provenance: { source: "https://build.nvidia.com/b", readAt: "2026-12-01T00:00:00.000Z" } },
    { provider: "nvidia", modelId: "gone", options: { sampling: { temperature: 1 } }, provenance: { source: "https://build.nvidia.com/gone", readAt: "2026-12-01T00:00:00.000Z" } },
  ];
  const readings = new Map([
    ["a", { kind: "options", source: "https://build.nvidia.com/a", options: { sampling: { temperature: 1 } } }],
    ["b", { kind: "none", source: "https://build.nvidia.com/b" }],
    ["c", { kind: "options", source: "https://build.nvidia.com/c", options: { sampling: { top_p: 0.7 } } }],
    ["d", { kind: "failed", reason: "HTTP 500" }],
  ]);
  const { entries, report } = mergeProviderRequestOptions(old, "nvidia", readings, ["a", "b", "c", "d"], "2026-12-12T00:00:00.000Z");
  assert.deepEqual(entries.map((entry) => entry.modelId), ["a", "b", "c"]);
  assert.equal(entries[0].provenance.readAt, "2026-12-01T00:00:00.000Z", "unchanged settings keep their date");
  assert.equal(entries[2].provenance.readAt, "2026-12-12T00:00:00.000Z");
  assert.deepEqual(report.removed, ["gone"]);
  assert.deepEqual(report.kept.map((item) => item.modelId), ["b"]);
});
