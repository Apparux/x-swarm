import { closeSync, constants, lstatSync, mkdirSync, openSync, readSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { z } from '../vendor/zod.mjs';
import { BoardError } from '../db/board.ts';
import {
  DRIVER_CLI_EFFORTS, hasAgyEmbeddedEffortConflict, isEffortSupportedByDriver,
  type DriverName, type EffortLevel,
} from '../drivers/types.ts';
import { driverSchema, effortSchema, refineDriverEffort } from './preset.ts';

export type AgentDefaults = { driver: DriverName; model: string | null; effort: EffortLevel | null };
export type RoleDefaults = { coordinator: AgentDefaults; worker_pool: AgentDefaults[]; verifier: AgentDefaults };

const normalizeModel = (value: unknown) => (typeof value === 'string' && !value.trim() ? null : value);
const agentSpec = z.strictObject({
  driver: driverSchema,
  model: z.preprocess(normalizeModel, z.string().trim().min(1).nullable().default(null)),
  effort: z.preprocess(normalizeModel, effortSchema.nullable().default(null)),
}).superRefine(refineDriverEffort);
export const roleDefaultsSchema = z.strictObject({
  coordinator: agentSpec,
  worker_pool: z.array(agentSpec).min(1).max(8),
  verifier: agentSpec,
});

export const BUILTIN_DEFAULTS: RoleDefaults = {
  coordinator: { driver: 'agy', model: null, effort: null },
  worker_pool: [
    { driver: 'claude', model: null, effort: null },
    { driver: 'codex', model: null, effort: null },
  ],
  verifier: { driver: 'codex', model: null, effort: null },
};

const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false });
export function resolveDefaultsPath(custom?: string) {
  return custom || process.env.X_SWARM_DEFAULTS_PATH || join(homedir(), '.gemini/config/x-swarm/defaults.json');
}

export function readRoleDefaults(customPath?: string): {
  defaults: RoleDefaults; source: 'file' | 'builtin'; error: string | null;
} {
  const path = resolveDefaultsPath(customPath);
  const fallback = () => structuredClone(BUILTIN_DEFAULTS);
  try {
    const info = stat(path);
    if (!info) return { defaults: fallback(), source: 'builtin', error: null };
    if (!info.isFile() || info.nlink !== 1) return { defaults: fallback(), source: 'builtin', error: 'Unsafe defaults file' };
    const bytes = Buffer.alloc(16385);
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let n = 0;
    try { for (let k; n < bytes.length && (k = readSync(fd, bytes, n, bytes.length - n, null));) n += k; }
    finally { closeSync(fd); }
    if (n > 16384) return { defaults: fallback(), source: 'builtin', error: 'defaults.json exceeds 16 KiB' };
    const raw = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, n));
    return { defaults: roleDefaultsSchema.parse(JSON.parse(raw)), source: 'file', error: null };
  } catch {
    return { defaults: fallback(), source: 'builtin', error: 'Invalid defaults.json' };
  }
}

export function writeRoleDefaults(input: unknown, customPath?: string): RoleDefaults {
  const parsed = roleDefaultsSchema.parse(input);
  const path = resolveDefaultsPath(customPath);
  const dir = dirname(path);
  const dirInfo = stat(dir);
  if (dirInfo && !dirInfo.isDirectory()) throw new BoardError('INVALID_ARGUMENT', 'Unsafe defaults directory');
  mkdirSync(dir, { recursive: true });
  const existing = stat(path);
  if (existing && (!existing.isFile() || existing.nlink !== 1)) {
    throw new BoardError('INVALID_ARGUMENT', 'Unsafe defaults file');
  }
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(parsed, null, 2) + '\n', { mode: 0o600 });
    renameSync(tmp, path);
  } catch (error) {
    try { rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw error;
  }
  return parsed;
}

export function pickRoleAgent(defaults: RoleDefaults, role: 'coordinator' | 'worker' | 'verifier', workerIndex = 0): AgentDefaults {
  if (role === 'coordinator') return defaults.coordinator;
  if (role === 'verifier') return defaults.verifier;
  return defaults.worker_pool[Math.max(0, workerIndex) % defaults.worker_pool.length];
}

export function resolveMemberAgent(
  defaults: RoleDefaults,
  input: { role: 'worker' | 'verifier'; driver?: DriverName; model?: string | null; effort?: EffortLevel | null },
  workerIndex = 0,
): AgentDefaults {
  const base = pickRoleAgent(defaults, input.role, input.role === 'worker' ? workerIndex : 0);
  const driver = input.driver ?? base.driver;
  const switched = Boolean(input.driver && input.driver !== base.driver);
  const model = switched
    ? (input.model?.trim() || null)
    : (input.model === undefined ? base.model : (input.model?.trim() || null));
  const effort = input.effort === undefined ? (switched ? null : base.effort) : input.effort;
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
  return { driver, model, effort };
}
