import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { CodeRepositoryPort } from '../domain/ports.js';
import { assertPathInside } from '../security/guards.js';
import { scrubOutput } from '../security/scrubber.js';

export type CodeVersion = 'latest' | 'stable';

export interface CodeSearchHit {
  repo: string;
  version: CodeVersion;
  filePath: string;
  line: number;
  snippet: string;
}

export interface CodeHistoryEntry {
  hash: string;
  author: string;
  date: string;
  subject: string;
}

const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', 'target', '.next']);
const TEXT_EXTENSIONS = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.java', '.go', '.py', '.sql', '.json', '.yml', '.yaml', '.md', '.txt', '.xml',
]);

let cachedRgAvailable: boolean | null = null;
function hasRipgrep(): boolean {
  if (cachedRgAvailable !== null) return cachedRgAvailable;
  try {
    execFileSync('rg', ['--version'], { stdio: 'ignore' });
    cachedRgAvailable = true;
  } catch {
    cachedRgAvailable = false;
  }
  return cachedRgAvailable;
}

export class LocalCodeRepoAdapter implements CodeRepositoryPort {
  constructor(private readonly reposDir: string) {}

  listRepos(): string[] {
    if (!fs.existsSync(this.reposDir)) return [];
    return fs
      .readdirSync(this.reposDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
      .map((d) => d.name)
      .sort();
  }

  private resolveVersionRoot(repo: string, version: CodeVersion): string {
    if (!/^[a-zA-Z0-9._-]+$/.test(repo)) {
      throw new Error(`Invalid repository name: ${repo}`);
    }
    const repoRoot = assertPathInside(this.reposDir, repo);
    const versionRoot = assertPathInside(repoRoot, version);
    if (!fs.existsSync(versionRoot)) {
      throw new Error(`Repository checkout not found: ${repo}/${version}`);
    }
    return versionRoot;
  }

  private searchWithPureTs(
    rootDir: string,
    repo: string,
    version: CodeVersion,
    query: string,
    maxResults: number,
  ): CodeSearchHit[] {
    const hits: CodeSearchHit[] = [];
    const lowerQuery = query.toLowerCase();

    const walk = (dir: string) => {
      if (hits.length >= maxResults) return;
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (hits.length >= maxResults) return;
        if (entry.name.startsWith('.env') || SKIP_DIRS.has(entry.name)) continue;
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(fullPath);
        } else if (entry.isFile()) {
          const ext = path.extname(entry.name).toLowerCase();
          if (ext && !TEXT_EXTENSIONS.has(ext)) continue;
          const content = fs.readFileSync(fullPath, 'utf8');
          const lines = content.split(/\r?\n/);
          for (let i = 0; i < lines.length; i++) {
            if (lines[i].toLowerCase().includes(lowerQuery)) {
              hits.push({
                repo,
                version,
                filePath: path.relative(rootDir, fullPath).replace(/\\/g, '/'),
                line: i + 1,
                snippet: scrubOutput(lines[i].trim().slice(0, 240)),
              });
              if (hits.length >= maxResults) return;
            }
          }
        }
      }
    };

