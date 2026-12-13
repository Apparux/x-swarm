import type { AgentDriver, DriverName } from './types.ts';
import { claudeDriver } from './claude.ts';
import { codexDriver } from './codex.ts';
import { agyDriver } from './agy.ts';

export function getDriver(name: DriverName): AgentDriver {
  switch (name) {
    case 'agy': return agyDriver;
    case 'claude': return claudeDriver;
    case 'codex': return codexDriver;
  }
}
