/**
 * The request settings file, model-request-options.json: what each provider publishes about how to call each model
 * (the sampling values it recommends, and the thinking levels its API takes, least thinking first), one entry per exact
 * provider and model id. Weehzi sends these with every request to the model and offers exactly these thinking levels
 * (packages/shared/src/model-request-options.ts in Weehzi).
 *
 * It is a file of its own, like model-profiles.json: Weehzi refuses a whole file when one entry has a field it does not
 * know, so new facts never go into a file an installed Weehzi already reads.
 *
 * Every rule here matches Weehzi's own check, so the job writes nothing that Weehzi would refuse.
 */
export const REQUEST_OPTIONS_SCHEMA_VERSION = 1;
/** The sampling settings a provider may publish for a model (the OpenAI-style request fields). */
export const SAMPLING_FIELDS = ["temperature", "top_p", "top_k", "min_p", "presence_penalty", "frequency_penalty", "repetition_penalty"];
/**
 * The request fields a level may go in: NVIDIA's top-level `reasoning_effort`, OpenRouter's `reasoning.effort` (a dot is one
 * level of nesting). Weehzi allows only these (MODEL_REQUEST_EFFORT_FIELDS), so the file never steers another field.
 */
export const EFFORT_FIELDS = ["reasoning_effort", "reasoning.effort"];
export const LEVEL_NAME = /^[a-z][a-z0-9_-]*$/;
export const MAX_LEVELS = 12;
export const MAX_LEVEL_LENGTH = 40;
const TOP_KEYS = ["schemaVersion", "generatedAt", "entries"];
const ENTRY_KEYS = ["provider", "modelId", "options", "provenance"];
const OPTION_KEYS = ["sampling", "reasoningEffort"];
const EFFORT_KEYS = ["field", "values", "default"];
const PROVIDER_ID = /^[a-z0-9][a-z0-9._-]*$/;
export const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/+@-]*$/;

const isText = (value, max) => typeof value === "string" && value.length > 0 && value.length <= max && value.trim() === value;

function checkOptions(options, at, errors) {
  if (!options || typeof options !== "object" || Array.isArray(options)) return errors.push(`${at} must be an object`);
  for (const key of Object.keys(options)) if (!OPTION_KEYS.includes(key)) errors.push(`${at} has unknown field "${key}"`);
  if (Object.keys(options).length === 0) errors.push(`${at} must state at least one setting`);
  if (options.sampling !== undefined) {
    const sampling = options.sampling;
    if (!sampling || typeof sampling !== "object" || Array.isArray(sampling) || Object.keys(sampling).length === 0) errors.push(`${at}.sampling must be an object with at least one value`);
    else for (const [key, value] of Object.entries(sampling)) {
      if (!SAMPLING_FIELDS.includes(key)) errors.push(`${at}.sampling has unknown field "${key}"`);
      if (typeof value !== "number" || !Number.isFinite(value)) errors.push(`${at}.sampling.${key} must be a number`);
    }
  }
  if (options.reasoningEffort !== undefined) {
    const effort = options.reasoningEffort;
    if (!effort || typeof effort !== "object" || Array.isArray(effort)) return errors.push(`${at}.reasoningEffort must be an object`);
    for (const key of Object.keys(effort)) if (!EFFORT_KEYS.includes(key)) errors.push(`${at}.reasoningEffort has unknown field "${key}"`);
    if (!EFFORT_FIELDS.includes(effort.field)) errors.push(`${at}.reasoningEffort.field must be one of ${EFFORT_FIELDS.join(", ")}`);
    const values = effort.values;
    if (!Array.isArray(values) || values.length === 0 || values.length > MAX_LEVELS || !values.every((value) => isText(value, MAX_LEVEL_LENGTH) && LEVEL_NAME.test(value)) || new Set(values).size !== values.length) {
      errors.push(`${at}.reasoningEffort.values must be a short list of distinct level names`);
    } else if (effort.default !== undefined && !values.includes(effort.default)) {
      errors.push(`${at}.reasoningEffort.default must be one of its values`);
    }
  }
  return undefined;
}

/** Every rule the file breaks, as plain sentences; an empty list means Weehzi accepts it. */
export function checkRequestOptions(document) {
  const errors = [];
  if (!document || typeof document !== "object" || Array.isArray(document)) return ["the file must be an object"];
  for (const key of Object.keys(document)) if (!TOP_KEYS.includes(key)) errors.push(`unknown top-level field "${key}"`);
  if (document.schemaVersion !== REQUEST_OPTIONS_SCHEMA_VERSION) errors.push(`schemaVersion must be ${REQUEST_OPTIONS_SCHEMA_VERSION}`);
  if (!isText(document.generatedAt, 64) || !Number.isFinite(Date.parse(document.generatedAt))) errors.push("generatedAt must be a timestamp");
  if (!Array.isArray(document.entries)) return [...errors, "entries must be a list"];
  const seen = new Set();
  document.entries.forEach((entry, index) => {
    const at = `entries[${index}]`;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return errors.push(`${at} must be an object`);
    for (const key of Object.keys(entry)) if (!ENTRY_KEYS.includes(key)) errors.push(`${at} has unknown field "${key}"`);
    if (!isText(entry.provider, 128) || !PROVIDER_ID.test(entry.provider)) errors.push(`${at}.provider is not a valid provider id`);
    if (!isText(entry.modelId, 256) || !MODEL_ID.test(entry.modelId)) errors.push(`${at}.modelId is not a valid model id`);
    checkOptions(entry.options, `${at}.options`, errors);
    const provenance = entry.provenance;
    if (!provenance || typeof provenance !== "object" || Object.keys(provenance).some((key) => key !== "source" && key !== "readAt") || !isText(provenance.source, 2048) || !isText(provenance.readAt, 64) || !Number.isFinite(Date.parse(provenance.readAt))) {
      errors.push(`${at}.provenance must be { source, readAt }`);
    }
    const key = `${entry.provider}\u0000${entry.modelId}`;
    if (seen.has(key)) errors.push(`${at} repeats ${entry.provider} ${entry.modelId}`);
    seen.add(key);
  });
  return errors;
}

/**
 * The new entries for one provider. A model whose page states settings gets them now; its `readAt` changes only when
 * they changed. A model whose page failed, or now states nothing, keeps its old entry, so a change to the provider's site
 * never wipes settings. A model that left the provider's list is removed.
 */
export function mergeProviderRequestOptions(oldEntries, provider, readings, listedIds, now) {
  const old = new Map(oldEntries.filter((entry) => entry.provider === provider).map((entry) => [entry.modelId, entry]));
  const next = [];
  const report = { updated: [], unchanged: [], kept: [], none: [], removed: [] };
  for (const modelId of listedIds) {
    const reading = readings.get(modelId);
    const previous = old.get(modelId);
    if (reading?.kind === "options") {
      if (previous && JSON.stringify(previous.options) === JSON.stringify(reading.options) && previous.provenance.source === reading.source) {
        next.push(previous);
        report.unchanged.push(modelId);
      } else {
        next.push({ provider, modelId, options: reading.options, provenance: { source: reading.source, readAt: now } });
        report.updated.push(modelId);
      }
    } else if (previous) {
      next.push(previous);
      report.kept.push({ modelId, reason: reading?.kind === "none" ? "the page states no request settings now" : reading?.reason ?? "not read" });
    } else if (reading?.kind === "none") {
      report.none.push(modelId);
    }
  }
  const nextIds = new Set(next.map((entry) => entry.modelId));
  for (const modelId of old.keys()) if (!nextIds.has(modelId)) report.removed.push(modelId);
  return { entries: next, report };
}
