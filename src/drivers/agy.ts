import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { delimiter, join, sep } from 'node:path';
import {
  AGY_EMBEDDED_EFFORT_SUFFIX_RE, DriverError,
  type AgentDriver, type AgentRunRequest, type EffortLevel,
} from './types.ts';
import { discoverLocalCatalogSync, type ModelCapability } from './catalog.ts';
import { runAgent, sessionId, writeMcpConfig } from './spawn.ts';
import { extractAgyUsage } from './usage.ts';

const AGY_EFFORT_REJECTION_RE = /flags provided but not defined:\s*-+effort/i;
const AGY_MODEL_REJECTION_RE = /unknown model|invalid model|model\b[^.\n]*(?:not found|unsupported|does not exist)|no such model/i;
const AGY_REJECTED_MODEL_CACHE_LIMIT = 64;

const agySkipEffortCache = new Map<string, boolean>();
const agyRejectedModelCache = new Set<string>();

function resolveBinaryCacheKey(bin: string): string {
  const sigFor = (candidate: string): string | null => {
    try {
      const info = statSync(candidate, { throwIfNoEntry: false, bigint: true });
      if (!info?.isFile()) return null;
      accessSync(candidate, constants.X_OK);
      let real = candidate;
      try { real = realpathSync(candidate); } catch { /* Keep candidate path. */ }
      const realInfo = statSync(real, { throwIfNoEntry: false, bigint: true }) ?? info;
      return `${real}:${realInfo.ino}:${realInfo.size}:${realInfo.mtimeNs}`;
    } catch {
      return null;
    }
  };
  if (bin.includes('/') || bin.includes(sep)) {
    return sigFor(bin) ?? `path:${bin}`;
  }
  const rawPath = process.env.PATH ?? '';
  for (const dir of rawPath.split(delimiter)) {
    if (!dir) continue;
    const hit = sigFor(join(dir, bin));
    if (hit) return hit;
  }
  return `missing:${rawPath}:${bin}`;
}

export function isAgyEffortRejectionError(stderr: string): boolean {
  return AGY_EFFORT_REJECTION_RE.test(stderr);
}

export function isAgyModelRejectionError(stderr: string): boolean {
  return AGY_MODEL_REJECTION_RE.test(stderr);
}

export function clearAgyFallbackCache(): void {
  agySkipEffortCache.clear();
  agyRejectedModelCache.clear();
}

export type AgyModelEffortResolution = {
  model: string | null;
  effort: EffortLevel | null;
  mappedFromModel: string | null;
  mappingSource: 'none' | 'passthrough' | 'same_tier' | 'catalog' | 'rule' | 'catalog_unavailable_fallback';
  fallbackReason?: string;
};

/**
 * Dynamically maps an embedded-effort AGY model ID (e.g. `gemini-4-neon-xhigh`)
 * to the variant matching `effort`, consulting catalog variants first and falling
 * back safely when a catalog family lacks the requested tier.
 */
export function resolveAgyModelForEffort(
  model: string | null | undefined,
  effort: EffortLevel | null | undefined,
  catalogModels?: readonly ModelCapability[],
): AgyModelEffortResolution {
  const trimmed = model?.trim() ?? '';
  if (!trimmed || !effort) {
    return {
      model: trimmed || null,
      effort: effort ?? null,
      mappedFromModel: null,
      mappingSource: 'none',
    };
  }
  const match = AGY_EMBEDDED_EFFORT_SUFFIX_RE.exec(trimmed);
  if (!match) {
    return {
      model: trimmed,
      effort,
      mappedFromModel: null,
      mappingSource: 'passthrough',
    };
  }
  const family = trimmed.slice(0, match.index);
  const currentTier = match[1] as EffortLevel;
  if (effort === currentTier) {
    return {
      model: trimmed,
      effort: null,
      mappedFromModel: null,
      mappingSource: 'same_tier',
    };
  }
  const models = catalogModels ?? discoverLocalCatalogSync().drivers.agy.models;
  const entry = models.find(m => m.id === trimmed);
  const variants = entry?.variants;
  if (variants && Object.hasOwn(variants, effort) && variants[effort]) {
    return {
      model: variants[effort],
      effort: null,
      mappedFromModel: trimmed,
      mappingSource: 'catalog',
    };
  }
  const availableKeys = variants ? Object.keys(variants) : [];
  if (availableKeys.length > 0) {
    return {
      model: trimmed,
      effort: null,
      mappedFromModel: null,
      mappingSource: 'catalog_unavailable_fallback',
      fallbackReason: `Catalog family "${entry?.family ?? family}" has no "${effort}" variant (available: ${availableKeys.join(', ')}); keeping "${trimmed}"`,
    };
  }
  return {
    model: `${family}-${effort}`,
    effort: null,
    mappedFromModel: trimmed,
    mappingSource: 'rule',
  };
}

function recordRejectedAgyModel(cacheKey: string): void {
  if (agyRejectedModelCache.has(cacheKey)) return;
  while (agyRejectedModelCache.size >= AGY_REJECTED_MODEL_CACHE_LIMIT) {
    const oldest = agyRejectedModelCache.values().next().value;
    if (oldest === undefined) break;
    agyRejectedModelCache.delete(oldest);
  }
  agyRejectedModelCache.add(cacheKey);
}

