import { closeSync, constants, lstatSync, mkdirSync, openSync, readSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, sep } from 'node:path';
import { z } from '../vendor/zod.mjs';
import { BoardError } from '../db/board.ts';
import {
  DRIVER_CLI_EFFORTS, hasAgyEmbeddedEffortConflict, isEffortSupportedByDriver,
  type DriverName, type EffortLevel,
} from '../drivers/types.ts';
import { driverSchema, effortSchema, refineDriverEffort } from './preset.ts';

export type AgentRole = 'coordinator' | 'worker' | 'verifier';
export type AgentDefaults = { driver: DriverName; model: string | null; effort: EffortLevel | null };
export type AgentProfile = {
  id: string;
  label: string | null;
  driver: DriverName;
  model: string | null;
  effort: EffortLevel | null;
  roles: AgentRole[];
  specialty: string | null;
  enabled: boolean;
};
export type RoleDefaults = {
  coordinator: AgentDefaults;
  coordinator_profile_id: string | null;
  worker_pool: AgentDefaults[];
  verifier: AgentDefaults;
  agent_pool: AgentProfile[];
};

export const profileIdPattern = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const agentRoleSchema = z.enum(['coordinator', 'worker', 'verifier']);
const normalizeOptionalText = (value: unknown) => (typeof value === 'string' && !value.trim() ? null : value);

const agentSpec = z.strictObject({
  driver: driverSchema,
  model: z.preprocess(normalizeOptionalText, z.string().trim().min(1).nullable().default(null)),
  effort: z.preprocess(normalizeOptionalText, effortSchema.nullable().default(null)),
}).superRefine(refineDriverEffort);

export const agentProfileSchema = z.strictObject({
  id: z.string().trim().regex(profileIdPattern, 'Profile ID must match /^[a-z0-9][a-z0-9_-]{0,31}$/'),
  label: z.preprocess(normalizeOptionalText, z.string().trim().min(1).max(64).nullable().default(null)),
  driver: driverSchema,
  model: z.preprocess(normalizeOptionalText, z.string().trim().min(1).nullable().default(null)),
  effort: z.preprocess(normalizeOptionalText, effortSchema.nullable().default(null)),
  roles: z.array(agentRoleSchema).min(1).max(3).transform(roles => Array.from(new Set(roles))),
  specialty: z.preprocess(normalizeOptionalText, z.string().trim().min(1).max(240).nullable().default(null)),
  enabled: z.boolean().default(true),
}).superRefine(refineDriverEffort);

const toAgentDefaults = (spec: Pick<AgentDefaults, 'driver' | 'model' | 'effort'>): AgentDefaults => ({
  driver: spec.driver,
  model: spec.model ?? null,
  effort: spec.effort ?? null,
});

const sameAgentSpec = (a: AgentDefaults, b: AgentDefaults) =>
  a.driver === b.driver && (a.model ?? null) === (b.model ?? null) && (a.effort ?? null) === (b.effort ?? null);

const DEFAULT_SPECIALTIES: Record<DriverName, { label: string; specialty: string }> = {
  agy: { label: 'AGY (Gemini)', specialty: '统筹协调、前端 UI / 交互设计与多模态分析' },
  claude: { label: 'Claude', specialty: '复杂架构设计、跨模块统筹与高质量代码实现' },
  codex: { label: 'Codex (GPT)', specialty: '后端逻辑、算法工程、精准排障与严格红队审查' },
};

