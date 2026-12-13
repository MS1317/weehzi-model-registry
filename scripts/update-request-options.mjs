#!/usr/bin/env node
/**
 * Updates model-request-options.json with the request settings each provider publishes for each model (see
 * scripts/request-options/): NVIDIA on each model's build.nvidia.com page, OpenRouter in its model list. Run by
 * .github/workflows/update-registry.yml with the other files, or by hand:
 *   node scripts/update-request-options.mjs            read every page and write the file when something changed
 *   node scripts/update-request-options.mjs --dry-run  read and report, write nothing
 *
 * It needs no key: the pages and the list are public. When a provider's list cannot be read, that provider's entries stay
 * as they are and the run ends with a failure so it shows as red.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { listNvidiaModels } from "./nvidia-build-catalog.mjs";
import { EFFORT_FIELD as NVIDIA_EFFORT_FIELD, readNvidiaRequestOptions } from "./request-options/nvidia-request-options.mjs";
import { effortFromSameModel, loadOpenRouterRequestOptions, OPENROUTER_MODELS_URL } from "./request-options/openrouter-request-options.mjs";
import { checkRequestOptions, mergeProviderRequestOptions, REQUEST_OPTIONS_SCHEMA_VERSION } from "./request-options/request-options.mjs";

const FILE = path.join(path.dirname(path.dirname(fileURLToPath(import.meta.url))), "model-request-options.json");
const REQUEST_TIMEOUT_MS = 30_000;
const PAGES_AT_ONCE = 4;
/** How many updated models a run prints in full; OpenRouter alone can update hundreds at once. */
const SHOWN_UPDATES = 25;

/** NVIDIA's settings are on each model's own page: list the models, then read the pages a few at a time. */
async function loadNvidiaRequestOptions(fetchImpl, timeoutMs) {
  const ids = await listNvidiaModels(fetchImpl, timeoutMs);
  if (ids.length === 0) return { ids, readings: new Map() };
  return { ids, readings: await readAll(readNvidiaRequestOptions, ids) };
}

/**
 * The provider ids are Weehzi's own provider ids (packages/ai-providers/src/providers.config.ts). `load` gives every model
 * the provider lists and what it states for each.
 */
const PROVIDERS = [
  { id: "nvidia", name: "NVIDIA", load: loadNvidiaRequestOptions },
  { id: "openrouter", name: "OpenRouter", load: loadOpenRouterRequestOptions },
];

async function readAll(read, ids) {
  const readings = new Map();
  let next = 0;
  async function worker() {
    while (next < ids.length) {
      const id = ids[next++];
      readings.set(id, await read(fetch, id, REQUEST_TIMEOUT_MS));
    }
  }
  await Promise.all(Array.from({ length: Math.min(PAGES_AT_ONCE, ids.length) }, worker));
  return readings;
}

/**
 * NVIDIA models whose page lists no levels get the levels OpenRouter publishes for the same model, matched by the Hugging
 * Face repository the page links to (`effortFromSameModel`), sent in NVIDIA's own field. When OpenRouter's list could not
 * be read this run, a model keeps the levels it got that way before, so they do not come and go with OpenRouter's site.
 */
function addLevelsFromSameModel(nvidia, openRouter, oldEntries) {
  if (!nvidia || nvidia.error) return [];
  const previous = new Map(oldEntries.filter((entry) => entry.provider === "nvidia").map((entry) => [entry.modelId, entry]));
  const added = [];
  for (const [modelId, reading] of nvidia.readings) {
    if (reading.kind !== "options" && reading.kind !== "none") continue;
    if (reading.options?.reasoningEffort) continue;
    let effort;
    let source;
    const found = openRouter && !openRouter.error ? effortFromSameModel(reading.huggingFaceLinks, openRouter.effortsByRepo, NVIDIA_EFFORT_FIELD) : undefined;
    if (found) {
      effort = found.effort;
      source = `${reading.source} (levels: ${OPENROUTER_MODELS_URL}, huggingface.co/${found.repo})`;
    } else if (openRouter?.error) {
      const before = previous.get(modelId);
      if (before?.options.reasoningEffort && before.provenance.source.includes(OPENROUTER_MODELS_URL)) {
        effort = before.options.reasoningEffort;
        source = before.provenance.source;
      }
    }
    if (!effort) continue;
    nvidia.readings.set(modelId, { kind: "options", source, options: { ...(reading.options ?? {}), reasoningEffort: effort }, huggingFaceLinks: reading.huggingFaceLinks, mentionsEffort: reading.mentionsEffort });
    added.push(modelId);
  }
  return added;
}

