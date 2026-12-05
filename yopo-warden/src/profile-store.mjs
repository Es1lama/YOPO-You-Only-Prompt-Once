import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  assertSafeId,
  getStateDir,
  ensureDir,
  readJsonSafe,
  writeFileAtomic,
  writeJsonAtomic,
} from "./paths.mjs";

export function getProfilesPath() {
  return path.join(getStateDir(), "profiles.json");
}

export function getDefaultProfilesRoot() {
  return ensureDir(path.join(os.homedir(), ".yopo-warden", "profiles"), 0o700);
}

function normalizeKind(kind) {
  if (kind === "local_home" || kind === "local_account") return "local_account";
  if (kind === "api" || kind === "upstream_codex") return "upstream_codex";
  if (kind === "direct_api") return "direct_api";
  return "local_account";
}

function loadStore() {
  return readJsonSafe(getProfilesPath(), {
    version: 2,
    defaultProfile: "default",
    profiles: {
      default: {
        name: "default",
        kind: "local_account",
        codexHome: path.join(os.homedir(), ".codex"),
        description: "本机默认 ~/.codex 持久登录账号",
      },
    },
  });
}

function saveStore(store) {
  writeJsonAtomic(getProfilesPath(), store, 0o600);
}

export function getDefaultProfileName() {
  const store = loadStore();
  return store.defaultProfile || "default";
}

export function listProfiles() {
  const store = loadStore();
  return Object.values(store.profiles).map((raw) => {
    const p = { ...raw, kind: normalizeKind(raw.kind) };
    if (p.apiKey) {
      p.apiKeyConfigured = true;
      p.apiKeyPreview =
        p.apiKey.length >= 16 ? `${p.apiKey.slice(0, 6)}...${p.apiKey.slice(-4)}` : "[CONFIGURED]";
      delete p.apiKey;
    } else if (p.apiKeyEnv) {
      p.apiKeyConfigured = Boolean(process.env[p.apiKeyEnv]);
    }

    if (p.kind === "local_account") {
      const homeDir = p.codexHome || path.join(os.homedir(), ".codex");
      p.authExists = fs.existsSync(path.join(homeDir, "auth.json"));
      p.loginCommand =
        homeDir === path.join(os.homedir(), ".codex")
          ? "codex login"
          : `CODEX_HOME=${JSON.stringify(homeDir)} codex login`;
    }
    p.isDefault = store.defaultProfile === p.name;
    return p;
  });
}

export function getProfile(name) {
  const store = loadStore();
  const target = name || store.defaultProfile || "default";
  const profile = store.profiles[target];
  if (!profile) {
    throw new Error(
      `Unknown Codex profile '${target}'. Available profiles: ${Object.keys(store.profiles).join(", ")}`
    );
  }
  return { ...profile, kind: normalizeKind(profile.kind) };
}

/**
 * Mode 3: Mac Multi-Account Persistent `CODEX_HOME` Profile (`local_account`)
 * Each account gets its own isolated directory (`auth.json` + SQLite), zero lock contention!
 */
export function addLocalHomeProfile(name, codexHome = null, opts = {}) {
  assertSafeId(name, "profile name");
  const defaultDir = path.join(getDefaultProfilesRoot(), name);
  const rawDir = codexHome || defaultDir;
  const resolvedHome = path.resolve(
    rawDir.startsWith("~/") ? path.join(os.homedir(), rawDir.slice(2)) : rawDir
  );
  ensureDir(resolvedHome, 0o700);
  const store = loadStore();
  store.profiles[name] = {
    name,
    kind: "local_account",
    codexHome: resolvedHome,
    model: opts.model || null,
    effort: opts.effort || null,
    description: opts.description || `Mac 独立持久账号槽位 (${resolvedHome})`,
    updatedAt: new Date().toISOString(),
  };
  if (opts.setDefault) store.defaultProfile = name;
  saveStore(store);
  return {
    ...store.profiles[name],
    loginCommand: `CODEX_HOME=${JSON.stringify(resolvedHome)} codex login`,
  };
}

/**
 * Mode 2: Upstream / Relay API -> Local Codex CLI (`upstream_codex`)
 * Writes an isolated `config.toml` so local `codex` CLI uses the upstream API without touching `~/.codex`.
 */
export function addApiProfile(name, opts = {}) {
  assertSafeId(name, "profile name");
  if (!opts.apiKey && !opts.apiKeyEnv) {
    throw new Error("API profile requires either apiKey or apiKeyEnv");
  }
  if (opts.wireApi && opts.wireApi !== "responses") {
    throw new Error("Upstream Codex CLI (0.163+) requires wireApi='responses' (wire_api='chat' is unsupported by codex CLI; use Direct API mode for chat endpoints).");
  }
  const store = loadStore();
  const isolatedHome = path.join(getStateDir(), "api-homes", name);
  ensureDir(isolatedHome, 0o700);

  store.profiles[name] = {
    name,
    kind: "upstream_codex",
    codexHome: isolatedHome,
    baseUrl: opts.baseUrl || "https://api.openai.com/v1",
    wireApi: "responses",
    apiKey: opts.apiKey || null,
    apiKeyEnv: opts.apiKeyEnv || "OPENAI_API_KEY",
    model: opts.model || null,
    effort: opts.effort || null,
    description: opts.description || `上游 API 注入本机 Codex (${opts.baseUrl || "OpenAI"})`,
    updatedAt: new Date().toISOString(),
  };
  if (opts.setDefault) store.defaultProfile = name;
  saveStore(store);
  return store.profiles[name];
}

/**
 * Mode 1: Direct API Sub-Agent / Worker (`direct_api`)
 * Calls OpenAI-compatible Responses or Chat Completions API directly from Node (no `codex` CLI required).
 */