export function synthesizeAgentPool(legacy: {
  coordinator: AgentDefaults;
  worker_pool: AgentDefaults[];
  verifier: AgentDefaults;
}): { agent_pool: AgentProfile[]; coordinator_profile_id: string | null } {
  const pool: AgentProfile[] = [];
  const usedIds = new Set<string>();
  const makeId = (driver: DriverName, suffix?: string) => {
    const base = suffix ? `${driver}-${suffix}` : `${driver}-default`;
    if (!usedIds.has(base)) {
      usedIds.add(base);
      return base;
    }
    let n = 2;
    while (usedIds.has(`${driver}-${n}`)) n++;
    const id = `${driver}-${n}`;
    usedIds.add(id);
    return id;
  };
  const upsert = (spec: AgentDefaults, role: AgentRole, suffix?: string): AgentProfile => {
    const clean = toAgentDefaults(spec);
    const existing = pool.find(item => sameAgentSpec(item, clean));
    if (existing) {
      if (!existing.roles.includes(role)) existing.roles.push(role);
      return existing;
    }
    const preset = DEFAULT_SPECIALTIES[clean.driver];
    const profile: AgentProfile = {
      id: makeId(clean.driver, suffix),
      label: preset.label,
      ...clean,
      roles: [role],
      specialty: preset.specialty,
      enabled: true,
    };
    pool.push(profile);
    return profile;
  };

  // Preserve worker_pool order first so legacy index rotation stays deterministic.
  for (const w of legacy.worker_pool) upsert(w, 'worker');
  upsert(legacy.verifier, 'verifier');
  const coord = upsert(legacy.coordinator, 'coordinator');
  // Place coordinator-only profile first for cleaner visual hierarchy without affecting worker order.
  if (coord.roles.length === 1 && coord.roles[0] === 'coordinator') {
    const idx = pool.indexOf(coord);
    if (idx > 0) {
      pool.splice(idx, 1);
      pool.unshift(coord);
    }
  }
  return { agent_pool: pool, coordinator_profile_id: coord.id };
}

const rawRoleDefaultsSchema = z.strictObject({
  coordinator: agentSpec.optional(),
  coordinator_profile_id: z.preprocess(normalizeOptionalText, z.string().trim().regex(profileIdPattern).nullable().optional()),
  worker_pool: z.array(agentSpec).min(1).max(8).optional(),
  verifier: agentSpec.optional(),
  agent_pool: z.array(agentProfileSchema).min(1).max(16).optional(),
}).superRefine((val, ctx) => {
  if (val.agent_pool) {
    const seen = new Set<string>();
    let enabledCount = 0;
    for (let i = 0; i < val.agent_pool.length; i++) {
      const p = val.agent_pool[i];
      if (seen.has(p.id)) {
        ctx.addIssue({ code: 'custom', path: ['agent_pool', i, 'id'], message: `Duplicate agent profile id: ${p.id}` });
      }
      seen.add(p.id);
      if (p.enabled) enabledCount++;
    }
    if (enabledCount === 0) {
      ctx.addIssue({ code: 'custom', path: ['agent_pool'], message: 'At least one agent profile must be enabled' });
    }
    if (val.coordinator_profile_id) {
      const matched = val.agent_pool.find(p => p.id === val.coordinator_profile_id);
      if (!matched) {
        ctx.addIssue({
          code: 'custom',
          path: ['coordinator_profile_id'],
          message: `Unknown coordinator_profile_id: ${val.coordinator_profile_id}`,
        });
      } else if (!matched.enabled || !matched.roles.includes('coordinator')) {
        ctx.addIssue({
          code: 'custom',
          path: ['coordinator_profile_id'],
          message: `Coordinator profile "${matched.id}" must be enabled and include the coordinator role`,
        });
      }
    }
  } else {
    if (!val.coordinator) ctx.addIssue({ code: 'custom', path: ['coordinator'], message: 'coordinator is required' });
    if (!val.worker_pool) ctx.addIssue({ code: 'custom', path: ['worker_pool'], message: 'worker_pool is required' });
    if (!val.verifier) ctx.addIssue({ code: 'custom', path: ['verifier'], message: 'verifier is required' });
  }
});

