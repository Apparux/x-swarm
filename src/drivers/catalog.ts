import { execFile } from 'node:child_process';
import { accessSync, closeSync, constants, lstatSync, mkdirSync, openSync, readSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import {
  DRIVER_CLI_EFFORTS, EFFORT_LEVELS, isEffortLevel,
  type DriverName, type EffortLevel,
} from './types.ts';

export interface ModelCapability {
  id: string;
  label: string;
  efforts: EffortLevel[];
  default_effort: EffortLevel | null;
  effort_descriptions?: Record<string, string>;
  embedded_effort?: EffortLevel | null;
  family?: string | null;
  variants?: Record<string, string>;
  target_model?: string | null;
  is_default?: boolean;
}

export interface DriverCapability {
  driver: DriverName;
  installed: boolean;
  default_model: string | null;
  default_model_label: string | null;
  default_effort: EffortLevel | null;
  config_effort?: EffortLevel | null;
  cli_efforts: EffortLevel[];
  models: ModelCapability[];
  source: string;
  refreshing: boolean;
  updated_at: string | null;
  error: string | null;
}

export interface ResolvedEffectiveEffort {
  effective_effort: EffortLevel | null;
  effort_source: 'explicit' | 'embedded' | 'config' | 'model_default' | 'unknown';
  effort_warning: string | null;
}

export interface CatalogSnapshot {
  drivers: Record<DriverName, DriverCapability>;
  generated_at: string;
}

export interface CatalogOptions {
  codexHome?: string;
  claudeDir?: string;
  agySettingsPath?: string;
  agyCachePath?: string;
  agyCacheTtlMs?: number;
  runAgyModels?: () => Promise<string>;
  checkInstalled?: (bin: DriverName) => boolean;
  forceRefresh?: boolean;
  waitForRefresh?: boolean;
}

const DEFAULT_AGY_TTL_MS = 10 * 60 * 1000;
const MAX_CONFIG_BYTES = 4 * 1024 * 1024;
const AGY_EMBEDDED_EFFORT_ORDER: readonly EffortLevel[] = ['none', 'low', 'medium', 'high', 'xhigh', 'max'];
const AGY_MODEL_LINE_RE = /^([a-z0-9][a-z0-9._-]+)(?:\t+|\s{2,})(.+?)$/;
const AGY_EFFORT_ID_RE = /^(.+)-(none|low|medium|high|xhigh|max)$/;
const AGY_EFFORT_LABEL_RE = /\((none|low|medium|high|xhigh|max)\)\s*$/i;

type AgyCacheEntry = {
  fetched_at: string;
  models: Array<{ id: string; label: string }>;
};

const agyMemCache = new Map<string, AgyCacheEntry>();
const agyInFlight = new Map<string, Promise<AgyCacheEntry | null>>();
const textFileCache = new Map<string, { sig: string; text: string | null }>();
const jsonFileCache = new Map<string, { sig: string; value: unknown }>();
const installedCache = new Map<string, { at: number; ok: boolean }>();
const INSTALLED_TTL_MS = 10_000;

const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false });
const statBig = (path: string) => lstatSync(path, { throwIfNoEntry: false, bigint: true });
const fileSig = (info: { ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint }) =>
  `${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;

function readSafeText(path: string, maxBytes = MAX_CONFIG_BYTES): string | null {
  try {
    const info = statBig(path);
    if (!info || !info.isFile() || info.nlink !== 1n || info.size > BigInt(maxBytes)) {
      textFileCache.delete(path);
      return null;
    }
    const sig = fileSig(info);
    const hit = textFileCache.get(path);
    if (hit && hit.sig === sig) return hit.text;
    const bytes = Buffer.alloc(Math.min(Number(info.size) + 1, maxBytes + 1));
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let n = 0;
    try {
      for (let k; n < bytes.length && (k = readSync(fd, bytes, n, bytes.length - n, null));) n += k;
    } finally {
      closeSync(fd);
    }
    if (n > maxBytes) return null;
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, n));
    if (textFileCache.size > 32) textFileCache.clear();
    textFileCache.set(path, { sig, text });
    return text;
  } catch {
    textFileCache.delete(path);
    return null;
  }
}

function readSafeJson<T = Record<string, unknown>>(path: string, maxBytes = MAX_CONFIG_BYTES): T | null {
  const info = statBig(path);
  if (!info || !info.isFile() || info.nlink !== 1n || info.size > BigInt(maxBytes)) {
    jsonFileCache.delete(path);
    return null;
  }
  const sig = fileSig(info);
  const hit = jsonFileCache.get(path);
  if (hit && hit.sig === sig) return hit.value as T | null;
  const raw = readSafeText(path, maxBytes);
  if (!raw) {
    jsonFileCache.delete(path);
    return null;
  }
  try {
    const parsed = JSON.parse(raw);
    const val = parsed && typeof parsed === 'object' ? parsed : null;
    if (jsonFileCache.size > 32) jsonFileCache.clear();
    jsonFileCache.set(path, { sig, value: val });
    return val as T | null;
  } catch {
    jsonFileCache.delete(path);
    return null;
  }
}

function writeSafeJson(path: string, data: unknown) {
  let tmp: string | null = null;
  try {
    const dir = dirname(path);
    const dirInfo = stat(dir);
    if (dirInfo && !dirInfo.isDirectory()) return;
    mkdirSync(dir, { recursive: true });
    const existing = stat(path);
    if (existing && (!existing.isFile() || existing.nlink !== 1)) return;
    tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
    renameSync(tmp, path);
    tmp = null;
  } catch {
    if (tmp) {
      try { rmSync(tmp, { force: true }); } catch { /* ignore */ }
    }
    // Cache persistence is best-effort and never blocks catalog discovery.
  }
}

function defaultCheckInstalled(bin: DriverName): boolean {
  const rawPath = process.env.PATH ?? '';
  const key = `${rawPath}\0${bin}`;
  const now = Date.now();
  const cached = installedCache.get(key);
  if (cached && now - cached.at < INSTALLED_TTL_MS) return cached.ok;
  let ok = false;
  for (const dir of rawPath.split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, bin);
    try {
      const info = statSync(candidate, { throwIfNoEntry: false });
      if (info?.isFile()) {
        accessSync(candidate, constants.X_OK);
        ok = true;
        break;
      }
    } catch { /* ignore */ }
  }
  if (installedCache.size > 32) installedCache.clear();
  installedCache.set(key, { at: now, ok });
  return ok;
}

function sortEfforts(values: Iterable<EffortLevel>): EffortLevel[] {
  const set = new Set(values);
  return EFFORT_LEVELS.filter(level => set.has(level));
}

function toEffort(value: unknown): EffortLevel | null {
  if (typeof value !== 'string') return null;
  const norm = value.trim().toLowerCase();
  return isEffortLevel(norm) ? norm : null;
}

function parseTomlStringValue(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const quote = trimmed[0];
  if (quote === '"' || quote === "'") {
    let out = '';
    for (let i = 1; i < trimmed.length; i++) {
      const ch = trimmed[i];
      if (quote === '"' && ch === '\\' && i + 1 < trimmed.length) {
        out += trimmed[++i];
        continue;
      }
      if (ch === quote) return out;
      out += ch;
    }
    return null;
  }
  const bare = trimmed.split('#', 1)[0].trim();
  return bare || null;
}

export function parseCodexConfigToml(raw: string): { model: string | null; effort: EffortLevel | null } {
  let model: string | null = null;
  let effort: EffortLevel | null = null;
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (trimmed.startsWith('[')) break; // Stop at the first [section]; only read top-level defaults.
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    const val = parseTomlStringValue(trimmed.slice(eq + 1));
    if (key === 'model' && val) model = val;
    else if (key === 'model_reasoning_effort') effort = toEffort(val);
  }
  return { model, effort };
}

export function parseAgyModelsOutput(raw: string): Array<{ id: string; label: string }> {
  const cleaned = raw.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');
  const seen = new Set<string>();
  const items: Array<{ id: string; label: string }> = [];
  for (const rawLine of cleaned.split('\n')) {
    // Strip terminal spinner updates separated by CR, keeping the final rendered segment.
    const segment = rawLine.includes('\r') ? rawLine.slice(rawLine.lastIndexOf('\r') + 1) : rawLine;
    const line = segment.trim();
    if (!line || line.startsWith('Usage:') || line.startsWith('Error:')) continue;
    const match = AGY_MODEL_LINE_RE.exec(line);
    if (!match) continue;
    const id = match[1].trim();
    const label = match[2].trim();
    if (!id || !label || seen.has(id)) continue;
    seen.add(id);
    items.push({ id, label });
  }
  return items;
}

function buildAgyModels(rawItems: Array<{ id: string; label: string }>): ModelCapability[] {
  const families = new Map<string, { efforts: Set<EffortLevel>; variants: Record<string, string> }>();
  const tagged = rawItems.map(item => {
    const idMatch = AGY_EFFORT_ID_RE.exec(item.id);
    const labelMatch = AGY_EFFORT_LABEL_RE.exec(item.label);
    const idEffort = idMatch ? toEffort(idMatch[2]) : null;
    const labelEffort = labelMatch ? toEffort(labelMatch[1]) : null;
    const embedded = idEffort && labelEffort && idEffort === labelEffort ? idEffort : null;
    const family = embedded && idMatch ? idMatch[1] : null;
    if (family && embedded) {
      let group = families.get(family);
      if (!group) {
        group = { efforts: new Set(), variants: {} };
        families.set(family, group);
      }
      group.efforts.add(embedded);
      group.variants[embedded] = item.id;
    }
    return { ...item, family, embedded };
  });

  return tagged.map(item => {
    const group = item.family ? families.get(item.family) : null;
    const efforts = group
      ? AGY_EMBEDDED_EFFORT_ORDER.filter(level => group.efforts.has(level))
      : [];
    return {
      id: item.id,
      label: item.label,
      efforts,
      default_effort: item.embedded,
      embedded_effort: item.embedded,
      family: item.family,
      variants: group ? { ...group.variants } : undefined,
    };
  });
}

function discoverCodex(options: CatalogOptions, installed: boolean): DriverCapability {
  const codexHome = options.codexHome || process.env.CODEX_HOME || join(homedir(), '.codex');
  const configPath = join(codexHome, 'config.toml');
  const cachePath = join(codexHome, 'models_cache.json');
  const configText = readSafeText(configPath, 512 * 1024);
  const cfg = configText ? parseCodexConfigToml(configText) : { model: null, effort: null };
  const cache = readSafeJson<{
    fetched_at?: unknown;
    models?: Array<{
      slug?: unknown;
      display_name?: unknown;
      visibility?: unknown;
      priority?: unknown;
      default_reasoning_level?: unknown;
      supported_reasoning_levels?: Array<string | { effort?: unknown; description?: unknown }>;
    }>;
  }>(cachePath);

  const models: ModelCapability[] = [];
  const allEfforts = new Set<EffortLevel>();
  const rawModels = Array.isArray(cache?.models) ? cache.models : [];
  const sorted = [...rawModels]
    .filter(m => typeof m?.slug === 'string' && m.slug.trim())
    .sort((a, b) => {
      const pa = typeof a.priority === 'number' ? a.priority : 999;
      const pb = typeof b.priority === 'number' ? b.priority : 999;
      return pa - pb;
    });

  for (const m of sorted) {
    const id = String(m.slug).trim();
    const visible = m.visibility !== 'hide' || id === cfg.model;
    const levels = Array.isArray(m.supported_reasoning_levels) ? m.supported_reasoning_levels : [];
    const efforts: EffortLevel[] = [];
    const descriptions: Record<string, string> = {};
    for (const item of levels) {
      const level = toEffort(typeof item === 'string' ? item : item?.effort);
      if (!level || !DRIVER_CLI_EFFORTS.codex.includes(level)) continue;
      if (!efforts.includes(level)) efforts.push(level);
      allEfforts.add(level);
      if (typeof item === 'object' && item && typeof item.description === 'string' && item.description.trim()) {
        descriptions[level] = item.description.trim();
      }
    }
    if (!visible) continue;
    const label = typeof m.display_name === 'string' && m.display_name.trim() ? m.display_name.trim() : id;
    const modelDefaultEffort = toEffort(m.default_reasoning_level);
    models.push({
      id,
      label,
      efforts: efforts.length ? efforts : ['low', 'medium', 'high', 'xhigh', 'max'],
      default_effort: modelDefaultEffort,
      effort_descriptions: Object.keys(descriptions).length ? descriptions : undefined,
      is_default: cfg.model === id,
    });
  }

  if (cfg.model && !models.some(m => m.id === cfg.model)) {
    models.unshift({
      id: cfg.model,
      label: cfg.model,
      efforts: allEfforts.size ? sortEfforts(allEfforts) : ['low', 'medium', 'high', 'xhigh', 'max'],
      default_effort: cfg.effort,
      is_default: true,
    });
  }

  const matchedDefault = cfg.model ? models.find(m => m.id === cfg.model) : null;
  const fallbackCodexEfforts: EffortLevel[] = ['low', 'medium', 'high', 'xhigh', 'max'];
  const cliEfforts: EffortLevel[] = allEfforts.size ? sortEfforts(allEfforts) : fallbackCodexEfforts;
  const sources = [cache ? 'models_cache.json' : null, configText ? 'config.toml' : null].filter(Boolean);
  return {
    driver: 'codex',
    installed,
    default_model: cfg.model,
    default_model_label: matchedDefault?.label ?? cfg.model,
    default_effort: cfg.effort ?? matchedDefault?.default_effort ?? null,
    config_effort: cfg.effort,
    cli_efforts: cliEfforts,
    models,
    source: sources.length ? `~/.codex/${sources.join(' + ')}` : 'fallback',
    refreshing: false,
    updated_at: typeof cache?.fetched_at === 'string' ? cache.fetched_at : null,
    error: null,
  };
}

function discoverClaude(options: CatalogOptions, installed: boolean): DriverCapability {
  const claudeDir = options.claudeDir || process.env.X_SWARM_CLAUDE_DIR || join(homedir(), '.claude');
  const baseSettings = readSafeJson<Record<string, unknown>>(join(claudeDir, 'settings.json'), 512 * 1024);
  const localSettings = readSafeJson<Record<string, unknown>>(join(claudeDir, 'settings.local.json'), 512 * 1024);

  // Whitelist-only extraction: NEVER read or expose ANTHROPIC_AUTH_TOKEN, API keys, or base URLs.
  const extractEnv = (obj: Record<string, unknown> | null) => {
    const out: Record<string, string> = {};
    const raw = obj?.env;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof v !== 'string' || !v.trim()) continue;
      if (k === 'ANTHROPIC_MODEL' || k === 'CLAUDE_CODE_EFFORT_LEVEL' || /^ANTHROPIC_DEFAULT_[A-Z0-9_]+_MODEL(?:_NAME)?$/.test(k)) {
        out[k] = v.trim();
      }
    }
    return out;
  };
  const extractModelSettings = (obj: Record<string, unknown> | null) => {
    const out: Record<string, EffortLevel> = {};
    const raw = obj?.modelSettings;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
      const eff = toEffort((v as Record<string, unknown>).effortLevel);
      if (eff && DRIVER_CLI_EFFORTS.claude.includes(eff)) out[k.trim().toLowerCase()] = eff;
    }
    return out;
  };

  const env = { ...extractEnv(baseSettings), ...extractEnv(localSettings) };
  const modelSettings = { ...extractModelSettings(baseSettings), ...extractModelSettings(localSettings) };
  const rawDefaultModel = typeof localSettings?.model === 'string' && localSettings.model.trim()
    ? localSettings.model.trim()
    : typeof baseSettings?.model === 'string' && baseSettings.model.trim()
      ? baseSettings.model.trim()
      : env.ANTHROPIC_MODEL ?? null;
  const globalEffort = toEffort(localSettings?.effortLevel)
    ?? toEffort(baseSettings?.effortLevel)
    ?? toEffort(env.CLAUDE_CODE_EFFORT_LEVEL);
  const validGlobalEffort = globalEffort && DRIVER_CLI_EFFORTS.claude.includes(globalEffort) ? globalEffort : null;

  const aliasTargets = new Map<string, string>();
  const aliasNames = new Map<string, string>();
  for (const [key, val] of Object.entries(env)) {
    const nameMatch = /^ANTHROPIC_DEFAULT_([A-Z0-9_]+)_MODEL_NAME$/.exec(key);
    if (nameMatch) {
      aliasNames.set(nameMatch[1].toLowerCase(), val);
      continue;
    }
    const modelMatch = /^ANTHROPIC_DEFAULT_([A-Z0-9_]+)_MODEL$/.exec(key);
    if (modelMatch) aliasTargets.set(modelMatch[1].toLowerCase(), val);
  }

  const orderedIds: string[] = [];
  const pushUnique = (id: string) => {
    if (id && !orderedIds.includes(id)) orderedIds.push(id);
  };

  const knownAliases = new Set<string>([...aliasTargets.keys(), ...aliasNames.keys(), ...Object.keys(modelSettings), 'opus', 'sonnet', 'haiku']);
  const normalizedDefault = rawDefaultModel
    ? (knownAliases.has(rawDefaultModel.toLowerCase()) ? rawDefaultModel.toLowerCase() : rawDefaultModel)
    : null;

  if (normalizedDefault) pushUnique(normalizedDefault);
  for (const alias of aliasTargets.keys()) pushUnique(alias);
  for (const alias of Object.keys(modelSettings)) pushUnique(alias);
  for (const standard of ['opus', 'sonnet', 'haiku']) pushUnique(standard);
  if (env.ANTHROPIC_MODEL && env.ANTHROPIC_MODEL !== normalizedDefault) pushUnique(env.ANTHROPIC_MODEL);

  const cliEfforts = [...DRIVER_CLI_EFFORTS.claude];
  const models: ModelCapability[] = orderedIds.map(id => {
    const key = id.toLowerCase();
    const target = aliasNames.get(key) ?? aliasTargets.get(key) ?? null;
    const label = target && target !== id ? `${id} → ${target}` : id;
    const defaultEffort = modelSettings[key] ?? validGlobalEffort;
    return {
      id,
      label,
      efforts: cliEfforts,
      default_effort: defaultEffort,
      target_model: target,
      is_default: normalizedDefault === id,
    };
  });

  const matchedDefault = normalizedDefault ? models.find(m => m.id === normalizedDefault) : null;
  const hasFiles = Boolean(baseSettings || localSettings);
  return {
    driver: 'claude',
    installed,
    default_model: normalizedDefault,
    default_model_label: matchedDefault?.label ?? normalizedDefault,
    default_effort: matchedDefault?.default_effort ?? validGlobalEffort,
    config_effort: validGlobalEffort,
    cli_efforts: cliEfforts,
    models,
    source: hasFiles ? '~/.claude/settings.json' : 'fallback',
    refreshing: false,
    updated_at: null,
    error: null,
  };
}

function runDefaultAgyModels(background = false): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile('agy', ['models'], {
      encoding: 'utf8',
      maxBuffer: 1024 * 1024,
    }, (error, stdout) => {
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(stdout);
    });
    const timer = setTimeout(() => {
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
    }, 12000);
    if (background) {
      child.unref();
      (child.stdin as unknown as { unref?: () => void } | null)?.unref?.();
      (child.stdout as unknown as { unref?: () => void } | null)?.unref?.();
      (child.stderr as unknown as { unref?: () => void } | null)?.unref?.();
      timer.unref();
    }
  });
}

function readAgyCache(cachePath: string): AgyCacheEntry | null {
  const mem = agyMemCache.get(cachePath);
  if (mem) return mem;
  const raw = readSafeJson<{ fetched_at?: unknown; models?: unknown }>(cachePath, 512 * 1024);
  if (!raw || typeof raw.fetched_at !== 'string' || !Array.isArray(raw.models)) return null;
  const models = raw.models.filter(
    (item): item is { id: string; label: string } =>
      Boolean(item && typeof item === 'object' && typeof (item as { id?: unknown }).id === 'string' && typeof (item as { label?: unknown }).label === 'string'),
  );
  if (!models.length) return null;
  const entry: AgyCacheEntry = { fetched_at: raw.fetched_at, models };
  agyMemCache.set(cachePath, entry);
  return entry;
}

function refreshAgyModels(cachePath: string, runner: () => Promise<string>): Promise<AgyCacheEntry | null> {
  const existing = agyInFlight.get(cachePath);
  if (existing) return existing;
  const task = (async () => {
    try {
      const stdout = await runner();
      const models = parseAgyModelsOutput(stdout);
      if (!models.length) return null;
      const entry: AgyCacheEntry = { fetched_at: new Date().toISOString(), models };
      agyMemCache.set(cachePath, entry);
      writeSafeJson(cachePath, entry);
      return entry;
    } catch {
      return null;
    } finally {
      agyInFlight.delete(cachePath);
    }
  })();
  agyInFlight.set(cachePath, task);
  return task;
}

function buildAgyCapability(
  installed: boolean,
  rawSettingsModel: string | null,
  rawSettingsEffort: EffortLevel | null,
  cached: AgyCacheEntry | null,
  hasSettings: boolean,
  refreshing: boolean,
  error: string | null,
): DriverCapability {
  const models = cached ? buildAgyModels(cached.models) : [];
  let defaultModel: string | null = null;
  let defaultModelLabel: string | null = rawSettingsModel;
  let defaultEffort: EffortLevel | null = rawSettingsEffort;

  if (rawSettingsModel) {
    const matched = models.find(
      m => m.id === rawSettingsModel
        || m.id.toLowerCase() === rawSettingsModel.toLowerCase()
        || m.label.toLowerCase() === rawSettingsModel.toLowerCase(),
    );
    if (matched) {
      matched.is_default = true;
      defaultModel = matched.id;
      defaultModelLabel = matched.label;
      defaultEffort = matched.embedded_effort ?? rawSettingsEffort ?? null;
    } else {
      const labelEffort = AGY_EFFORT_LABEL_RE.exec(rawSettingsModel);
      const idEffort = AGY_EFFORT_ID_RE.exec(rawSettingsModel);
      defaultModel = /^[a-z0-9][a-z0-9._-]+$/.test(rawSettingsModel) ? rawSettingsModel : null;
      defaultEffort = toEffort(labelEffort?.[1] ?? idEffort?.[2]) ?? rawSettingsEffort;
    }
  }

  const sources = [cached ? 'agy models' : null, hasSettings ? 'settings.json' : null].filter(Boolean);
  return {
    driver: 'agy',
    installed,
    default_model: defaultModel,
    default_model_label: defaultModelLabel,
    default_effort: defaultEffort,
    config_effort: rawSettingsEffort,
    cli_efforts: [...DRIVER_CLI_EFFORTS.agy],
    models,
    source: sources.length ? sources.join(' + ') : (installed ? 'agy (loading)' : 'unavailable'),
    refreshing,
    updated_at: cached?.fetched_at ?? null,
    error,
  };
}

function discoverAgySync(options: CatalogOptions, installed: boolean): DriverCapability {
  const settingsPath = options.agySettingsPath
    || process.env.X_SWARM_AGY_SETTINGS_PATH
    || join(homedir(), '.gemini/antigravity-cli/settings.json');
  const cachePath = options.agyCachePath
    || process.env.X_SWARM_AGY_MODELS_CACHE
    || join(homedir(), '.gemini/config/x-swarm/agy-models-cache.json');
  const settings = readSafeJson<{ model?: unknown; effort?: unknown }>(settingsPath, 256 * 1024);
  const rawSettingsModel = typeof settings?.model === 'string' && settings.model.trim() ? settings.model.trim() : null;
  const rawSettingsEffort = toEffort(settings?.effort);
  const cached = readAgyCache(cachePath);
  return buildAgyCapability(installed, rawSettingsModel, rawSettingsEffort, cached, Boolean(settings), false, null);
}

async function discoverAgy(options: CatalogOptions, installed: boolean): Promise<DriverCapability> {
  const settingsPath = options.agySettingsPath
    || process.env.X_SWARM_AGY_SETTINGS_PATH
    || join(homedir(), '.gemini/antigravity-cli/settings.json');
  const cachePath = options.agyCachePath
    || process.env.X_SWARM_AGY_MODELS_CACHE
    || join(homedir(), '.gemini/config/x-swarm/agy-models-cache.json');
  const ttlMs = options.agyCacheTtlMs ?? DEFAULT_AGY_TTL_MS;
  const foreground = Boolean(options.forceRefresh || options.waitForRefresh);
  const runner = options.runAgyModels ?? (() => runDefaultAgyModels(!foreground));

  const settings = readSafeJson<{ model?: unknown; effort?: unknown }>(settingsPath, 256 * 1024);
  const rawSettingsModel = typeof settings?.model === 'string' && settings.model.trim() ? settings.model.trim() : null;
  const rawSettingsEffort = toEffort(settings?.effort);

  let cached = readAgyCache(cachePath);
  const ageMs = cached ? Date.now() - Date.parse(cached.fetched_at) : Infinity;
  const isStale = !cached || !Number.isFinite(ageMs) || ageMs > ttlMs;
  let refreshing = false;
  let error: string | null = null;

  if (installed && (options.forceRefresh || isStale)) {
    if (options.forceRefresh || options.waitForRefresh) {
      const fresh = await refreshAgyModels(cachePath, runner);
      if (fresh) cached = fresh;
      else if (options.forceRefresh) error = 'agy models 执行失败或返回为空，保留上次缓存';
    } else {
      refreshing = true;
      void refreshAgyModels(cachePath, runner);
    }
  } else if (agyInFlight.has(cachePath)) {
    if (options.waitForRefresh) {
      const fresh = await agyInFlight.get(cachePath);
      if (fresh) cached = fresh;
    } else {
      refreshing = true;
    }
  }

  return buildAgyCapability(installed, rawSettingsModel, rawSettingsEffort, cached, Boolean(settings), refreshing, error);
}

export function discoverLocalCatalogSync(options: CatalogOptions = {}): CatalogSnapshot {
  const check = options.checkInstalled ?? defaultCheckInstalled;
  return {
    drivers: {
      agy: discoverAgySync(options, check('agy')),
      claude: discoverClaude(options, check('claude')),
      codex: discoverCodex(options, check('codex')),
    },
    generated_at: new Date().toISOString(),
  };
}

export function resolveEffectiveEffort(
  spec: { driver: DriverName; model?: string | null; effort?: EffortLevel | null },
  cap?: DriverCapability | null,
): ResolvedEffectiveEffort {
  if (spec.effort) {
    return { effective_effort: spec.effort, effort_source: 'explicit', effort_warning: null };
  }
  const modelId = spec.model?.trim() || null;
  const exact = modelId ? cap?.models.find(m => m.id === modelId) ?? null : null;
  const defaultModelCap = !modelId && cap?.default_model
    ? cap.models.find(m => m.id === cap.default_model) ?? null
    : null;
  const active = exact ?? defaultModelCap;

  if (spec.driver === 'agy') {
    if (active?.embedded_effort) {
      return { effective_effort: active.embedded_effort, effort_source: 'embedded', effort_warning: null };
    }
    if (modelId) {
      const idEffort = AGY_EFFORT_ID_RE.exec(modelId);
      const parsed = toEffort(idEffort?.[2]);
      if (parsed) return { effective_effort: parsed, effort_source: 'embedded', effort_warning: null };
    }
    const cfg = cap?.config_effort !== undefined ? cap.config_effort : (!modelId ? cap?.default_effort ?? null : null);
    return { effective_effort: cfg, effort_source: cfg ? 'config' : 'unknown', effort_warning: null };
  }

  if (spec.driver === 'codex') {
    const configEffort = cap?.config_effort !== undefined ? cap.config_effort : cap?.default_effort ?? null;
    if (configEffort && (!active?.efforts?.length || active.efforts.includes(configEffort))) {
      return { effective_effort: configEffort, effort_source: 'config', effort_warning: null };
    }
    const modelDefault = active?.default_effort ?? (!modelId ? cap?.default_effort ?? null : null);
    if (modelDefault) {
      const modelLabel = modelId || cap?.default_model || '当前 Codex 模型';
      const effortWarning = (modelDefault === 'low' || modelDefault === 'minimal')
        ? `未显式指定 effort 且 ~/.codex/config.toml 顶层未设置 model_reasoning_effort，${modelLabel} 将按模型默认值回退为 ${modelDefault}；建议在成员/候选池中显式指定 effort（如 high/xhigh）或在 ~/.codex/config.toml 顶层配置 model_reasoning_effort。`
        : null;
      return { effective_effort: modelDefault, effort_source: 'model_default', effort_warning: effortWarning };
    }
    return { effective_effort: null, effort_source: 'unknown', effort_warning: null };
  }

  const claudeEffort = active?.default_effort
    ?? (cap?.config_effort !== undefined ? cap.config_effort : cap?.default_effort ?? null);
  return { effective_effort: claudeEffort, effort_source: claudeEffort ? 'config' : 'unknown', effort_warning: null };
}

export async function discoverCatalog(options: CatalogOptions = {}): Promise<CatalogSnapshot> {
  const check = options.checkInstalled ?? defaultCheckInstalled;
  const [agy, claude, codex] = await Promise.all([
    discoverAgy(options, check('agy')),
    Promise.resolve(discoverClaude(options, check('claude'))),
    Promise.resolve(discoverCodex(options, check('codex'))),
  ]);
  return {
    drivers: { agy, claude, codex },
    generated_at: new Date().toISOString(),
  };
}

export function clearCatalogCacheForTests() {
  agyMemCache.clear();
  agyInFlight.clear();
  textFileCache.clear();
  jsonFileCache.clear();
  installedCache.clear();
}
