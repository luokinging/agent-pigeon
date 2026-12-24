// Configuration and immutable session routing. Node built-ins only.
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const RUNNERS = Object.freeze(Object.fromEntries([
  ["claude", ["anthropic-messages"], ["low", "medium", "high", "xhigh", "max"]],
  ["codex", ["openai-responses"], ["none", "minimal", "low", "medium", "high", "xhigh"]],
  ["hermes", ["openai-chat-completions"], ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]],
  ["agy", [], ["none", "low", "medium", "high", "xhigh", "max"]],
].map(([name, protocols, efforts]) => [name, Object.freeze({
  name, protocols: Object.freeze(protocols), efforts: Object.freeze(efforts),
  mode: { claude: "stream-json", codex: "app-server", hermes: "gateway", agy: "acp" }[name],
  authentication: Object.freeze(name === "agy" ? ["runner-managed"] : name === "codex" ? ["runner-managed", "api-key", "none"] : ["runner-managed", "api-key"]),
  native: true, resume: true, events: true, steer: true, cancel: true,
  steerMode: { claude: "execution-boundary", codex: "after-tool-completion", hermes: "gateway-boundary", agy: "acp-prompt" }[name],
  limitations: Object.freeze(name === "hermes" ? ["managed-worker-unsupported"] : name === "agy" ? ["native-only", "no-consumption-receipt"] : []),
})])));

const PROTOCOLS = new Set(Object.values(RUNNERS).flatMap((r) => r.protocols));
const own = (object, key) => Object.hasOwn(object, key) ? object[key] : undefined;
const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const text = (value) => typeof value === "string" && value.trim() !== "";
const nativeRunner = (name) => Object.keys(RUNNERS).find((r) => name === `${r}-native`);

export function home() {
  return process.env.PIGEON_HOME || path.join(os.homedir(), ".pigeon");
}

export function loadConfig() {
  const file = path.join(home(), "config.json");
  let raw;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return { version: 2, providers: {}, presets: {} };
    throw new Error(`Cannot read config ${file}: ${error.message}`);
  }
  let config;
  try {
    config = JSON.parse(raw);
  } catch {
    // Do not include source text: syntax errors may contain credentials.
    throw new Error(`Invalid JSON in config ${file}; the file was not modified.`);
  }
  if (!object(config)) throw new Error("Config top level must be an object.");
  return config;
}

function endpoint(value) {
  if (!text(value)) throw new Error("Missing base_url for protocol.");
  let url;
  try { url = new URL(value); } catch { throw new Error("base_url must be an HTTP(S) URL."); }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error("base_url must be an HTTP(S) URL without credentials, query, or fragment.");
  }
  return value;
}

function providerDetails(provider, requireKey = true) {
  if (!object(provider)) throw new Error("Provider must be an object.");
  if (provider.authMode !== undefined || provider.native !== undefined) {
    throw new Error("Use a built-in native provider for runner-managed authentication.");
  }
  if (!Array.isArray(provider.protocols) || !provider.protocols.length) {
    throw new Error("Provider protocols must be a non-empty array.");
  }
  if (provider.wire_api !== undefined) throw new Error("Unsupported provider field wire_api; use a concrete protocol name.");
  const endpoints = {};
  for (const protocol of provider.protocols) {
    if (!PROTOCOLS.has(protocol)) throw new Error(`Unknown protocol "${protocol}".`);
    const urls = provider.base_url ?? provider.baseUrl;
    const url = endpoint(typeof urls === "string" ? urls : object(urls) ? own(urls, protocol) : null);
    if (endpoints[protocol] && endpoints[protocol] !== url) throw new Error(`Conflicting endpoints for ${protocol}.`);
    endpoints[protocol] = url;
  }
  if (provider.auth !== undefined && !object(provider.auth)) throw new Error("Provider auth must be an object.");
  const authMode = provider.auth?.type ?? "api-key";
  if (!["api-key", "none"].includes(authMode)) throw new Error(`Unsupported authentication type "${authMode}".`);
  const env = provider.api_key_env ?? provider.apiKeyEnv ?? provider.auth?.env;
  const key = provider.api_key ?? provider.apiKey;
  if (env !== undefined && (!text(env) || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(env))) {
    throw new Error("api_key_env must name an environment variable.");
  }
  if (key !== undefined && !text(key)) throw new Error("api_key must be a non-empty string.");
  if (env !== undefined && key !== undefined) throw new Error("Choose api_key or api_key_env, not both.");
  if (authMode === "none" && (env !== undefined || key !== undefined)) throw new Error("Authentication type none cannot include an API key.");
  const apiKey = authMode === "none" ? null : env ? process.env[env] : key;
  if (authMode === "api-key" && (!env && !key || requireKey && !text(apiKey))) {
    throw new Error("Provider is missing api_key or its configured key environment variable.");
  }
  return { endpoints, authMode, apiKey: apiKey ?? null };
}