function extractAgyResult(stdout: string): Record<string, any> {
  const trimmed = stdout.trim();
  if (!trimmed) throw new Error('Empty agy output');
  try {
    const single = JSON.parse(trimmed);
    if (single && typeof single === 'object' && 'status' in single) {
      return single;
    }
  } catch { /* Fall through to NDJSON stream-json parsing. */ }

  let resultPayload: Record<string, any> | null = null;
  let initConvId: string | null = null;
  for (const line of trimmed.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    const ev = JSON.parse(t);
    if (ev.event === 'init' && typeof ev.conversation_id === 'string' && ev.conversation_id.trim()) {
      initConvId = ev.conversation_id;
    }
    if (ev.event === 'result' && ev.result && typeof ev.result === 'object') {
      resultPayload = ev.result;
    }
  }
  if (!resultPayload) throw new Error('Missing agy stream-json result event');
  if (!resultPayload.conversation_id && initConvId) resultPayload.conversation_id = initConvId;
  return resultPayload;
}

export function extractAgyErrorMessage(err: unknown): string {
  if (typeof err === 'string') return err.trim() || 'Unknown agy error';
  if (err && typeof err === 'object' && !Array.isArray(err)) {
    const rec = err as Record<string, unknown>;
    for (const key of ['message', 'detail', 'error', 'reason'] as const) {
      const v = rec[key];
      if (typeof v === 'string' && v.trim()) return v.trim();
      if (v && typeof v === 'object') {
        const nested = extractAgyErrorMessage(v);
        if (nested) return nested;
      }
    }
  }
  if (err == null) return 'Unknown agy error';
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

export function parseAgy(stdout: string, model?: string | null) {
  const result = extractAgyResult(stdout);
  if (result.status !== 'SUCCESS') throw new Error(`agy ${result.status}: ${extractAgyErrorMessage(result.error)}`);
  const usage = extractAgyUsage(result, model);
  return {
    sessionId: sessionId(result.conversation_id),
    text: typeof result.response === 'string' ? result.response.trimEnd() : '',
    ...(usage ? { usage } : {}),
  };
}

export type AgyRunRequest = AgentRunRequest & {
  catalogModels?: readonly ModelCapability[];
};

export function buildAgyArgs(req: AgyRunRequest): { args: string[]; spawnCwd: string } {
  const { prompt, mode, targetDir, model, effort, resumeSessionId, mcp, catalogModels } = req;
  const resolved = resolveAgyModelForEffort(model, effort, catalogModels);
  writeMcpConfig(mcp, true);
  const args = ['-p', prompt, '--output-format', 'stream-json', '--mode'];
  if (mode === 'write') args.push('auto', '--dangerously-skip-permissions', '--add-dir', targetDir);
  else if (mode === 'verify') args.push('plan', '--add-dir', targetDir, '--settings',
    '{"permissions":{"allow":["mcp(x_swarm/*)","command(*)"],"deny":["write_file(*)","edit_file(*)"]}}');
  else args.push('plan', '--add-dir', targetDir, '--settings',
    '{"permissions":{"allow":["mcp(x_swarm/*)"],"deny":["write_file(*)","edit_file(*)","command(*)"]}}');
  if (resolved.model) args.push('--model', resolved.model);
  if (resolved.effort) args.push('--effort', resolved.effort);
  if (resumeSessionId) args.push('--conversation', resumeSessionId);
  return { args, spawnCwd: mcp.runtimeDir };
}

export const agyDriver: AgentDriver = {
  name: 'agy',
  buildArgs(req) { return buildAgyArgs(req); },
  async run(req) {
    const cacheKey = resolveBinaryCacheKey('agy');
    const catalogModels = (req as AgyRunRequest).catalogModels;
    const resolved = resolveAgyModelForEffort(req.model, req.effort, catalogModels);
    const rejectedModelKey = resolved.mappingSource === 'rule' && resolved.model
      ? `${cacheKey}\0${resolved.model}`
      : null;
    const skipEffort = agySkipEffortCache.get(cacheKey) === true;

    let effectiveReq: AgyRunRequest = req;
    if (rejectedModelKey && agyRejectedModelCache.has(rejectedModelKey) && resolved.mappedFromModel) {
      effectiveReq = { ...req, model: resolved.mappedFromModel, effort: null };
    } else if (skipEffort && resolved.effort) {
      effectiveReq = { ...req, effort: null };
    }

    try {
      const res = await runAgent(agyDriver, effectiveReq, stdout => parseAgy(stdout, effectiveReq.model));
      return { ...res, timing: res.timing };
    } catch (err) {
      if (
        err instanceof DriverError &&
        !err.timedOut &&
        err.exitCode !== null &&
        err.exitCode !== 0 &&
        (err.timing?.stdout_bytes ?? 0) === 0 &&
        !err.stdoutSnippet.trim()
      ) {
        if (!skipEffort && resolved.effort && isAgyEffortRejectionError(err.stderr)) {
          if (agySkipEffortCache.size > 32) agySkipEffortCache.clear();
          agySkipEffortCache.set(cacheKey, true);
          const retryRes = await runAgent(agyDriver, { ...req, effort: null }, stdout => parseAgy(stdout, req.model));
          return { ...retryRes, timing: retryRes.timing };
        }
        if (
          rejectedModelKey &&
          !agyRejectedModelCache.has(rejectedModelKey) &&
          resolved.mappedFromModel &&
          isAgyModelRejectionError(err.stderr)
        ) {
          recordRejectedAgyModel(rejectedModelKey);
          const retryRes = await runAgent(agyDriver, { ...req, model: resolved.mappedFromModel, effort: null }, stdout => parseAgy(stdout, resolved.mappedFromModel));
          return { ...retryRes, timing: retryRes.timing };
        }
      }
      throw err;
    }
  },
};
