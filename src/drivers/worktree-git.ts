import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';

function canonicalPath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

export function resolveWorktreeGitWritablePaths(targetDir: string): string[] {
  try {
    const dotGitPath = join(targetDir, '.git');
    const dotGitStat = statSync(dotGitPath, { throwIfNoEntry: false });
    if (!dotGitStat?.isFile()) return [];

    const dotGitContent = readFileSync(dotGitPath, 'utf8');
    const gitDirMatch = /^gitdir:\s*(.+)$/m.exec(dotGitContent);
    if (!gitDirMatch) return [];

    const baseDir = canonicalPath(targetDir);
    const gitDir = canonicalPath(resolve(baseDir, gitDirMatch[1].trim()));

    let rawCommonDir = resolve(gitDir, '../..');
    try {
      const commonDirFile = join(gitDir, 'commondir');
      if (statSync(commonDirFile, { throwIfNoEntry: false })?.isFile()) {
        const commonRel = readFileSync(commonDirFile, 'utf8').trim();
        if (commonRel) rawCommonDir = resolve(gitDir, commonRel);
      }
    } catch { /* Fallback to parent-of-worktrees directory. */ }
    const gitCommonDir = canonicalPath(rawCommonDir);

    const paths: string[] = [gitDir, join(gitCommonDir, 'objects'), join(gitCommonDir, 'packed-refs.lock')];

    try {
      const headFile = join(gitDir, 'HEAD');
      if (statSync(headFile, { throwIfNoEntry: false })?.isFile()) {
        const headContent = readFileSync(headFile, 'utf8');
        const refMatch = /^ref:\s*(.+)$/m.exec(headContent);
        if (refMatch) {
          const refName = refMatch[1].trim();
          const refsRoot = join(gitCommonDir, 'refs');
          const logsRefsRoot = join(gitCommonDir, 'logs', 'refs');
          const refPath = resolve(gitCommonDir, refName);
          const logPath = resolve(join(gitCommonDir, 'logs'), refName);
          if (refName.startsWith('refs/') && refPath.startsWith(refsRoot + sep) && logPath.startsWith(logsRefsRoot + sep)) {
            const refsHeadsDir = join(refsRoot, 'heads');
            const logsHeadsDir = join(logsRefsRoot, 'heads');
            const refDir = dirname(refPath);
            const logDir = dirname(logPath);
            const isScopedSubdir = refDir !== refsHeadsDir && refDir.startsWith(refsHeadsDir + sep);
            if (isScopedSubdir) {
              paths.push(refDir);
              if (logDir !== logsHeadsDir && logDir.startsWith(logsHeadsDir + sep) && existsSync(logDir)) {
                paths.push(logDir);
              } else {
                paths.push(logPath, `${logPath}.lock`);
              }
            } else {
              // Flat top-level branch (e.g. refs/heads/foo): never grant all of refs/heads.
              paths.push(refPath, `${refPath}.lock`, logPath, `${logPath}.lock`);
            }
          }
        }
      }
    } catch { /* Detached or unreadable HEAD: keep gitDir + objects. */ }

    return [...new Set(paths)];
  } catch {
    return [];
  }
}
