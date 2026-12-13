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

// OpenRouter: trimmed copies of real entries of GET https://openrouter.ai/api/v1/models, read on 2026-12-13.
test("OpenRouter: levels turned least-first, its default level, and only the sampling values it states", async () => {
  const { readOpenRouterModel } = await import("./request-options/openrouter-request-options.mjs");
  const gpt = { id: "openai/gpt-5.5", default_parameters: { temperature: null, top_p: null }, reasoning: { mandatory: false, supported_efforts: ["xhigh", "high", "medium", "low", "none"], default_effort: "medium" } };
  assert.deepEqual(readOpenRouterModel(gpt), {
    kind: "options",
    source: "https://openrouter.ai/api/v1/models",
    options: { reasoningEffort: { field: "reasoning.effort", values: ["none", "low", "medium", "high", "xhigh"], default: "medium" } },
  });
  const deepseek = { id: "deepseek/deepseek-v3.2", default_parameters: { temperature: 1, top_p: 0.95, top_k: null }, reasoning: { mandatory: false, default_enabled: false } };
  assert.deepEqual(readOpenRouterModel(deepseek).options, { sampling: { temperature: 1, top_p: 0.95 } });
  assert.deepEqual(readOpenRouterModel({ id: "x/plain", default_parameters: {}, reasoning: { supported_efforts: null } }), { kind: "none" });
  assert.equal(readOpenRouterModel({ id: "x/odd", reasoning: { supported_efforts: ["High", "low"] } }).kind, "failed");
});

test("OpenRouter: one read of the list gives every model it can take, and skips ids the file refuses", async () => {
  const { loadOpenRouterRequestOptions } = await import("./request-options/openrouter-request-options.mjs");
  const list = { data: [
    { id: "openai/gpt-5.5", reasoning: { supported_efforts: ["high", "low"], default_effort: "high" } },
    { id: "~google/gemini-flash-latest", reasoning: { supported_efforts: ["high", "low"] } },
    { id: "meta/plain", default_parameters: {} },
  ] };
  const fakeFetch = async () => new Response(JSON.stringify(list), { status: 200 });
  const { ids, readings, skipped } = await loadOpenRouterRequestOptions(fakeFetch, 1000);
  assert.deepEqual(ids, ["openai/gpt-5.5", "meta/plain"]);
  assert.deepEqual(skipped, ["~google/gemini-flash-latest"]);
  assert.equal(readings.get("openai/gpt-5.5").kind, "options");
  assert.equal(readings.get("meta/plain").kind, "none");
  await assert.rejects(loadOpenRouterRequestOptions(async () => new Response("{}", { status: 200 }), 1000), /no data array/);
});

test("the file takes a level in NVIDIA's or OpenRouter's field and refuses any other", () => {
  const entry = (field) => ({ provider: "openrouter", modelId: "openai/gpt-5.5", options: { reasoningEffort: { field, values: ["low", "high"] } }, provenance: { source: "https://openrouter.ai/api/v1/models", readAt: "2026-12-13T10:00:00.000Z" } });
  const file = (field) => ({ schemaVersion: 1, generatedAt: "2026-12-13T10:00:00.000Z", entries: [entry(field)] });
  assert.deepEqual(checkRequestOptions(file("reasoning.effort")), []);
  assert.deepEqual(checkRequestOptions(file("reasoning_effort")), []);
  assert.equal(checkRequestOptions(file("max_tokens")).length, 1);
});

// Found 2026-12-13: NVIDIA's API description for minimaxai/minimax-m3.1-flash lists no `reasoning_effort`, while its card
// names five levels and NVIDIA's API takes them; OpenRouter lists the same model's levels under the same Hugging Face
// repository the NVIDIA page links to.
test("NVIDIA: the Hugging Face repositories a page links to, read from its model card text", async () => {
  const { huggingFaceLinksOf } = await import("./request-options/nvidia-request-options.mjs");
  const card = "Weights: [MiniMax-M3.1-Flash](https://huggingface.co/MiniMaxAI/MiniMax-M3.1-Flash). Data: https://huggingface.co/datasets/org/set.";
  const cardBytes = new TextEncoder().encode(card);
  const body = new TextEncoder().encode(`0:["$","div",null,{}]\n7:T${cardBytes.length.toString(16)},${card}`);
  assert.deepEqual(huggingFaceLinksOf(body), ["MiniMaxAI/MiniMax-M3.1-Flash", "datasets/org"]);
});

