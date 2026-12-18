/** Verifies config normalization, atomic updates, path migration, and schema version handling. */

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { deserializeConfig, getConfigPath, readConfig, updateConfig, writeConfigAtomic } from "../src/config.ts";
import { CONFIG_SCHEMA_VERSION } from "../src/constants.ts";
import { getConfigVersion, getLegacyConfigPath } from "../src/migration.ts";

function getBackupPaths(agentDir: string): string[] {
	const configDir = join(agentDir, "extension-settings");
	if (!existsSync(configDir)) return [];
	return readdirSync(configDir)
		.filter((name) => /^provider-newapi\.\d{6}-\d{6}\.json\.bak$/.test(name))
		.map((name) => join(configDir, name));
}

function withAgentDir(run: (agentDir: string) => void | Promise<void>): Promise<void> | void {
	const previous = process.env.PI_CODING_AGENT_DIR;
	const agentDir = mkdtempSync(join(tmpdir(), "newapi-config-"));
	process.env.PI_CODING_AGENT_DIR = agentDir;
	const finish = () => {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		rmSync(agentDir, { recursive: true, force: true });
	};
	try {
		const result = run(agentDir);
		if (result instanceof Promise) return result.finally(finish);
		finish();
	} catch (error) {
		finish();
		throw error;
	}
}

test("config paths separate settings from extension sources", () =>
	withAgentDir((agentDir) => {
		assert.equal(getConfigPath(), join(agentDir, "extension-settings", "provider-newapi.json"));
		assert.equal(getLegacyConfigPath(), join(agentDir, "extensions", "provider-newapi.json"));
		assert.deepEqual(getConfigVersion(), {
			path: getConfigPath(),
			schemaVersion: CONFIG_SCHEMA_VERSION,
		});
	}));

test("readConfig: archives and migrates the legacy extensions-directory config", () =>
	withAgentDir((agentDir) => {
		const legacyPath = getLegacyConfigPath();
		mkdirSync(dirname(legacyPath), { recursive: true });
		const raw = JSON.stringify({
			version: 1,
			providers: {
				gw: { baseUrl: "https://gw.example.com", modelApiOverrides: {} },
			},
			settings: {},
		});
		writeFileSync(legacyPath, raw);

		assert.deepEqual(getConfigVersion(), { path: legacyPath, schemaVersion: 1 });
		assert.deepEqual(readConfig(), {
			version: CONFIG_SCHEMA_VERSION,
			providers: {
				gw: { baseUrl: "https://gw.example.com", modelApiOverrides: {} },
			},
			settings: {},
		});
		assert.equal(existsSync(legacyPath), false);
		assert.equal(existsSync(getConfigPath()), true);
		assert.deepEqual(getConfigVersion(), {
			path: getConfigPath(),
			schemaVersion: CONFIG_SCHEMA_VERSION,
		});
		const backups = getBackupPaths(agentDir);
		assert.equal(backups.length, 1);
		assert.equal(readFileSync(backups[0], "utf-8"), raw);
		assert.equal(JSON.parse(readFileSync(getConfigPath(), "utf-8")).version, CONFIG_SCHEMA_VERSION);
	}));

test("readConfig: archives a shadowed legacy-path file", () =>
	withAgentDir((agentDir) => {
		const path = getConfigPath();
		const legacyPath = getLegacyConfigPath();
		mkdirSync(dirname(path), { recursive: true });
		mkdirSync(dirname(legacyPath), { recursive: true });
		writeFileSync(
			path,
			JSON.stringify({ version: CONFIG_SCHEMA_VERSION, providers: {}, settings: {} }),
		);
		const legacyRaw = JSON.stringify({ providers: { old: { baseUrl: "https://old.example.com" } } });
		writeFileSync(legacyPath, legacyRaw);

		assert.deepEqual(readConfig().providers, {});
		assert.equal(existsSync(legacyPath), false);
		const backups = getBackupPaths(agentDir);
		assert.equal(backups.length, 1);
		assert.equal(readFileSync(backups[0], "utf-8"), legacyRaw);
	}));

