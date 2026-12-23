/** Verifies Pi v0.84 dynamic-catalog restoration and publication behavior. */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import type { Api, Model, RefreshModelsContext } from "@earendil-works/pi-ai";

import { readConfig, writeConfigAtomic } from "../src/config.ts";
import { CONFIG_SCHEMA_VERSION } from "../src/constants.ts";
import { fetchProviderModels } from "../src/discovery.ts";
import { createNewAPIProvider } from "../src/provider.ts";

type ModelsPublication = Parameters<RefreshModelsContext["publish"]>[0];

function cachedModel(id: string): Model<Api> {
	return {
		id,
		name: id,
		provider: "gw",
		api: "openai-completions",
		baseUrl: "https://gw.example.com/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128000,
		maxTokens: 32768,
	};
}

/** Applies publications the way pi does and records them. */
function recordPublications(publications: ModelsPublication[]): RefreshModelsContext["publish"] {
	return async (publication) => {
		publications.push(publication);
		publication.update?.();
		return true;
	};
}

function makeContext(publish: RefreshModelsContext["publish"]): RefreshModelsContext {
	return {
		allowNetwork: true,
		signal: new AbortController().signal,
		publish,
	};
}

function jsonResponse(payload: unknown, status = 200): Response {
	return new Response(JSON.stringify(payload), {
		status,
		headers: { "content-type": "application/json" },
	});
}

async function captureWarnings(run: () => Promise<void>): Promise<string[]> {
	const warnings: string[] = [];
	const originalWarn = console.warn;
	console.warn = (...values: unknown[]) => warnings.push(values.map(String).join(" "));
	try {
		await run();
	} finally {
		console.warn = originalWarn;
	}
	return warnings;
}

async function withAgentDir(run: () => Promise<void>): Promise<void> {
	const previous = process.env.PI_CODING_AGENT_DIR;
	const agentDir = mkdtempSync(join(tmpdir(), "newapi-discovery-"));
	process.env.PI_CODING_AGENT_DIR = agentDir;
	try {
		writeConfigAtomic({
			version: CONFIG_SCHEMA_VERSION,
			providers: {
				gw: { baseUrl: "https://gw.example.com", modelApiOverrides: {} },
			},
			settings: {},
		});
		await run();
	} finally {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		rmSync(agentDir, { recursive: true, force: true });
	}
}

test("createNewAPIProvider: exposes the stored catalog without network access", async () => {
	await withAgentDir(async () => {
		const provider = createNewAPIProvider("gw", { baseUrl: "https://gw.example.com" });
		assert.deepEqual(provider.getModels(), []);

		const publications: ModelsPublication[] = [];
		await provider.refreshModels?.({
			allowNetwork: false,
			signal: new AbortController().signal,
			stored: { models: [cachedModel("cached-model")], checkedAt: 1 },
			publish: recordPublications(publications),
		});

		assert.deepEqual(provider.getModels().map((model) => model.id), ["cached-model"]);
		assert.ok(publications.every((publication) => publication.persist === undefined));
	});
});

test("createNewAPIProvider: keeps the stored catalog when a refresh fails", async () => {
	await withAgentDir(async () => {
		const previousFetch = globalThis.fetch;
		globalThis.fetch = async () => jsonResponse({}, 502);
		const provider = createNewAPIProvider("gw", { baseUrl: "https://gw.example.com" });
		const publications: ModelsPublication[] = [];

		try {
			const warnings = await captureWarnings(async () => {
				await assert.rejects(async () =>
					provider.refreshModels?.({
						allowNetwork: true,
						signal: new AbortController().signal,
						stored: { models: [cachedModel("cached-model")], checkedAt: 1 },
						publish: recordPublications(publications),
					}),
				);
			});

			assert.match(warnings.at(-1) ?? "", /refresh failed.*502.*serving cached catalog/);
			assert.deepEqual(provider.getModels().map((model) => model.id), ["cached-model"]);
			assert.ok(publications.every((publication) => publication.persist === undefined));
		} finally {
			globalThis.fetch = previousFetch;
		}
	});
});

test("createNewAPIProvider: keeps the stored catalog when the gateway lists no models", async () => {
	await withAgentDir(async () => {
		const previousFetch = globalThis.fetch;
		globalThis.fetch = async () => jsonResponse({ data: [] });
		const provider = createNewAPIProvider("gw", { baseUrl: "https://gw.example.com" });

		try {
			const warnings = await captureWarnings(async () => {
				await provider.refreshModels?.({
					...makeContext(recordPublications([])),
					stored: { models: [cachedModel("cached-model")], checkedAt: 1 },
				});
			});

			assert.match(warnings.at(-1) ?? "", /zero models.*keeping cached catalog/);
			assert.deepEqual(provider.getModels().map((model) => model.id), ["cached-model"]);
		} finally {
			globalThis.fetch = previousFetch;
		}
	});
});

