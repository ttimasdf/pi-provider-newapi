/** Verifies Pi v0.84 dynamic-catalog restoration and publication behavior. */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import type { Api, Model, RefreshModelsContext } from "@earendil-works/pi-ai";
import type { ProviderModelConfig } from "@earendil-works/pi-coding-agent";

import { readConfig, writeConfigAtomic } from "../src/config.ts";
import { CONFIG_SCHEMA_VERSION } from "../src/constants.ts";
import { refreshProviderModels } from "../src/discovery.ts";

type ModelsPublication = Parameters<RefreshModelsContext["publish"]>[0];

function cachedModel(id: string): ProviderModelConfig {
	return {
		id,
		name: id,
		api: "openai-completions",
		baseUrl: "https://gw.example.com/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128000,
		maxTokens: 32768,
	};
}

function storedModels(models: ProviderModelConfig[]): readonly Model<Api>[] {
	return models as unknown as readonly Model<Api>[];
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

test("refreshProviderModels: restores context.stored without network access", async () => {
	await withAgentDir(async () => {
		const cached = [cachedModel("cached-model")];
		const result = await refreshProviderModels("gw", {
			allowNetwork: false,
			signal: new AbortController().signal,
			stored: { models: storedModels(cached), checkedAt: 1 },
			publish: async () => {
				throw new Error("offline refresh must not publish");
			},
		});

		assert.deepEqual(result, cached);
	});
});

test("refreshProviderModels: persists fresh models through context.publish", async () => {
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
			const context: RefreshModelsContext = {
				allowNetwork: true,
				signal: new AbortController().signal,
				publish: async (publication) => {
					publications.push(publication);
					return true;
				},
			};
			const result = await refreshProviderModels("gw", context);

			assert.deepEqual(requestedUrls, [
				"https://gw.example.com/api/ratio_config",
				"https://gw.example.com/v1/models",
			]);
			assert.equal(result.length, 1);
			assert.equal(result[0].id, "fresh-model");
			assert.equal(publications.length, 1);
			assert.deepEqual(publications[0].persist?.models, storedModels(result));
			assert.equal(typeof publications[0].persist?.checkedAt, "number");
			assert.equal(publications[0].update, undefined);
		} finally {
			globalThis.fetch = previousFetch;
		}
	});
});

test("refreshProviderModels: disables ratio config after success:false and stops probing", async () => {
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
				await refreshProviderModels("gw", context);
				await refreshProviderModels("gw", context);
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

test("refreshProviderModels: disables ratio config after HTTP rejection", async () => {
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
				await refreshProviderModels("gw", makeContext(async () => true));
			});

			assert.equal(warnings.length, 1);
			assert.match(warnings[0], /HTTP 403/);
			assert.equal(readConfig().providers.gw.ratioConfigAvailable, false);
		} finally {
			globalThis.fetch = previousFetch;
		}
	});
});

test("refreshProviderModels: disables ratio config after a fetch failure", async () => {
	await withAgentDir(async () => {
		const previousFetch = globalThis.fetch;
		globalThis.fetch = async (input) => {
			const url = input instanceof Request ? input.url : String(input);
			if (url.endsWith("/api/ratio_config")) throw new Error("fetch failed");
			return jsonResponse({ data: [{ id: "fresh-model", supported_endpoint_types: ["openai"] }] });
		};

		try {
			const warnings = await captureWarnings(async () => {
				await refreshProviderModels("gw", makeContext(async () => true));
			});

			assert.equal(warnings.length, 1);
			assert.match(warnings[0], /fetch failed/);
			assert.equal(readConfig().providers.gw.ratioConfigAvailable, false);
		} finally {
			globalThis.fetch = previousFetch;
		}
	});
});

test("refreshProviderModels: skips ratio config when disabled in provider config", async () => {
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
				const result = await refreshProviderModels("gw", makeContext(async () => true));
				assert.equal(result.length, 1);
			});

			assert.deepEqual(requestedUrls, ["https://gw.example.com/v1/models"]);
			assert.deepEqual(warnings, []);
		} finally {
			globalThis.fetch = previousFetch;
		}
	});
});