export function addDirectApiProfile(name, opts = {}) {
  assertSafeId(name, "profile name");
  if (!opts.apiKey && !opts.apiKeyEnv) {
    throw new Error("Direct API profile requires either apiKey or apiKeyEnv");
  }
  if (!opts.model) {
    throw new Error("Direct API profile requires a model name (e.g. gpt-6.1-sol or gpt-4.1)");
  }
  const wireApi = opts.wireApi || "chat";
  if (wireApi !== "chat" && wireApi !== "responses") {
    throw new Error("Direct API wireApi must be 'chat' or 'responses'");
  }
  const store = loadStore();
  store.profiles[name] = {
    name,
    kind: "direct_api",
    baseUrl: opts.baseUrl || "https://api.openai.com/v1",
    wireApi,
    apiKey: opts.apiKey || null,
    apiKeyEnv: opts.apiKeyEnv || "OPENAI_API_KEY",
    model: opts.model,
    effort: opts.effort || null,
    description: opts.description || `直连 API 执行子代理 (${opts.baseUrl || "OpenAI"})`,
    updatedAt: new Date().toISOString(),
  };
  if (opts.setDefault) store.defaultProfile = name;
  saveStore(store);
  return store.profiles[name];
}

export function setDefaultProfile(name) {
  const store = loadStore();
  if (!store.profiles[name]) {
    throw new Error(`Profile '${name}' does not exist.`);
  }
  store.defaultProfile = name;
  saveStore(store);
  return store.defaultProfile;
}

export function removeProfile(name) {
  if (name === "default") throw new Error("Cannot remove built-in 'default' profile");
  const store = loadStore();
  if (!store.profiles[name]) return false;
  delete store.profiles[name];
  if (store.defaultProfile === name) store.defaultProfile = "default";
  saveStore(store);
  return true;
}

/**
 * Imports persistent isolated slots from `~/.codex-profiles/profiles-manifest.json` if present,
 * preserving `default` (`~/.codex`) completely untouched.
 */
export function syncSystemCodexManifest(manifestPath = path.join(os.homedir(), ".codex-profiles", "profiles-manifest.json")) {
  if (!fs.existsSync(manifestPath)) {
    return { synced: 0, profiles: [] };
  }
  const manifest = readJsonSafe(manifestPath, null);
  const slots = Array.isArray(manifest?.isolated_slots) ? manifest.isolated_slots : [];
  const imported = [];
  for (const s of slots) {
    if (!s?.profile || !s?.codex_home) continue;
    const p = addLocalHomeProfile(s.profile, s.codex_home, {
      model: s.model || "gpt-6.1-sol",
      effort: s.effort || "medium",
      description: `独立物理隔离槽位 (${s.sub2api_group || s.profile}${s.email ? ` · ${s.email}` : ""})`,
    });
    imported.push(p);
  }
  return { synced: imported.length, profiles: imported };
}

export function resolveProfileApiKey(profile) {
  const keyEnvName = profile.apiKeyEnv || "OPENAI_API_KEY";
  const resolved = profile.apiKey || process.env[keyEnvName];
  if (!resolved) {
    throw new Error(
      `Profile '${profile.name}' has no API key configured (env '${keyEnvName}' is unset).`
    );
  }
  return { key: resolved, keyEnvName };
}

function tomlString(value) {
  return JSON.stringify(String(value));
}

/**
 * Builds child process env and extra CLI args for spawning `codex app-server --stdio`
 * for `local_account` and `upstream_codex` profiles.
 */
export function buildCodexSpawnConfig(profileName, cwd = null) {
  const profile = getProfile(profileName);
  const env = { ...process.env };
  const extraArgs = [];

  if (profile.kind === "local_account") {
    env.CODEX_HOME = profile.codexHome;
  } else if (profile.kind === "upstream_codex") {
    ensureDir(profile.codexHome, 0o700);
    env.CODEX_HOME = profile.codexHome;
    const { key: resolvedKey, keyEnvName } = resolveProfileApiKey(profile);
    const envVarName = "YOPO_CODEX_API_KEY";
    env[envVarName] = resolvedKey;
    if (keyEnvName === "OPENAI_API_KEY") {
      env.OPENAI_API_KEY = resolvedKey;
    }

    const providerId = "yopo_api";
    const baseUrl = String(profile.baseUrl || "https://api.openai.com/v1").replace(/\/+$/, "");
    const wireApi = "responses";
    const lines = [
      `model_provider = ${tomlString(providerId)}`,
      profile.model ? `model = ${tomlString(profile.model)}` : null,
      profile.effort ? `model_reasoning_effort = ${tomlString(profile.effort)}` : null,
      "",
      "[features]",
      "api_key_model_discovery = true",
      "",
      `[model_providers.${providerId}]`,
      `name = ${tomlString(`YOPO Upstream (${profile.name})`)}`,
      `base_url = ${tomlString(baseUrl)}`,
      `model_catalog_url = ${tomlString(`${baseUrl}/models`)}`,
      `env_key = ${tomlString(envVarName)}`,
      `wire_api = ${tomlString(wireApi)}`,
      "requires_openai_auth = false",
      cwd ? "" : null,
      cwd ? `[projects.${tomlString(path.resolve(cwd))}]` : null,
      cwd ? 'trust_level = "trusted"' : null,
    ].filter((x) => x !== null);

    writeFileAtomic(path.join(profile.codexHome, "config.toml"), lines.join("\n") + "\n", 0o600);
  } else {
    throw new Error(
      `Profile '${profile.name}' has kind '${profile.kind}' (uses Direct API Worker, not codex CLI).`
    );
  }

  return { profile, env, extraArgs };
}