export const roleDefaultsSchema = rawRoleDefaultsSchema.transform((val): RoleDefaults => {
  if (!val.agent_pool) {
    const coordinator = toAgentDefaults(val.coordinator!);
    const worker_pool = val.worker_pool!.map(toAgentDefaults);
    const verifier = toAgentDefaults(val.verifier!);
    const { agent_pool, coordinator_profile_id } = synthesizeAgentPool({ coordinator, worker_pool, verifier });
    return { coordinator, coordinator_profile_id, worker_pool, verifier, agent_pool };
  }

  const agent_pool = val.agent_pool.map(p => ({ ...p, roles: [...p.roles] }));
  const enabled = agent_pool.filter(p => p.enabled);
  const coordCandidates = enabled.filter(p => p.roles.includes('coordinator'));
  const workerCandidates = enabled.filter(p => p.roles.includes('worker'));
  const verifierCandidates = enabled.filter(p => p.roles.includes('verifier'));

  let coordinator_profile_id: string | null = val.coordinator_profile_id ?? null;
  let coordinator: AgentDefaults;
  if (coordinator_profile_id) {
    const picked = agent_pool.find(p => p.id === coordinator_profile_id)!;
    coordinator = toAgentDefaults(picked);
  } else if (val.coordinator) {
    coordinator = toAgentDefaults(val.coordinator);
    const matched = coordCandidates.find(p => sameAgentSpec(p, coordinator));
    coordinator_profile_id = matched ? matched.id : null;
  } else {
    const picked = coordCandidates[0] ?? enabled[0];
    coordinator = toAgentDefaults(picked);
    coordinator_profile_id = picked.roles.includes('coordinator') ? picked.id : null;
  }

  const worker_pool = workerCandidates.length
    ? workerCandidates.slice(0, 8).map(toAgentDefaults)
    : (val.worker_pool?.length ? val.worker_pool.map(toAgentDefaults) : [toAgentDefaults(enabled[0])]);
  const verifier = verifierCandidates.length
    ? toAgentDefaults(verifierCandidates[0])
    : (val.verifier ? toAgentDefaults(val.verifier) : toAgentDefaults(enabled[0]));

  return { coordinator, coordinator_profile_id, worker_pool, verifier, agent_pool };
});

export const BUILTIN_DEFAULTS: RoleDefaults = {
  coordinator: { driver: 'agy', model: null, effort: null },
  coordinator_profile_id: 'agy-default',
  worker_pool: [
    { driver: 'claude', model: null, effort: null },
    { driver: 'codex', model: null, effort: null },
  ],
  verifier: { driver: 'codex', model: null, effort: null },
  agent_pool: [
    {
      id: 'agy-default',
      label: 'AGY (Gemini)',
      driver: 'agy',
      model: null,
      effort: null,
      roles: ['coordinator', 'worker'],
      specialty: '统筹协调、前端 UI / 交互设计与多模态分析',
      enabled: true,
    },
    {
      id: 'claude-default',
      label: 'Claude',
      driver: 'claude',
      model: null,
      effort: null,
      roles: ['coordinator', 'worker', 'verifier'],
      specialty: '复杂架构设计、跨模块统筹与高质量代码实现',
      enabled: true,
    },
    {
      id: 'codex-default',
      label: 'Codex (GPT)',
      driver: 'codex',
      model: null,
      effort: null,
      roles: ['worker', 'verifier'],
      specialty: '后端逻辑、算法工程、精准排障与严格红队审查',
      enabled: true,
    },
  ],
};

const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false });
export function resolveDefaultsPath(custom?: string) {
  return custom || process.env.X_SWARM_DEFAULTS_PATH || join(homedir(), '.gemini/config/x-swarm/defaults.json');
}

export function resolveRecentWorkspacesPath(custom?: string) {
  if (custom) return custom;
  if (process.env.X_SWARM_RECENT_WORKSPACES_PATH) return process.env.X_SWARM_RECENT_WORKSPACES_PATH;
  if (process.env.X_SWARM_DEFAULTS_PATH) return join(dirname(process.env.X_SWARM_DEFAULTS_PATH), 'recent-workspaces.json');
  return join(homedir(), '.gemini/config/x-swarm/recent-workspaces.json');
}

function readSmallUtf8File(path: string, maxBytes = 16384): { ok: true; text: string } | { ok: false; missing?: boolean; error: string } {
  const info = stat(path);
  if (!info) return { ok: false, missing: true, error: 'Missing file' };
  if (!info.isFile() || info.nlink !== 1) return { ok: false, error: 'Unsafe file' };
  const bytes = Buffer.alloc(maxBytes + 1);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let n = 0;
  try { for (let k; n < bytes.length && (k = readSync(fd, bytes, n, bytes.length - n, null));) n += k; }
  finally { closeSync(fd); }
  if (n > maxBytes) return { ok: false, error: `File exceeds ${Math.round(maxBytes / 1024)} KiB` };
  return { ok: true, text: new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, n)) };
}