function configShape(config) {
  if (!object(config)) throw new Error("Config top level must be an object.");
  if (config.version !== undefined && config.version !== 2) throw new Error("Unsupported config version; expected 2.");
  if (config.models !== undefined) throw new Error("Unsupported config field models; use presets with actual model IDs.");
  for (const key of ["providers", "presets"]) {
    if (config[key] !== undefined && !object(config[key])) throw new Error(`${key} must be an object.`);
  }
}

function runnerOption(options) {
  if (options.runner !== undefined && options.client !== undefined && options.runner !== options.client) {
    throw new Error("Conflicting --runner and --client options.");
  }
  return options.runner ?? options.client;
}

function runnerScope(runner, cwd) {
  if (runner === "agy") return path.join(os.homedir(), ".gemini");
  const variables = { claude: "CLAUDE_CONFIG_DIR", codex: "CODEX_HOME", hermes: "HERMES_HOME" };
  const value = process.env[variables[runner]] || path.join(os.homedir(), `.${runner}`);
  const expanded = value === "~" ? os.homedir() : value.startsWith("~/") ? path.join(os.homedir(), value.slice(2)) : value;
  return path.resolve(cwd, expanded);
}

function resolve(options, config, cwd, requireKey = true) {
  configShape(config);
  if (!object(options)) throw new Error("Binding options must be an object.");
  if (options.legacyModel !== undefined) throw new Error("Unsupported option legacyModel; use preset or an actual model ID.");
  for (const key of ["preset", "provider", "runner", "client", "model", "protocol", "effort"]) {
    if (options[key] !== undefined && !text(options[key])) throw new Error(`${key} must be a non-empty string.`);
  }
  let preset = {};
  if (options.preset !== undefined) {
    preset = own(config.presets ?? {}, options.preset);
    if (!object(preset)) throw new Error(`Unknown preset "${options.preset}".`);
  }
  const selected = { ...preset };
  for (const key of ["provider", "model", "protocol", "effort"]) {
    if (options[key] !== undefined) selected[key] = options[key];
  }
  let runner = runnerOption(options) ?? runnerOption(selected) ?? nativeRunner(selected.provider) ?? config.defaultRunner;
  if (runner !== undefined && !own(RUNNERS, runner)) throw new Error(`Unknown runner "${runner}".`);
  let provider = selected.provider;
  if (provider === undefined && runner !== undefined) provider = `${runner}-native`;
  if (provider === undefined) {
    const providers = Object.keys(config.providers ?? {});
    if (providers.length !== 1) throw new Error("Specify provider or runner; configuration does not determine a unique provider.");
    [provider] = providers;
  }
  const managedRunner = nativeRunner(provider);
  if (managedRunner && own(config.providers ?? {}, provider) !== undefined) throw new Error("Native provider names are reserved.");
  let details;
  if (managedRunner) {
    runner ??= managedRunner;
    if (runner !== managedRunner) throw new Error(`Provider ${provider} requires runner ${managedRunner}.`);
    if (selected.protocol !== undefined) throw new Error("Native runner-managed mode does not select an API protocol.");
  } else {
    const definition = own(config.providers ?? {}, provider);
    if (!definition) throw new Error(`Unknown provider "${provider}".`);
    details = providerDetails(definition, requireKey);
    if (selected.protocol !== undefined && !PROTOCOLS.has(selected.protocol)) throw new Error(`Unknown protocol "${selected.protocol}".`);
    if (runner === undefined) {
      const candidates = Object.keys(RUNNERS).filter((name) => RUNNERS[name].protocols.some((protocol) =>
        details.endpoints[protocol] && (selected.protocol === undefined || selected.protocol === protocol)));
      if (candidates.length !== 1) throw new Error("Specify runner; configuration does not determine a unique compatible runner.");
      [runner] = candidates;
    }
  }
  if (!own(RUNNERS, runner)) throw new Error(`Unknown runner "${runner}".`);
  if (details && !RUNNERS[runner].authentication.includes(details.authMode)) {
    const error = new Error(`Runner ${runner} does not support authentication type ${details.authMode}; allowed: ${RUNNERS[runner].authentication.join(", ")}.`);
    error.code = "UNSUPPORTED_AUTH_MODE";
    throw error;
  }
  let protocol = null;
  if (!managedRunner) {
    const compatible = RUNNERS[runner].protocols.filter((value) => details.endpoints[value]);
    if (selected.protocol !== undefined) {
      if (!compatible.includes(selected.protocol)) throw new Error(`Protocol ${selected.protocol} is incompatible with provider ${provider} and runner ${runner}.`);
      protocol = selected.protocol;
    } else {
      if (compatible.length !== 1) throw new Error(`Specify a compatible protocol for provider ${provider} and runner ${runner}; no unique protocol is available.`);
      [protocol] = compatible;
    }
    if (!text(selected.model)) throw new Error("Provider mode requires an actual model ID (--model).");
  }
  const model = selected.model ?? null;
  const effort = selected.effort ?? null;
  if (model !== null && !text(model)) throw new Error("model must be a non-empty string.");
  if (effort !== null) {
    if (!RUNNERS[runner].efforts.includes(effort)) throw new Error(`Invalid effort "${effort}" for runner ${runner}. Allowed: ${RUNNERS[runner].efforts.join(", ")}.`);
  }
  const bare = options.bare === undefined ? selected.bare : options.bare;
  if (bare !== undefined && (typeof bare !== 'boolean' || runner !== 'claude' || managedRunner)) {
    throw new Error('bare must be a boolean on a custom Claude provider preset.');
  }
  const resolvedCwd = path.resolve(cwd);
  // Isolate Claude's transcripts and settings from the native account and other endpoints.
  const scope = bare === false
    ? path.resolve(home(), 'claude', createHash('sha256').update(JSON.stringify([provider, details.endpoints[protocol]])).digest('hex'))
    : runnerScope(runner, resolvedCwd);
  return {
    runner, mode: RUNNERS[runner].mode, provider,
    protocol, model, effort, native: Boolean(managedRunner), cwd: resolvedCwd,
    scope, baseUrl: details?.endpoints[protocol] ?? null,
    ...(runner === "claude" && !managedRunner ? { bare: bare ?? true } : {}),
    authMode: details?.authMode ?? "runner-managed", apiKey: details?.apiKey ?? null,
  };
}