    walk(rootDir);
    return hits;
  }

  searchCode(params: {
    query: string;
    repo?: string;
    version?: CodeVersion;
    maxResults?: number;
  }): CodeSearchHit[] {
    const maxResults = Math.min(Math.max(params.maxResults ?? 20, 1), 100);
    const repos = params.repo ? [params.repo] : this.listRepos();
    const versions: CodeVersion[] = params.version ? [params.version] : ['stable', 'latest'];
    const hits: CodeSearchHit[] = [];

    for (const repo of repos) {
      for (const version of versions) {
        if (hits.length >= maxResults) return hits;
        let rootDir: string;
        try {
          rootDir = this.resolveVersionRoot(repo, version);
        } catch {
          continue;
        }

        const remaining = maxResults - hits.length;
        if (hasRipgrep()) {
          try {
            const output = execFileSync(
              'rg',
              [
                '--line-number',
                '--no-heading',
                '--fixed-strings',
                '--ignore-case',
                '--max-count',
                String(remaining),
                '--glob',
                '!.git/**',
                '--glob',
                '!.env*',
                '--glob',
                '!node_modules/**',
                params.query,
                '.',
              ],
              { cwd: rootDir, encoding: 'utf8', maxBuffer: 2 * 1024 * 1024 },
            );
            for (const line of output.split(/\r?\n/)) {
              if (!line || hits.length >= maxResults) break;
              const match = /^(.+?):(\d+):(.*)$/.exec(line);
              if (match) {
                hits.push({
                  repo,
                  version,
                  filePath: match[1].replace(/^\.\//, ''),
                  line: Number(match[2]),
                  snippet: scrubOutput(match[3].trim().slice(0, 240)),
                });
              }
            }
            continue;
          } catch (err: unknown) {
            const status = (err as { status?: number }).status;
            if (status === 1) continue; // rg exit 1 = no matches
            // fall through to TS search if rg fails unexpectedly
          }
        }

        hits.push(...this.searchWithPureTs(rootDir, repo, version, params.query, remaining));
      }
    }

    return hits;
  }

  readCode(params: {
    repo: string;
    version: CodeVersion;
    filePath: string;
    startLine?: number;
    endLine?: number;
  }): { repo: string; version: CodeVersion; filePath: string; startLine: number; endLine: number; content: string } {
    const rootDir = this.resolveVersionRoot(params.repo, params.version);
    const fullPath = assertPathInside(rootDir, params.filePath);
    if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
      throw new Error(`File not found: ${params.repo}/${params.version}/${params.filePath}`);
    }

    const lines = fs.readFileSync(fullPath, 'utf8').split(/\r?\n/);
    const startLine = Math.max(1, params.startLine ?? 1);
    const maxWindow = 250;
    const endLine = Math.min(lines.length, params.endLine ?? startLine + 120, startLine + maxWindow);
    const slice = lines.slice(startLine - 1, endLine);
    const numbered = slice.map((l, idx) => `${startLine + idx}: ${scrubOutput(l)}`).join('\n');

    return {
      repo: params.repo,
      version: params.version,
      filePath: path.relative(rootDir, fullPath).replace(/\\/g, '/'),
      startLine,
      endLine,
      content: numbered,
    };
  }

  codeHistory(params: {
    repo: string;
    version: CodeVersion;
    filePath?: string;
    searchText?: string;
    limit?: number;
  }): CodeHistoryEntry[] {
    const rootDir = this.resolveVersionRoot(params.repo, params.version);
    const limit = Math.min(Math.max(params.limit ?? 10, 1), 30);
    const gitArgs = ['log', `-n`, String(limit), '--pretty=format:%H%x1f%an%x1f%cs%x1f%s'];
    if (params.searchText) {
      gitArgs.push('-S', params.searchText);
    }
    if (params.filePath) {
      const fullPath = assertPathInside(rootDir, params.filePath);
      gitArgs.push('--', path.relative(rootDir, fullPath));
    }

    const out = execFileSync('git', gitArgs, { cwd: rootDir, encoding: 'utf8' });
    return out
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => {
        const [hash, author, date, subject] = line.split('\x1f');
        return { hash, author, date, subject: scrubOutput(subject ?? '') };
      });
  }

  hasCodeChangedSince(codeLocation: string, isoDate: string): boolean {
    const [repo, symbolOrPath] = codeLocation.includes(':')
      ? codeLocation.split(':', 2)
      : ['', codeLocation];
    if (!repo || !symbolOrPath) return false;
    try {
      const rootDir = this.resolveVersionRoot(repo, 'stable');
      const out = execFileSync(
        'git',
        ['log', `--since=${isoDate}T23:59:59Z`, '-n', '1', '--pretty=format:%H', '-S', symbolOrPath],
        { cwd: rootDir, encoding: 'utf8' },
      ).trim();
      return out.length > 0;
    } catch {
      return false;
    }
  }
}