function writeAtomicJson(path: string, payload: unknown, label: string) {
  const dir = dirname(path);
  const dirInfo = stat(dir);
  if (dirInfo && !dirInfo.isDirectory()) throw new BoardError('INVALID_ARGUMENT', `Unsafe ${label} directory`);
  mkdirSync(dir, { recursive: true });
  const existing = stat(path);
  if (existing && (!existing.isFile() || existing.nlink !== 1)) {
    throw new BoardError('INVALID_ARGUMENT', `Unsafe ${label} file`);
  }
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n', { mode: 0o600 });
    renameSync(tmp, path);
  } catch (error) {
    try { rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw error;
  }
}

export function readRoleDefaults(customPath?: string): {
  defaults: RoleDefaults; source: 'file' | 'builtin'; error: string | null;
} {
  const path = resolveDefaultsPath(customPath);
  const fallback = () => structuredClone(BUILTIN_DEFAULTS);
  try {
    const res = readSmallUtf8File(path, 16384);
    if (!res.ok) {
      if (res.missing) return { defaults: fallback(), source: 'builtin', error: null };
      return { defaults: fallback(), source: 'builtin', error: res.error === 'Unsafe file' ? 'Unsafe defaults file' : 'defaults.json exceeds 16 KiB' };
    }
    return { defaults: roleDefaultsSchema.parse(JSON.parse(res.text)), source: 'file', error: null };
  } catch {
    return { defaults: fallback(), source: 'builtin', error: 'Invalid defaults.json' };
  }
}

export function writeRoleDefaults(input: unknown, customPath?: string): RoleDefaults {
  const parsed = roleDefaultsSchema.parse(input);
  const path = resolveDefaultsPath(customPath);
  writeAtomicJson(path, parsed, 'defaults');
  return parsed;
}

function isTempPath(path: string): boolean {
  const candidates = ['/tmp', '/private/tmp', tmpdir()];
  for (const raw of candidates) {
    let resolved = raw;
    try { resolved = realpathSync(raw); } catch { /* ignore */ }
    if (path === resolved || path.startsWith(resolved + sep)) return true;
  }
  return false;
}

function isValidBoardRepo(path: string): string | null {
  if (!isAbsolute(path) || path.includes('\0') || path.split('/').includes('..')) return null;
  try {
    const root = realpathSync(path);
    const rootStat = stat(root);
    if (!rootStat?.isDirectory()) return null;
    const git = stat(join(root, '.git'));
    const dir = stat(join(root, '.x-swarm'));
    const db = stat(join(root, '.x-swarm', 'board.db'));
    if (!(git?.isDirectory() || git?.isFile()) || !dir?.isDirectory() || !db?.isFile() || db.nlink !== 1) return null;
    return root;
  } catch {
    return null;
  }
}

export function listRecentWorkspaces(customPath?: string): string[] {
  const path = resolveRecentWorkspacesPath(customPath);
  try {
    const res = readSmallUtf8File(path, 16384);
    if (!res.ok) return [];
    const parsed = JSON.parse(res.text);
    const items = Array.isArray(parsed?.workspaces) ? parsed.workspaces : [];
    const out: string[] = [];
    const seen = new Set<string>();
    for (const raw of items) {
      if (typeof raw !== 'string') continue;
      const valid = isValidBoardRepo(raw);
      if (!valid || seen.has(valid)) continue;
      seen.add(valid);
      out.push(valid);
      if (out.length >= 12) break;
    }
    return out;
  } catch {
    return [];
  }
}

