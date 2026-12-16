import { readFileSync } from 'node:fs';
import { parse as parseYaml } from '../vendor/yaml.mjs';
import { z } from '../vendor/zod.mjs';
import {
  DRIVER_CLI_EFFORTS, EFFORT_LEVELS, hasAgyEmbeddedEffortConflict, isEffortSupportedByDriver,
  type DriverName, type EffortLevel,
} from '../drivers/types.ts';

export const memberIdPattern = /^[a-z0-9][a-z0-9_-]{0,31}$/;
export const driverSchema = z.enum(['agy', 'claude', 'codex']);
export const effortSchema = z.enum(EFFORT_LEVELS);

export function refineDriverEffort(
  value: { driver?: DriverName; model?: string | null; effort?: EffortLevel | null },
  ctx: z.RefinementCtx,
) {
  if (!value.driver || value.effort == null) return;
  if (!isEffortSupportedByDriver(value.driver, value.effort)) {
    ctx.addIssue({
      code: 'custom',
      path: ['effort'],
      message: `${value.driver} does not support effort "${value.effort}" (supported: ${DRIVER_CLI_EFFORTS[value.driver].join(', ')})`,
    });
    return;
  }
  if (hasAgyEmbeddedEffortConflict(value.driver, value.model, value.effort)) {
    ctx.addIssue({
      code: 'custom',
      path: ['effort'],
      message: `agy model "${value.model?.trim()}" already embeds a reasoning effort tier; omit effort or set effort to null`,
    });
  }
}

export const modeSchema = z.enum(['write', 'readonly', 'verify']);

const member = z.object({
  member_id: z.string().regex(memberIdPattern),
  role: z.enum(['coordinator', 'worker', 'verifier']),
  driver: driverSchema,
  model: z.string().nullish(),
  effort: effortSchema.nullish(),
  mode: modeSchema,
})
  .refine(m => m.role !== 'verifier' || m.mode !== 'write', 'Verifier must be readonly or verify')
  .superRefine(refineDriverEffort);

const preset = z.object({
  name: z.string().min(1),
  members: z.array(member)
    .refine(ms => ms.some(m => m.role === 'coordinator'), 'Coordinator required')
    .refine(ms => ms.length === new Set(ms.map(m => m.member_id)).size, 'Duplicate member_id'),
});

export function loadPreset(path: string | URL = new URL('../../presets/default.yaml', import.meta.url)) {
  return preset.parse(parseYaml(readFileSync(path, 'utf8')));
}