test("readConfig: archives malformed JSON and creates an empty config", () =>
	withAgentDir((agentDir) => {
		const path = getConfigPath();
		mkdirSync(dirname(path), { recursive: true });
		const malformed = '{"providers":';
		writeFileSync(path, malformed);

		const warnings: string[] = [];
		const originalWarn = console.warn;
		console.warn = (...values: unknown[]) => warnings.push(values.map(String).join(" "));
		let config: ReturnType<typeof readConfig>;
		try {
			config = readConfig();
		} finally {
			console.warn = originalWarn;
		}
		assert.deepEqual(config, {
			version: CONFIG_SCHEMA_VERSION,
			providers: {},
			settings: {},
		});
		assert.match(warnings.join("\n"), /Run \/newapi-config-recover/);
		const backups = getBackupPaths(agentDir);
		assert.equal(backups.length, 1);
		assert.equal(readFileSync(backups[0], "utf-8"), malformed);
		assert.deepEqual(JSON.parse(readFileSync(path, "utf-8")), {
			version: CONFIG_SCHEMA_VERSION,
			providers: {},
			settings: {},
		});
	}));

test("readConfig: archives JSON that does not match the NewAPIConfig schema", () =>
	withAgentDir((agentDir) => {
		const path = getConfigPath();
		mkdirSync(dirname(path), { recursive: true });
		const raw = JSON.stringify({
			version: CONFIG_SCHEMA_VERSION,
			providers: { gw: { baseUrl: 42, modelApiOverrides: {} } },
			settings: {},
		});
		writeFileSync(path, raw);

		assert.throws(() => deserializeConfig(raw), /config\.providers\.gw\.baseUrl must be string/);
		assert.deepEqual(readConfig(), {
			version: CONFIG_SCHEMA_VERSION,
			providers: {},
			settings: {},
		});
		const backups = getBackupPaths(agentDir);
		assert.equal(backups.length, 1);
		assert.equal(readFileSync(backups[0], "utf-8"), raw);
		assert.deepEqual(JSON.parse(readFileSync(path, "utf-8")), {
			version: CONFIG_SCHEMA_VERSION,
			providers: {},
			settings: {},
		});
	}));

test("readConfig: accepts missing modelApiOverrides but reports other invalid schema 2 fields", () =>
	withAgentDir((agentDir) => {
		const path = getConfigPath();
		mkdirSync(dirname(path), { recursive: true });
		const raw = JSON.stringify({
			version: CONFIG_SCHEMA_VERSION,
			providers: {
				gw: { baseUrl: "https://gw.example.com" },
			},
			settings: {
				onboardingWarnCountdown: 0,
				sendSessionAffinityHeaders: true,
			},
		});
		writeFileSync(path, raw);

		assert.deepEqual(
			deserializeConfig(
				JSON.stringify({
					version: CONFIG_SCHEMA_VERSION,
					providers: { gw: { baseUrl: "https://gw.example.com" } },
					settings: { onboardingWarnCountdown: 0 },
				}),
			),
			{
				version: CONFIG_SCHEMA_VERSION,
				providers: { gw: { baseUrl: "https://gw.example.com" } },
				settings: { onboardingWarnCountdown: 0 },
			},
		);
		assert.deepEqual(getConfigVersion(), { path, schemaVersion: CONFIG_SCHEMA_VERSION });
		assert.throws(
			() => deserializeConfig(raw),
			(error: unknown) => {
				assert.doesNotMatch(String(error), /modelApiOverrides is required/);
				assert.match(String(error), /config\.settings\.sendSessionAffinityHeaders is not allowed/);
				return true;
			},
		);
		assert.deepEqual(readConfig(), {
			version: CONFIG_SCHEMA_VERSION,
			providers: {},
			settings: {},
		});
		const backups = getBackupPaths(agentDir);
		assert.equal(backups.length, 1);
		assert.equal(readFileSync(backups[0], "utf-8"), raw);
	}));

