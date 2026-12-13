/**
 * The request settings OpenRouter publishes for each model, read from its public model list (GET /api/v1/models, no key).
 *
 * Each model in the list may carry (https://openrouter.ai/docs/use-cases/reasoning-tokens, "reasoning" object):
 *   - `reasoning.supported_efforts`: the effort levels the model accepts, "returned in descending effort order (highest
 *     first)"; omitted when the model has no effort selection, null when it takes every gateway value (then no list is
 *     published for the model, so none is kept);
 *   - `reasoning.default_effort`: the level used when the request names none; it "maps to `reasoning.effort` in chat
 *     requests", which is the field Weehzi sends the level in;
 *   - `default_parameters`: the model's default sampling values; null means "not stated".
 * Levels are stored least thinking first, as in every other entry of the file. A model whose list breaks the file's
 * rules (an unknown word, too many levels) is skipped rather than allowed to make Weehzi refuse the whole file, and so is
 * an id the file does not take (OpenRouter's "~" aliases such as `~google/gemini-hydrogen-latest`, which point at
 * whichever model is newest).
 */
import { EFFORT_FIELDS, LEVEL_NAME, MAX_LEVELS, MAX_LEVEL_LENGTH, MODEL_ID, SAMPLING_FIELDS } from "./request-options.mjs";

export const OPENROUTER_MODELS_URL = "https://openrouter.ai/api/v1/models";
/** OpenRouter's chat requests take the level in `reasoning.effort`. */
const EFFORT_FIELD = "reasoning.effort";
if (!EFFORT_FIELDS.includes(EFFORT_FIELD)) throw new Error(`${EFFORT_FIELD} is not a field the file allows`);

function samplingOf(model) {
  const sampling = {};
  const defaults = model.default_parameters;
  if (!defaults || typeof defaults !== "object") return undefined;
  for (const field of SAMPLING_FIELDS) {
    const value = defaults[field];
    if (typeof value === "number" && Number.isFinite(value)) sampling[field] = value;
  }
  return Object.keys(sampling).length > 0 ? sampling : undefined;
}

function effortOf(model) {
  const efforts = model.reasoning?.supported_efforts;
  if (!Array.isArray(efforts) || efforts.length === 0) return { effort: undefined };
  const values = [...efforts].reverse();
  const valid = values.length <= MAX_LEVELS && values.every((value) => typeof value === "string" && value.length <= MAX_LEVEL_LENGTH && LEVEL_NAME.test(value)) && new Set(values).size === values.length;
  if (!valid) return { effort: undefined, problem: `its levels ${JSON.stringify(efforts)} break the file's rules` };
  const effort = { field: EFFORT_FIELD, values };
  const preset = model.reasoning?.default_effort;
  if (typeof preset === "string" && values.includes(preset)) effort.default = preset;
  return { effort };
}

/** What OpenRouter states for one model of its list: `{ kind: "options", options, source }`, `none` or `failed`. */
export function readOpenRouterModel(model) {
  const sampling = samplingOf(model);
  const { effort, problem } = effortOf(model);
  if (problem) return { kind: "failed", reason: problem };
  const options = {};
  if (sampling) options.sampling = sampling;
  if (effort) options.reasoningEffort = effort;
  if (Object.keys(options).length === 0) return { kind: "none" };
  return { kind: "options", options, source: OPENROUTER_MODELS_URL };
}

/**
 * Every model OpenRouter lists and what it states for each, from one read of the list. `effortsByRepo` holds, by the
 * model's Hugging Face repository (`hugging_face_id`, lower case), the levels of every entry that publishes some, so
 * another provider's page that links the same repository can name the same model (`effortFromSameModel`).
 */
export async function loadOpenRouterRequestOptions(fetchImpl, timeoutMs) {
  const response = await fetchImpl(OPENROUTER_MODELS_URL, { signal: AbortSignal.timeout(timeoutMs), headers: { accept: "application/json" } });
  if (!response.ok) throw new Error(`the model list answered ${response.status}`);
  const body = await response.json();
  if (!Array.isArray(body?.data)) throw new Error("the model list has no data array; the API may have changed");
  const ids = [];
  const readings = new Map();
  const skipped = [];
  const effortsByRepo = new Map();
  for (const model of body.data) {
    if (typeof model?.id !== "string" || readings.has(model.id)) continue;
    if (!MODEL_ID.test(model.id)) {
      skipped.push(model.id);
      continue;
    }
    ids.push(model.id);
    const reading = readOpenRouterModel(model);
    readings.set(model.id, reading);
    const repo = typeof model.hugging_face_id === "string" ? model.hugging_face_id.trim().toLowerCase() : "";
    const effort = reading.kind === "options" ? reading.options.reasoningEffort : undefined;
    if (repo && effort) effortsByRepo.set(repo, [...(effortsByRepo.get(repo) ?? []), effort]);
  }
  return { ids, readings, skipped, effortsByRepo };
}

/**
 * The levels a model takes when its own provider's description lists none, from OpenRouter's list (found 2026-12-13:
 * NVIDIA's API description for minimaxai/minimax-m3.1-flash has no `reasoning_effort`, while its card names five levels
 * and NVIDIA's API takes them). The model is matched by the Hugging Face repository its page links to, never by its name:
 * exactly one linked repository may be a model OpenRouter lists with levels, and all of OpenRouter's entries for it must
 * agree. The levels go in `field`, the provider's own request field. Returns `{ effort, repo }` or undefined.
 */
export function effortFromSameModel(links, effortsByRepo, field) {
  if (!Array.isArray(links) || !effortsByRepo) return undefined;
  const matches = new Map();
  for (const link of links) {
    const repo = link.toLowerCase();
    const efforts = effortsByRepo.get(repo);
    if (efforts) matches.set(repo, efforts);
  }
  if (matches.size !== 1) return undefined;
  const [[repo, efforts]] = [...matches];
  const shape = (effort) => JSON.stringify({ values: effort.values, default: effort.default ?? null });
  if (!efforts.every((effort) => shape(effort) === shape(efforts[0]))) return undefined;
  // OpenRouter's "none" "Disables reasoning entirely" (reasoning-tokens docs): its own off position, which OpenRouter
  // translates for each upstream provider. The other provider turns thinking off its own way, and may refuse the word
  // (NVIDIA answered 400 to reasoning_effort "none" for mistralai/mistral-large-4-1t-a52b, 2026-12-13). Only levels of
  // thinking are kept, and only when they still leave a choice.
  const values = efforts[0].values.filter((value) => value !== OPENROUTER_OFF);
  if (values.length < LEVELS_FOR_A_CHOICE) return undefined;
  const effort = { field, values };
  if (efforts[0].default !== undefined && values.includes(efforts[0].default)) effort.default = efforts[0].default;
  return { effort, repo };
}

/** OpenRouter's effort word for no reasoning at all. */
const OPENROUTER_OFF = "none";
/** One level alone is no choice to offer. */
const LEVELS_FOR_A_CHOICE = 2;
