/**
 * The request settings NVIDIA publishes for one model, read from the API description its build.nvidia.com page carries.
 *
 * The page answers the `RSC: 1` request with data rows (see ../nvidia-build-catalog.mjs). One of them holds the page's
 * OpenAPI description of the model's endpoint (`openAPISpec` or `openApiSpec`). Two parts of `/chat/completions` matter:
 *   - `post["x-nvai-meta"].examples[].requestJson`: the example requests NVIDIA shows for this model. A sampling value
 *     (temperature, top_p, ...) that every example sends, with the same value, is NVIDIA's recommendation for the model;
 *   - the request schema's `reasoning_effort` property: the thinking levels NVIDIA's API takes for the model (`enum`)
 *     and the level it uses when none is sent (`default`).
 *
 * Only what the page states for exactly this model is kept; nothing is guessed. A page without this description gives
 * no entry.
 */
import { nvidiaModelPageUrl, readPageRows } from "../nvidia-build-catalog.mjs";
import { SAMPLING_FIELDS } from "./request-options.mjs";

const DATA_ROWS = "text/x-component";
/**
 * The chat endpoint, however the description spells its path: "/chat/completions" on most pages, "/v1/chat/completions" on
 * partner pages (mistralai/mistral-large-4-1t-a52b and stepfun-ai/step-5-preview, read 2026-12-13, were missed before).
 */
const CHAT_PATH_END = "/chat/completions";

function chatPathOf(spec) {
  return Object.keys(spec?.paths ?? {}).find((path) => path.endsWith(CHAT_PATH_END) && spec.paths[path]?.post);
}
/** The request field NVIDIA's API describes for a model's thinking level. */
export const EFFORT_FIELD = "reasoning_effort";

function walk(value, visit) {
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const item of value) walk(item, visit);
    return;
  }
  visit(value);
  for (const child of Object.values(value)) walk(child, visit);
}

function chatSpecFor(values, modelId) {
  let found;
  for (const value of values) {
    walk(value, (node) => {
      const spec = node.openAPISpec ?? node.openApiSpec;
      if (!found && chatPathOf(spec)) found = spec;
    });
  }
  if (!found) return undefined;
  const schema = requestSchema(found);
  const model = schema?.properties?.model?.default;
  // The page describes exactly this model: its request schema names it, or, without one, its examples do.
  if (model !== undefined && model !== modelId) return undefined;
  return found;
}

function resolve(spec, schema) {
  const ref = schema?.$ref;
  if (typeof ref !== "string" || !ref.startsWith("#/")) return schema;
  return ref.slice(2).split("/").reduce((node, key) => node?.[key], spec);
}

function requestSchema(spec) {
  const post = spec.paths[chatPathOf(spec)].post;
  return resolve(spec, post.requestBody?.content?.["application/json"]?.schema);
}

function examplesFor(spec, modelId) {
  const examples = spec.paths[chatPathOf(spec)].post["x-nvai-meta"]?.examples;
  if (!Array.isArray(examples)) return [];
  const bodies = [];
  for (const example of examples) {
    try {
      const body = JSON.parse(example?.requestJson);
      if (body && typeof body === "object" && body.model === modelId) bodies.push(body);
    } catch {
      // An example that is not JSON states nothing.
    }
  }
  return bodies;
}

function sharedSampling(bodies) {
  if (bodies.length === 0) return undefined;
  const sampling = {};
  for (const field of SAMPLING_FIELDS) {
    const values = bodies.map((body) => body[field]);
    if (values.every((value) => typeof value === "number" && Number.isFinite(value) && value === values[0])) sampling[field] = values[0];
  }
  return Object.keys(sampling).length > 0 ? sampling : undefined;
}

function effortOf(spec) {
  const property = resolve(spec, requestSchema(spec)?.properties?.[EFFORT_FIELD]);
  const values = property?.enum;
  if (!Array.isArray(values) || values.length === 0 || !values.every((value) => typeof value === "string" && /^[a-z][a-z0-9_-]*$/.test(value))) return undefined;
  const unique = [...new Set(values)];
  const effort = { field: EFFORT_FIELD, values: unique };
  if (typeof property.default === "string" && unique.includes(property.default)) effort.default = property.default;
  return effort;
}

const HUGGING_FACE_REPO_LINK = /https?:\/\/huggingface\.co\/([A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*)/g;

/**
 * The Hugging Face repositories ("org/name") the page links to, as written: the model card names where the model's maker
 * publishes it. Some are not models (datasets, collections); they match no model and are left alone by whoever reads
 * them (`effortFromSameModel`). A sentence's full stop after a link is not part of the name.
 */
export function huggingFaceLinksOf(body) {
  const { values, texts } = readPageRows(body);
  const text = [...texts, ...values.map((value) => JSON.stringify(value))].join("\n");
  const links = [...text.matchAll(HUGGING_FACE_REPO_LINK)].map((match) => match[1].replace(/\.+$/, ""));
  return [...new Set(links)];
}

/** The request settings the page states for exactly this model; an empty object when it states none. */
export function readNvidiaPageRequestOptions(body, modelId) {
  const { values } = readPageRows(body);
  const spec = chatSpecFor(values, modelId);
  if (!spec) return {};
  const options = { sampling: sharedSampling(examplesFor(spec, modelId)), reasoningEffort: effortOf(spec) };
  return Object.fromEntries(Object.entries(options).filter(([, value]) => value !== undefined));
}

/**
 * True when the page names the thinking-level field anywhere (its API description, its examples or its card). A page
 * that names it while no levels were read for the model is a page this reader does not understand yet, and the update
 * says so and fails (`update-request-options.mjs`), so a new page format shows up the same day instead of as a model
 * without its levels in Weehzi (owner, 2026-12-13: levels went missing for one model after another).
 */
export function mentionsEffortField(body) {
  const text = new TextDecoder().decode(body);
  return text.includes(EFFORT_FIELD);
}

/**
 * Reads one model's page: `{ kind: "options", source, options, huggingFaceLinks, mentionsEffort }`, `{ kind: "none",
 * source, huggingFaceLinks, mentionsEffort }` when the page states no request settings, or `{ kind: "failed", reason }`
 * when it could not be read.
 */
export async function readNvidiaRequestOptions(fetchImpl, modelId, timeoutMs) {
  const source = nvidiaModelPageUrl(modelId);
  try {
    const response = await fetchImpl(source, { headers: { RSC: "1", Accept: DATA_ROWS }, signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) return { kind: "failed", reason: `HTTP ${response.status}` };
    if (!String(response.headers.get("content-type") ?? "").toLowerCase().includes(DATA_ROWS)) return { kind: "failed", reason: "not the data rows" };
    const body = new Uint8Array(await response.arrayBuffer());
    const options = readNvidiaPageRequestOptions(body, modelId);
    const huggingFaceLinks = huggingFaceLinksOf(body);
    const mentionsEffort = mentionsEffortField(body);
    return Object.keys(options).length > 0 ? { kind: "options", source, options, huggingFaceLinks, mentionsEffort } : { kind: "none", source, huggingFaceLinks, mentionsEffort };
  } catch (error) {
    return { kind: "failed", reason: error instanceof Error ? error.message : String(error) };
  }
}
