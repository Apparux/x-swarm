import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { z } from 'zod';

export const memberIdPattern = /^[a-z0-9][a-z0-9_-]{0,31}$/;
export const driverSchema = z.enum(['agy', 'claude', 'codex']);
export const effortSchema = z.enum(['none', 'low', 'medium', 'high', 'xhigh', 'max']);

const member = z.object({
  member_id: z.string().regex(memberIdPattern),
  role: z.enum(['coordinator', 'worker', 'verifier']),
  driver: driverSchema,
  model: z.string().nullish(),
  effort: effortSchema.nullish(),
  mode: z.enum(['write', 'readonly']),
}).refine(m => m.role !== 'verifier' || m.mode === 'readonly', 'Verifier must be readonly');

const preset = z.object({
  name: z.string().min(1),
  members: z.array(member)
    .refine(ms => ms.some(m => m.role === 'coordinator'), 'Coordinator required')
    .refine(ms => ms.length === new Set(ms.map(m => m.member_id)).size, 'Duplicate member_id'),
});

export function loadPreset(path: string | URL = new URL('../../presets/default.yaml', import.meta.url)) {
  return preset.parse(parse(readFileSync(path, 'utf8')));
}