/** NVIDIA models whose page names the thinking-level field while no levels were read for them (`mentionsEffortField`). */
function levelsNotRead(nvidia) {
  if (!nvidia || nvidia.error) return [];
  const missed = [];
  for (const [modelId, reading] of nvidia.readings) {
    if ((reading.kind === "options" || reading.kind === "none") && reading.mentionsEffort && !reading.options?.reasoningEffort) missed.push(modelId);
  }
  return missed;
}

async function main() {
  const dryRun = process.argv.includes("--dry-run");
  const current = fs.existsSync(FILE) ? JSON.parse(fs.readFileSync(FILE, "utf8")) : { schemaVersion: REQUEST_OPTIONS_SCHEMA_VERSION, generatedAt: new Date(0).toISOString(), entries: [] };
  const now = new Date().toISOString();
  let entries = current.entries;
  let failed = false;
  // Every provider is read first, so one provider's levels can fill in for the same model at another.
  const loaded = new Map();
  for (const provider of PROVIDERS) {
    try {
      loaded.set(provider.id, await provider.load(fetch, REQUEST_TIMEOUT_MS));
    } catch (error) {
      loaded.set(provider.id, { error });
    }
  }
  const withLevelsFromSameModel = addLevelsFromSameModel(loaded.get("nvidia"), loaded.get("openrouter"), current.entries);
  if (withLevelsFromSameModel.length > 0) console.log(`NVIDIA: levels from OpenRouter's list for the same model (by Hugging Face repository): ${withLevelsFromSameModel.join(", ")}`);
  const missedLevels = levelsNotRead(loaded.get("nvidia"));
  if (missedLevels.length > 0) {
    failed = true;
    console.error(`NVIDIA: these pages name ${NVIDIA_EFFORT_FIELD} but no levels were read for them; the reader does not understand their page yet: ${missedLevels.join(", ")}`);
  }
  for (const provider of PROVIDERS) {
    try {
      const result = loaded.get(provider.id);
      if (result.error) throw result.error;
      const { ids, readings, skipped = [] } = result;
      if (ids.length === 0) throw new Error("the list named no models; the site may have changed");
      const { entries: providerEntries, report } = mergeProviderRequestOptions(entries, provider.id, readings, ids, now);
      entries = [...entries.filter((entry) => entry.provider !== provider.id), ...providerEntries];
      const failedReads = [...readings.values()].filter((reading) => reading.kind === "failed").length;
      console.log(`${provider.name}: lists ${ids.length}; ${report.updated.length} updated, ${report.unchanged.length} unchanged, ${report.kept.length} kept from before, ${report.none.length} state no settings, ${failedReads} pages failed, ${report.removed.length} removed.`);
      if (skipped.length > 0) console.log(`  ${skipped.length} ids the file does not take were skipped: ${skipped.join(", ")}`);
      for (const item of report.kept) console.log(`  kept ${item.modelId}: ${item.reason}`);
      for (const [id, reading] of readings) if (reading.kind === "failed" && !report.kept.some((item) => item.modelId === id)) console.log(`  skipped ${id}: ${reading.reason}`);
      const updatedShown = providerEntries.filter((entry) => report.updated.includes(entry.modelId)).slice(0, SHOWN_UPDATES);
      for (const entry of updatedShown) console.log(`  ${entry.modelId}: ${JSON.stringify(entry.options)}`);
      if (report.updated.length > updatedShown.length) console.log(`  ... and ${report.updated.length - updatedShown.length} more updated`);
    } catch (error) {
      failed = true;
      console.error(`${provider.name}: could not be read: ${error instanceof Error ? error.message : String(error)}. Its entries stay as they were.`);
    }
  }
  entries.sort((a, b) => (a.provider === b.provider ? a.modelId.localeCompare(b.modelId) : a.provider.localeCompare(b.provider)));
  const changed = JSON.stringify(entries) !== JSON.stringify(current.entries);
  const document = { schemaVersion: REQUEST_OPTIONS_SCHEMA_VERSION, generatedAt: changed ? now : current.generatedAt, entries };
  const errors = checkRequestOptions(document);
  if (errors.length > 0) {
    console.error(`The result would be refused by Weehzi, so nothing was written:\n${errors.slice(0, 40).map((error) => `  ${error}`).join("\n")}`);
    process.exit(1);
  }
  if (!changed) console.log("No change.");
  else if (dryRun) console.log(`Dry run: ${entries.length} entries would be written.`);
  else {
    fs.writeFileSync(FILE, `${JSON.stringify(document, null, 2)}\n`);
    console.log(`Wrote ${entries.length} entries to model-request-options.json.`);
  }
  if (failed) process.exit(1);
}

await main();