export function resolveBinding(options = {}, { config = loadConfig(), cwd = process.cwd() } = {}) {
  return resolve(options, config, cwd);
}

export function validateConfig(config) {
  try { configShape(config); } catch (error) { return [error.message]; }
  const errors = [];
  if (config.defaultRunner !== undefined && !own(RUNNERS, config.defaultRunner)) errors.push("Unknown defaultRunner.");
  for (const [name, provider] of Object.entries(config.providers ?? {})) {
    try {
      if (nativeRunner(name)) throw new Error("Native provider names are reserved.");
      providerDetails(provider, false);
    } catch (error) { errors.push(`provider "${name}": ${error.message}`); }
  }
  for (const [name, preset] of Object.entries(config.presets ?? {})) {
    try {
      if (!object(preset)) throw new Error("Preset must be an object.");
      resolve({ ...preset, preset: name }, config, process.cwd(), false);
    } catch (error) { errors.push(`preset "${name}": ${error.message}`); }
  }
  return errors;
}

const PUBLIC_FIELDS = ["runner", "mode", "provider", "protocol", "model", "effort", "native", "cwd", "scope", "baseUrl", "authMode"];

export function publicBinding(binding) {
  // Copy scalar fields only; never serialize arbitrary nested provider or env objects.
  return Object.fromEntries([...PUBLIC_FIELDS, "bare"].filter((key) => Object.hasOwn(binding, key)).map((key) => {
    const value = binding[key];
    if (value !== null && !["string", "boolean"].includes(typeof value)) throw new Error(`Invalid binding field ${key}.`);
    if (key === "baseUrl" && value !== null) endpoint(value);
    return [key, value];
  }));
}

export function restoreBinding(saved, { config = loadConfig() } = {}) {
  if (!object(saved) || PUBLIC_FIELDS.some((key) => !Object.hasOwn(saved, key))) throw new Error("Incomplete saved binding; cannot safely restore session identity.");
  // Older custom Claude sessions have no bare field and always used --bare.
  const options = { runner: saved.runner, provider: saved.provider, bare: saved.bare };
  for (const key of ["model", "protocol", "effort"]) if (saved[key] !== null) options[key] = saved[key];
  const binding = resolveBinding(options, { config, cwd: saved.cwd });
  for (const key of PUBLIC_FIELDS) {
    if (binding[key] !== saved[key]) throw new Error(`Session binding ${key} changed; cannot resume against a different route or identity.`);
  }
  return binding;
}
