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

function loadStore() {
  return readJsonSafe(getProfilesPath(), {
    version: 1,
    defaultProfile: "default",
    profiles: {
      default: {
        name: "default",
        kind: "local_home",
        codexHome: path.join(os.homedir(), ".codex"),
        description: "Default local ~/.codex persistent login",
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
  return Object.values(store.profiles).map((p) => {
    const safe = { ...p };
    if (safe.apiKey) {
      safe.apiKeyConfigured = true;
      safe.apiKeyPreview = `${safe.apiKey.slice(0, 6)}...${safe.apiKey.slice(-4)}`;
      delete safe.apiKey;
    }
    if (safe.kind === "local_home") {
      const homeDir = safe.codexHome || path.join(os.homedir(), ".codex");
      safe.authExists = fs.existsSync(path.join(homeDir, "auth.json"));
    }
    safe.isDefault = store.defaultProfile === safe.name;
    return safe;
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
  return profile;
}

export function addLocalHomeProfile(name, codexHome, opts = {}) {
  assertSafeId(name, "profile name");
  const resolvedHome = path.resolve(
    codexHome.startsWith("~/") ? path.join(os.homedir(), codexHome.slice(2)) : codexHome
  );
  ensureDir(resolvedHome, 0o700);
  const store = loadStore();
  store.profiles[name] = {
    name,
    kind: "local_home",
    codexHome: resolvedHome,
    model: opts.model || null,
    effort: opts.effort || null,
    description: opts.description || `Persistent local CODEX_HOME profile (${resolvedHome})`,
    updatedAt: new Date().toISOString(),
  };
  if (opts.setDefault) store.defaultProfile = name;
  saveStore(store);
  return store.profiles[name];
}

export function addApiProfile(name, opts = {}) {
  assertSafeId(name, "profile name");
  if (!opts.apiKey && !opts.apiKeyEnv) {
    throw new Error("API profile requires either apiKey or apiKeyEnv");
  }
  const store = loadStore();
  const isolatedHome = path.join(getStateDir(), "api-homes", name);
  ensureDir(isolatedHome, 0o700);

  store.profiles[name] = {
    name,
    kind: "api",
    codexHome: isolatedHome,
    baseUrl: opts.baseUrl || "https://api.openai.com/v1",
    apiKey: opts.apiKey || null,
    apiKeyEnv: opts.apiKeyEnv || "OPENAI_API_KEY",
    model: opts.model || null,
    effort: opts.effort || null,
    description: opts.description || `API profile (${opts.baseUrl || "OpenAI Official"})`,
    updatedAt: new Date().toISOString(),
  };
  if (opts.setDefault) store.defaultProfile = name;
  saveStore(store);
  return store.profiles[name];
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

function tomlString(value) {
  return JSON.stringify(String(value));
}

/**
 * Builds child process env and extra `-c` CLI args for spawning `codex app-server --stdio`
 * for the selected profile, completely isolating state across profiles and writing TOML atomically.
 */
export function buildCodexSpawnConfig(profileName) {
  const profile = getProfile(profileName);
  const env = { ...process.env };
  const extraArgs = [];

  if (profile.kind === "local_home") {
    env.CODEX_HOME = profile.codexHome;
  } else if (profile.kind === "api") {
    ensureDir(profile.codexHome, 0o700);
    env.CODEX_HOME = profile.codexHome;
    const keyEnvName = profile.apiKeyEnv || "OPENAI_API_KEY";
    const resolvedKey = profile.apiKey || process.env[keyEnvName];
    if (!resolvedKey) {
      throw new Error(
        `API profile '${profile.name}' has no API key (env '${keyEnvName}' is unset).`
      );
    }
    const envVarName = "YOPO_CODEX_API_KEY";
    env[envVarName] = resolvedKey;
    if (keyEnvName === "OPENAI_API_KEY") {
      env.OPENAI_API_KEY = resolvedKey;
    }

    const providerId = "yopo_api";
    const baseUrl = String(profile.baseUrl || "https://api.openai.com/v1").replace(/\/+$/, "");
    const lines = [
      `model_provider = ${tomlString(providerId)}`,
      profile.model ? `model = ${tomlString(profile.model)}` : null,
      profile.effort ? `model_reasoning_effort = ${tomlString(profile.effort)}` : null,
      "",
      `[model_providers.${providerId}]`,
      `name = ${tomlString(`YOPO API (${profile.name})`)}`,
      `base_url = ${tomlString(baseUrl)}`,
      `env_key = ${tomlString(envVarName)}`,
      `wire_api = "responses"`,
    ].filter((x) => x !== null);

    writeFileAtomic(path.join(profile.codexHome, "config.toml"), lines.join("\n") + "\n", 0o600);
  }

  return { profile, env, extraArgs };
}