test("readConfig: rejects and preserves newer config schemas", () =>
	withAgentDir(() => {
		const path = getConfigPath();
		mkdirSync(dirname(path), { recursive: true });
		const raw = JSON.stringify({ version: CONFIG_SCHEMA_VERSION + 1, providers: {}, settings: {} });
		writeFileSync(path, raw);

		assert.throws(() => readConfig(), /newer than supported/);
		assert.equal(readFileSync(path, "utf-8"), raw);
	}));

test("readConfig: migrates schema 1 configs to schema 2 and preserves a backup", () =>
	withAgentDir((agentDir) => {
		const path = getConfigPath();
		mkdirSync(dirname(path), { recursive: true });
		const raw = JSON.stringify({
			version: 1,
			providers: {
				gw: {
					baseUrl: "https://gw.example.com",
					modelApiOverrides: {
						"^claude-": "anthropic-messages",
					},
				},
			},
			settings: { onboardingWarnCountdown: 2 },
		});
		writeFileSync(path, raw);

		assert.deepEqual(getConfigVersion(), { path, schemaVersion: 1 });
		const warnings: string[] = [];
		const originalWarn = console.warn;
		console.warn = (...values: unknown[]) => warnings.push(values.map(String).join(" "));
		let config: ReturnType<typeof readConfig>;
		try {
			config = readConfig();
		} finally {
			console.warn = originalWarn;
		}
		assert.deepEqual(config, {
			version: CONFIG_SCHEMA_VERSION,
			providers: {
				gw: {
					baseUrl: "https://gw.example.com",
					modelApiOverrides: { "^claude-": "anthropic-messages" },
				},
			},
			settings: { onboardingWarnCountdown: 2 },
		});
		assert.equal(warnings.length, 1);
		assert.match(warnings[0], /schema 1 config.*schema 2/);
		assert.match(warnings[0], /Run \/newapi-config-recover/);
		const backups = getBackupPaths(agentDir);
		assert.equal(backups.length, 1);
		assert.equal(readFileSync(backups[0], "utf-8"), raw);
	}));

test("readConfig: rejects schema 0 and unversioned configs", () =>
	withAgentDir((agentDir) => {
		const path = getConfigPath();
		mkdirSync(dirname(path), { recursive: true });
		const raw = JSON.stringify({
			version: 0,
			providers: { gw: { baseUrl: "https://gw.example.com" } },
			settings: {},
		});
		writeFileSync(path, raw);

		assert.throws(
			() => deserializeConfig(raw),
			/schema v0 is too old to migrate directly.*Downgrade to pi-provider-newapi@0\.5\.1/s,
		);
		assert.throws(
			() => deserializeConfig(JSON.stringify({ providers: {}, settings: {} })),
			/schema v0 is too old to migrate directly/,
		);
		assert.deepEqual(readConfig(), {
			version: CONFIG_SCHEMA_VERSION,
			providers: {},
			settings: {},
		});
		const backups = getBackupPaths(agentDir);
		assert.equal(backups.length, 1);
		assert.equal(readFileSync(backups[0], "utf-8"), raw);
	}));

test("updateConfig: preserves ratioConfigAvailable", async () => {
	await withAgentDir(async () => {
		const path = getConfigPath();
		writeConfigAtomic({
			version: CONFIG_SCHEMA_VERSION,
			providers: {
				gw: { baseUrl: "https://gw.example.com", modelApiOverrides: {}, ratioConfigAvailable: false },
			},
			settings: {},
		});

		await updateConfig((config) => {
			config.providers.other = { baseUrl: "https://other.example.com" };
			return true;
		});
		const written = JSON.parse(readFileSync(path, "utf-8")) as Record<string, unknown>;
		assert.deepEqual(written, {
			version: CONFIG_SCHEMA_VERSION,
			providers: {
				gw: { baseUrl: "https://gw.example.com", modelApiOverrides: {}, ratioConfigAvailable: false },
				other: { baseUrl: "https://other.example.com" },
			},
			settings: {},
		});
	});
});
