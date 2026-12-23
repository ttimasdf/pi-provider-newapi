/** Registers configured NewAPI gateways as dynamic Pi model providers. */

import type { Provider } from "@earendil-works/pi-ai";
import {
	anthropicMessagesApi,
	createProvider,
	envApiKeyAuth,
	getProviders,
	openAICompletionsApi,
	openAIResponsesApi,
} from "@earendil-works/pi-ai/compat";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { fetchProviderModels } from "./discovery.ts";
import type { NewAPIConfig, NewAPIModelApi, ProviderEntry } from "./types.ts";

export interface ProviderRuntimeState {
	registered: Set<string>;
}

export function createNewAPIProvider(name: string, entry: ProviderEntry): Provider<NewAPIModelApi> {
	return createProvider<NewAPIModelApi>({
		id: name,
		name: `NewAPI (${name})`,
		baseUrl: entry.baseUrl.replace(/\/+$/, ""),
		auth: { apiKey: envApiKeyAuth("NewAPI API key", []) },
		// The empty baseline makes /login available before authenticated discovery runs.
		models: [],
		api: {
			"anthropic-messages": anthropicMessagesApi(),
			"openai-completions": openAICompletionsApi(),
			"openai-responses": openAIResponsesApi(),
		},
		fetchModels: (context) => fetchProviderModels(name, context),
	});
}

export function registerNewAPIProvider(pi: ExtensionAPI, name: string, entry: ProviderEntry): void {
	// Pi rebuilds its providers on every refresh. A complete provider keeps its models through
	// that, while the name + config form loses them until the gateway has answered.
	pi.registerProvider(createNewAPIProvider(name, entry));
}

export function registerConfiguredProviders(
	pi: ExtensionAPI,
	config: NewAPIConfig,
	state: ProviderRuntimeState,
): void {
	const builtinProviderIds = getProviders() as unknown as string[];
	for (const [name, entry] of Object.entries(config.providers)) {
		// Invalid or colliding entries are isolated so other configured gateways still register.
		if (builtinProviderIds.includes(name)) {
			console.warn(`NewAPI: skipping provider "${name}" — name collides with a built-in pi provider.`);
			continue;
		}
		if (state.registered.has(name)) {
			console.warn(`NewAPI: skipping duplicate provider key "${name}" in config.`);
			continue;
		}
		if (!entry || typeof entry.baseUrl !== "string" || !entry.baseUrl.trim()) {
			console.warn(`NewAPI: skipping provider "${name}" — missing baseUrl.`);
			continue;
		}
		registerNewAPIProvider(pi, name, entry);
		state.registered.add(name);
	}
}
