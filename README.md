# pi-provider-newapi

[![CI](https://github.com/ttimasdf/pi-provider-newapi/actions/workflows/ci.yml/badge.svg)](https://github.com/ttimasdf/pi-provider-newapi/actions/workflows/ci.yml)
[![pi package catalog](https://img.shields.io/badge/pi-package%20catalog-5B5BD6.svg)](https://pi.dev/packages/pi-provider-newapi)
[![npm](https://img.shields.io/npm/v/pi-provider-newapi.svg)](https://www.npmjs.com/package/pi-provider-newapi)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Community | Linux.do](https://img.shields.io/badge/community-Linux.do-blue.svg)](https://linux.do/)

Connect [pi](https://github.com/earendil-works/pi) to one or more self-hosted [NewAPI](https://github.com/QuantumNous/new-api) gateways. This extension requires Pi Coding Agent **v0.84.0 or later**.

Each gateway becomes a separate, named provider in pi. The extension:

- discovers available models dynamically from NewAPI;
- enriches known models with pi's built-in capability and compatibility metadata;
- selects a compatible API from the gateway's advertised endpoints, with optional regex overrides;
- calculates model costs from NewAPI's ratio configuration when it is available; and
- keeps the last successful model catalog available for offline use or temporary gateway failures.

Pi remains responsible for credentials. The extension never copies API keys into its configuration, model definitions, logs, or cached catalogs.

**[中文文档](https://github.com/ttimasdf/pi-provider-newapi/blob/main/README_cn.md)**

## Installation

Install from npm:

```bash
pi install npm:pi-provider-newapi
```

Or install directly from GitHub:

```bash
pi install git:github.com/ttimasdf/pi-provider-newapi
```

## Quick start

Add a gateway using its root URL (without `/v1`):

```text
pi> /newapi-provider-add my_gateway
Base URL: https://ai.example.com
Provider "my_gateway" added. Run /login my_gateway to enter its API key; Pi will then discover its models.
```

The setup command performs a best-effort reachability check. A warning does not prevent the provider from being saved, since authenticated gateways often reject an anonymous probe.

Next, enter the API key through pi's standard login flow:

```text
pi> /login my_gateway
```

The provider is available in `/login` before its first model has been discovered. Once authenticated, open `/model` and choose a model such as `my_gateway/claude-sonnet-4-5`.

Pi stores the credential through its configured credential store, normally `<agentDir>/auth.json`. Do not add the key to `provider-newapi.json`.

## Commands

| Command | Description |
|---|---|
| `/newapi-provider-add [name]` | Add and immediately register a NewAPI gateway, then prompt for its root URL. |
| `/newapi-provider-remove [name]` | Unregister the provider and remove its extension configuration. Run `/logout <name>` first. |
| `/newapi-provider-list` | Show each configured provider's URL, authentication status, API override count, and active state. |
| `/newapi-generate-models-json` | Generate editable pi `modelOverrides` templates for discovered models that pi does not already know. |
| `/newapi-config-recover` | Recover settings from config backups and merge `models-generated.json` into Pi's `models.json`, then confirm cleanup and reload. |

### Removing a provider

Pi does not expose credential deletion through the extension API. To remove both the credential and the provider configuration, run these commands in order:

```text
/logout my_gateway
/newapi-provider-remove my_gateway
```

The extension never edits `auth.json` directly, so this flow also works with custom pi credential stores.

## Model discovery and caching

Pi controls when dynamic provider catalogs are refreshed:

- Opening `/model` starts a background refresh. Use this after changing `modelApiOverrides` or pi's `models.json`.
- `pi update --models` forces an immediate refresh when you do not want to wait for the background update.
- After a successful refresh, pi stores the provider catalog in `<agentDir>/models-store.json`.
- When network access is disabled, the extension restores the last successful catalog without contacting NewAPI.
- If a refresh fails, the last good catalog remains available. `/api/ratio_config` is optional, but `/v1/models` must succeed to produce a fresh catalog. When `/api/ratio_config` fails (HTTP error, `success: false`, or network error), the extension warns once and records `ratioConfigAvailable: false` for that provider; later refreshes skip the endpoint until you remove the field or set it to `true`.
- Requests allow 15 seconds for `/v1/models`, 10 seconds for optional ratio metadata, and 5 seconds for the add-provider reachability check. Pi's global HTTP dispatcher still provides proxy routing and idle-timeout handling underneath these local limits.

Catalog updates use pi's generation-checked publishing API, so an older, slower refresh cannot overwrite newer model data. API keys are never included in the catalog store.

## Configuration

The add and remove commands manage `<agentDir>/extension-settings/provider-newapi.json`. Edit this file directly only when you need API routing overrides:

```json
{
  "version": 2,
  "providers": {
    "my_gateway": {
      "baseUrl": "https://ai.example.com",
      "modelApiOverrides": {
        "^claude-": "anthropic-messages",
        "^gpt-": "openai-completions"
      }
    },
    "second_gateway": {
      "baseUrl": "https://gw2.example.com",
      "modelApiOverrides": {}
    }
  },
  "settings": {
    "onboardingWarnCountdown": 3
  }
}
```

- **`version`** is the sole configuration schema discriminator. `2` selects the current schema; `1` files are migrated to schema `2` after a timestamped backup. Schema `0` and unversioned files are no longer supported and are archived and replaced with an empty configuration. Validation never changes the declared version. Invalid fields are reported by their full paths, while files declaring a newer schema are preserved and rejected until the extension is upgraded.
- Each schema release only migrates the immediately preceding schema. Older files report the last release that still supports their schema so you can downgrade to it, let it auto-upgrade the config, then upgrade back.
- **`providers`** contains one entry per NewAPI gateway. Each key becomes the provider ID shown by pi.
- **`baseUrl`** is the gateway root URL, without `/v1`. Trailing slashes are removed automatically.
- **`modelApiOverrides`** is optional; omitting it is equivalent to an empty object. When present, it maps JavaScript regular expressions to pi APIs. Rules are checked in JSON order, and the first match wins. Supported values are `anthropic-messages`, `openai-completions`, and `openai-responses`. Invalid regular expressions are ignored with a warning; unsupported API values fail schema validation and trigger the timestamped config backup described below.
- **`ratioConfigAvailable`** is optional. The extension sets it to `false` after the gateway rejects or fails to serve `/api/ratio_config`, preventing repeated probes. Set it to `true` or remove it to enable probing again.
- **`settings.onboardingWarnCountdown`** is internal state that limits the no-provider reminder to three startups.

### API routing

By default, the extension combines pi's metadata with each model's `supported_endpoint_types` from NewAPI. A matching `modelApiOverrides` rule takes precedence over both.

| Model API | Base URL passed to pi |
|---|---|
| `openai-completions`, `openai-responses` | `{baseUrl}/v1` |
| `anthropic-messages` | `{baseUrl}` |

### Model metadata and compatibility

Pi owns model metadata and compatibility overrides. Put them in `<agentDir>/models.json` under the same provider ID:

```json
{
  "providers": {
    "my_gateway": {
      "compat": {
        "sendSessionAffinityHeaders": true
      },
      "modelOverrides": {
        "unknown-model-id": {
          "reasoning": false,
          "input": ["text"],
          "contextWindow": 128000,
          "maxTokens": 32768
        }
      }
    }
  }
}
```

Pi applies exact model-ID overrides after discovery. Provider-level `compat` affects every model on the gateway; place `compat` inside a model override when it should apply to only one model.

For models that are not in pi's built-in catalog, run:

```text
/newapi-generate-models-json
```

The command refreshes the available catalogs and writes templates to `<agentDir>/models-generated.json`. It does not modify pi's user-owned `models.json`: copy the relevant provider and model entries into that file and merge them with anything already there. If a provider has no available catalog yet, open `/model` first and then rerun the generator.

### Configuration migration

The default `<agentDir>` is:

| OS | Path |
|---|---|
| Linux / macOS | `~/.pi/agent` |
| Windows | `%USERPROFILE%\.pi\agent` |

On first use, an existing `<agentDir>/extensions/provider-newapi.json` is moved out of the legacy directory and archived under `extension-settings` as `provider-newapi.YYMMDD-HHMMSS.json.bak`; supported settings are migrated into the current schema. Schema `1` files are upgraded to schema `2` after a timestamped backup is created. A file declaring `"version": 2` is always validated as schema `2`; schema `0` and unversioned files are rejected, archived, and replaced with an empty configuration.

If JSON parsing or config schema validation fails, the invalid file is moved to the same timestamped backup format and replaced with a valid empty configuration. Whenever a backup is created, the warning uses this recovery instruction:

```text
Run /newapi-config-recover to recover settings from config backups.
```

The prompt examines valid, legacy, and malformed backups, and merges `models-generated.json` templates into Pi's `models.json` without overwriting existing values. It merges recoverable extension settings and Pi-owned model overrides, and preserves ambiguous fragments for manual review. It does not delete backups immediately. After reconciliation, it lists the recovered backups and asks for explicit confirmation before deleting those exact files and directing you to run `/reload`.

## Multiple gateways

Provider catalogs, credentials, and cached model lists stay separate. For example, the model picker can contain both:

```text
internal/claude-sonnet-4-5
personal/gpt-4o
```

## Development

There is no build step: pi loads the root `index.ts` entry directly. The implementation lives in focused modules under `src/`, with tests under `test/`.

```bash
pnpm install
pnpm run typecheck
pnpm test
```

The same typecheck and test suites run in GitHub Actions for pushes and pull requests.