test("the same model's levels come from OpenRouter only for exactly one linked model, and only when its entries agree", async () => {
  const { effortFromSameModel, loadOpenRouterRequestOptions } = await import("./request-options/openrouter-request-options.mjs");
  const five = ["max", "xhigh", "high", "medium", "low"];
  const list = { data: [
    { id: "minimax/minimax-m3.1-flash", hugging_face_id: "MiniMaxAI/MiniMax-M3.1-Flash", reasoning: { supported_efforts: five, default_effort: "max" } },
    { id: "minimax/minimax-m3.1-flash:batch", hugging_face_id: "MiniMaxAI/MiniMax-M3.1-Flash", reasoning: { supported_efforts: five, default_effort: "max" } },
    { id: "a/one", hugging_face_id: "org/one", reasoning: { supported_efforts: ["high", "low"] } },
    { id: "a/one-other", hugging_face_id: "org/one", reasoning: { supported_efforts: ["high", "none"] } },
    { id: "b/two", hugging_face_id: "org/two", reasoning: { supported_efforts: ["high", "low"] } },
    { id: "c/off-or-high", hugging_face_id: "org/off-or-high", reasoning: { supported_efforts: ["high", "none"], default_effort: "high" } },
    { id: "d/three", hugging_face_id: "org/three", reasoning: { supported_efforts: ["high", "low", "none"], default_effort: "none" } },
  ] };
  const fakeFetch = async () => new Response(JSON.stringify(list), { status: 200 });
  const { effortsByRepo } = await loadOpenRouterRequestOptions(fakeFetch, 1000);
  assert.deepEqual(effortFromSameModel(["MiniMaxAI/MiniMax-M3.1-Flash", "datasets/org"], effortsByRepo, "reasoning_effort"), {
    effort: { field: "reasoning_effort", values: ["low", "medium", "high", "xhigh", "max"], default: "max" },
    repo: "minimaxai/minimax-m3.1-flash",
  });
  assert.equal(effortFromSameModel(["org/one"], effortsByRepo, "reasoning_effort"), undefined, "OpenRouter's entries for it disagree");
  assert.equal(effortFromSameModel(["org/two", "MiniMaxAI/MiniMax-M3.1-Flash"], effortsByRepo, "reasoning_effort"), undefined, "two linked models: which one the page is about is not known");
  assert.equal(effortFromSameModel(["org/off-or-high"], effortsByRepo, "reasoning_effort"), undefined, "OpenRouter's off position is not a level; one level left is no choice");
  assert.deepEqual(effortFromSameModel(["org/three"], effortsByRepo, "reasoning_effort").effort, { field: "reasoning_effort", values: ["low", "high"] }, "an off default is no level to preselect");
  assert.equal(effortFromSameModel(["org/unlisted"], effortsByRepo, "reasoning_effort"), undefined);
  assert.equal(effortFromSameModel([], effortsByRepo, "reasoning_effort"), undefined);
});

// Found 2026-12-13: partner pages (mistralai/mistral-large-4-1t-a52b) describe the endpoint as /v1/chat/completions, and
// the reader looked only for /chat/completions, so the model's levels and sampling were never read.
test("NVIDIA: the levels of a partner page whose endpoint path starts with /v1", () => {
  const mistral = "mistralai/mistral-large-4-1t-a52b";
  const spec = {
    paths: { "/v1/chat/completions": { post: { requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/Req" } } } } } } },
    components: { schemas: { Req: { properties: { model: { type: "string", default: mistral }, reasoning_effort: { type: "string", enum: ["low", "medium", "high"], default: "high" } } } } },
  };
  assert.deepEqual(readNvidiaPageRequestOptions(page(spec), mistral), {
    reasoningEffort: { field: "reasoning_effort", values: ["low", "medium", "high"], default: "high" },
  });
});

test("NVIDIA: a page that names the thinking-level field is noticed, so missed levels can fail the update", async () => {
  const { mentionsEffortField } = await import("./request-options/nvidia-request-options.mjs");
  const card = "Set `reasoning_effort` in the chat template: low, medium, high.";
  const cardBytes = new TextEncoder().encode(card);
  assert.equal(mentionsEffortField(new TextEncoder().encode(`7:T${cardBytes.length.toString(16)},${card}`)), true);
  assert.equal(mentionsEffortField(new TextEncoder().encode('0:["$","div",null,{}]\n')), false);
});