export function recordRecentWorkspace(repoRoot: string, customPath?: string): void {
  try {
    const valid = isValidBoardRepo(repoRoot);
    if (!valid) return;
    // Never pollute the user's real ~/.gemini registry with temp test repos unless explicitly redirected.
    const explicit = Boolean(customPath || process.env.X_SWARM_RECENT_WORKSPACES_PATH || process.env.X_SWARM_DEFAULTS_PATH);
    if (!explicit && isTempPath(valid)) return;
    const path = resolveRecentWorkspacesPath(customPath);
    const existing = listRecentWorkspaces(path).filter(p => p !== valid);
    const next = [valid, ...existing].slice(0, 12);
    writeAtomicJson(path, { workspaces: next }, 'recent-workspaces');
  } catch {
    /* Best-effort workspace hint persistence. */
  }
}

export function countStaleRecentWorkspaces(customPath?: string): { total: number; stale: number } {
  const path = resolveRecentWorkspacesPath(customPath);
  try {
    const res = readSmallUtf8File(path, 16384);
    if (!res.ok) return { total: 0, stale: 0 };
    const parsed = JSON.parse(res.text);
    const items = Array.isArray(parsed?.workspaces) ? parsed.workspaces : [];
    let stale = 0;
    for (const raw of items) {
      if (typeof raw !== 'string' || !isValidBoardRepo(raw)) stale++;
    }
    return { total: items.length, stale };
  } catch {
    return { total: 0, stale: 0 };
  }
}

export function pruneRecentWorkspaces(customPath?: string): { removed: number; kept: number } {
  const path = resolveRecentWorkspacesPath(customPath);
  const { total } = countStaleRecentWorkspaces(path);
  if (total === 0) return { removed: 0, kept: 0 };
  const kept = listRecentWorkspaces(path);
  const removed = Math.max(0, total - kept.length);
  if (removed > 0) writeAtomicJson(path, { workspaces: kept }, 'recent-workspaces');
  return { removed, kept: kept.length };
}

export function getEnabledAgentPool(defaults: Partial<RoleDefaults> & Pick<RoleDefaults, 'coordinator' | 'worker_pool' | 'verifier'>): AgentProfile[] {
  const pool = Array.isArray(defaults.agent_pool) && defaults.agent_pool.length
    ? defaults.agent_pool
    : synthesizeAgentPool(defaults).agent_pool;
  return pool.filter(p => p.enabled !== false);
}

export function findAgentProfile(
  defaults: Partial<RoleDefaults> & Pick<RoleDefaults, 'coordinator' | 'worker_pool' | 'verifier'>,
  profileId: string,
): AgentProfile | null {
  const pool = Array.isArray(defaults.agent_pool) && defaults.agent_pool.length
    ? defaults.agent_pool
    : synthesizeAgentPool(defaults).agent_pool;
  return pool.find(p => p.id === profileId) ?? null;
}

export function pickRoleAgent(
  defaults: Partial<RoleDefaults> & Pick<RoleDefaults, 'coordinator' | 'worker_pool' | 'verifier'>,
  role: AgentRole,
  roleIndex = 0,
): AgentDefaults {
  if (role === 'coordinator') return defaults.coordinator;
  if (role === 'verifier') {
    const verifiers = getEnabledAgentPool(defaults).filter(p => p.roles.includes('verifier'));
    if (verifiers.length > 1 && sameAgentSpec(verifiers[0], defaults.verifier)) {
      return toAgentDefaults(verifiers[Math.max(0, roleIndex) % verifiers.length]);
    }
    return defaults.verifier;
  }
  return defaults.worker_pool[Math.max(0, roleIndex) % defaults.worker_pool.length];
}

function validateDriverEffort(driver: DriverName, model: string | null, effort: EffortLevel | null) {
  if (!isEffortSupportedByDriver(driver, effort)) {
    throw new BoardError(
      'INVALID_ARGUMENT',
      `${driver} does not support effort "${effort}" (supported: ${DRIVER_CLI_EFFORTS[driver].join(', ')})`,
    );
  }
  if (hasAgyEmbeddedEffortConflict(driver, model, effort)) {
    throw new BoardError(
      'INVALID_ARGUMENT',
      `agy model "${model}" already embeds a reasoning effort tier; omit effort or set effort to null`,
    );
  }
}