test("createNewAPIProvider: publishes and persists fresh models", async () => {
	await withAgentDir(async () => {
		const previousFetch = globalThis.fetch;
		const requestedUrls: string[] = [];
		const publications: ModelsPublication[] = [];
		globalThis.fetch = async (input) => {
			const url = input instanceof Request ? input.url : String(input);
			requestedUrls.push(url);
			const payload = url.endsWith("/api/ratio_config")
				? { success: true, data: {} }
				: { data: [{ id: "fresh-model", supported_endpoint_types: ["openai"] }] };
			return new Response(JSON.stringify(payload), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		};

		try {
			const provider = createNewAPIProvider("gw", { baseUrl: "https://gw.example.com" });
			await provider.refreshModels?.(makeContext(recordPublications(publications)));
			const result = provider.getModels();

			assert.deepEqual(requestedUrls, [
				"https://gw.example.com/api/ratio_config",
				"https://gw.example.com/v1/models",
			]);
			assert.equal(result.length, 1);
			assert.equal(result[0].id, "fresh-model");
			assert.equal(result[0].provider, "gw");
			assert.equal(publications.length, 1);
			assert.deepEqual(publications[0].persist?.models, result);
			assert.equal(typeof publications[0].persist?.checkedAt, "number");
		} finally {
			globalThis.fetch = previousFetch;
		}
	});
});

test("fetchProviderModels: disables ratio config after success:false and stops probing", async () => {
	await withAgentDir(async () => {
		const previousFetch = globalThis.fetch;
		const requestedUrls: string[] = [];
		globalThis.fetch = async (input) => {
			const url = input instanceof Request ? input.url : String(input);
			requestedUrls.push(url);
			return url.endsWith("/api/ratio_config")
				? jsonResponse({ success: false, message: "倍率配置接口未启用" })
				: jsonResponse({ data: [{ id: "fresh-model", supported_endpoint_types: ["openai"] }] });
		};

		try {
			const warnings = await captureWarnings(async () => {
				const context = makeContext(async () => true);
				await fetchProviderModels("gw", context);
				await fetchProviderModels("gw", context);
			});

			assert.equal(requestedUrls.filter((url) => url.endsWith("/api/ratio_config")).length, 1);
			assert.equal(warnings.length, 1);
			assert.match(warnings[0], /ratio_config unavailable.*disabling ratio metadata/);
			assert.equal(readConfig().providers.gw.ratioConfigAvailable, false);
		} finally {
			globalThis.fetch = previousFetch;
		}
	});
});

test("fetchProviderModels: disables ratio config after HTTP rejection", async () => {
	await withAgentDir(async () => {
		const previousFetch = globalThis.fetch;
		globalThis.fetch = async (input) => {
			const url = input instanceof Request ? input.url : String(input);
			return url.endsWith("/api/ratio_config")
				? jsonResponse({ success: false, message: "disabled" }, 403)
				: jsonResponse({ data: [{ id: "fresh-model", supported_endpoint_types: ["openai"] }] });
		};

		try {
			const warnings = await captureWarnings(async () => {
				await fetchProviderModels("gw", makeContext(async () => true));
			});

			assert.equal(warnings.length, 1);
			assert.match(warnings[0], /HTTP 403/);
			assert.equal(readConfig().providers.gw.ratioConfigAvailable, false);
		} finally {
			globalThis.fetch = previousFetch;
		}
	});
});

test("fetchProviderModels: disables ratio config after a fetch failure", async () => {
	await withAgentDir(async () => {
		const previousFetch = globalThis.fetch;
		globalThis.fetch = async (input) => {
			const url = input instanceof Request ? input.url : String(input);
			if (url.endsWith("/api/ratio_config")) throw new Error("fetch failed");
			return jsonResponse({ data: [{ id: "fresh-model", supported_endpoint_types: ["openai"] }] });
		};

		try {
			const warnings = await captureWarnings(async () => {
				await fetchProviderModels("gw", makeContext(async () => true));
			});

			assert.equal(warnings.length, 1);
			assert.match(warnings[0], /fetch failed/);
			assert.equal(readConfig().providers.gw.ratioConfigAvailable, false);
		} finally {
			globalThis.fetch = previousFetch;
		}
	});
});

test("fetchProviderModels: skips ratio config when disabled in provider config", async () => {
	await withAgentDir(async () => {
		writeConfigAtomic({
			version: CONFIG_SCHEMA_VERSION,
			providers: {
				gw: { baseUrl: "https://gw.example.com", modelApiOverrides: {}, ratioConfigAvailable: false },
			},
			settings: {},
		});
		const previousFetch = globalThis.fetch;
		const requestedUrls: string[] = [];
		globalThis.fetch = async (input) => {
			const url = input instanceof Request ? input.url : String(input);
			requestedUrls.push(url);
			return jsonResponse({ data: [{ id: "fresh-model", supported_endpoint_types: ["openai"] }] });
		};

		try {
			const warnings = await captureWarnings(async () => {
				const result = await fetchProviderModels("gw", makeContext(async () => true));
				assert.equal(result.length, 1);
			});

			assert.deepEqual(requestedUrls, ["https://gw.example.com/v1/models"]);
			assert.deepEqual(warnings, []);
		} finally {
			globalThis.fetch = previousFetch;
		}
	});
});