export function resolveProfileAgent(
  defaults: Partial<RoleDefaults> & Pick<RoleDefaults, 'coordinator' | 'worker_pool' | 'verifier'>,
  role: AgentRole,
  profileId: string,
  overrides: { driver?: DriverName; model?: string | null; effort?: EffortLevel | null } = {},
): AgentDefaults & { profile_id: string } {
  const profile = findAgentProfile(defaults, profileId);
  if (!profile) {
    throw new BoardError('INVALID_ARGUMENT', `Unknown agent profile_id: "${profileId}"`);
  }
  if (profile.enabled === false) {
    throw new BoardError('INVALID_ARGUMENT', `Agent profile "${profileId}" is disabled`);
  }
  if (!profile.roles.includes(role)) {
    throw new BoardError(
      'INVALID_ARGUMENT',
      `Agent profile "${profileId}" is not configured for role "${role}" (allowed: ${profile.roles.join(', ')})`,
    );
  }
  if (overrides.driver !== undefined && overrides.driver !== profile.driver) {
    throw new BoardError(
      'INVALID_ARGUMENT',
      `Cannot override driver on configured profile_id "${profileId}" (locked to "${profile.driver}")`,
    );
  }
  const overrideModel = overrides.model === undefined ? undefined : (overrides.model?.trim() || null);
  if (overrideModel !== undefined && overrideModel !== profile.model) {
    throw new BoardError(
      'INVALID_ARGUMENT',
      `Cannot override model on configured profile_id "${profileId}" (locked to ${JSON.stringify(profile.model)})`,
    );
  }
  if (overrides.effort !== undefined && overrides.effort !== profile.effort) {
    throw new BoardError(
      'INVALID_ARGUMENT',
      `Cannot override effort on configured profile_id "${profileId}" (locked to ${JSON.stringify(profile.effort)})`,
    );
  }
  validateDriverEffort(profile.driver, profile.model, profile.effort);
  return { driver: profile.driver, model: profile.model, effort: profile.effort, profile_id: profile.id };
}

export function resolveCoordinatorAgent(
  defaults: Partial<RoleDefaults> & Pick<RoleDefaults, 'coordinator' | 'worker_pool' | 'verifier'>,
  input: { profile_id?: string | null; driver?: DriverName; model?: string | null; effort?: EffortLevel | null } = {},
): AgentDefaults {
  if (input.profile_id?.trim()) {
    const resolved = resolveProfileAgent(defaults, 'coordinator', input.profile_id.trim(), input);
    return toAgentDefaults(resolved);
  }
  const base = defaults.coordinator;
  const driver = input.driver ?? base.driver;
  const switched = Boolean(input.driver && input.driver !== base.driver);
  const model = switched
    ? (input.model?.trim() || null)
    : (input.model === undefined ? base.model : (input.model?.trim() || null));
  const effort = input.effort === undefined ? (switched ? null : base.effort) : input.effort;
  validateDriverEffort(driver, model, effort);
  return { driver, model, effort };
}

export function resolveMemberAgent(
  defaults: Partial<RoleDefaults> & Pick<RoleDefaults, 'coordinator' | 'worker_pool' | 'verifier'>,
  input: { role: 'worker' | 'verifier'; profile_id?: string | null; driver?: DriverName; model?: string | null; effort?: EffortLevel | null },
  roleIndex = 0,
): AgentDefaults {
  if (input.profile_id?.trim()) {
    const resolved = resolveProfileAgent(defaults, input.role, input.profile_id.trim(), input);
    return toAgentDefaults(resolved);
  }
  const base = pickRoleAgent(defaults, input.role, roleIndex);
  const driver = input.driver ?? base.driver;
  const switched = Boolean(input.driver && input.driver !== base.driver);
  const model = switched
    ? (input.model?.trim() || null)
    : (input.model === undefined ? base.model : (input.model?.trim() || null));
  const effort = input.effort === undefined ? (switched ? null : base.effort) : input.effort;
  validateDriverEffort(driver, model, effort);
  return { driver, model, effort };
}
