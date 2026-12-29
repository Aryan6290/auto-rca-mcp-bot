import {
  assertReadOnlyGraphql,
  assertReadOnlyHttpMethod,
  assertReadOnlySql,
} from '../security/guards.js';
import {
  AdminApiClient,
  GitHubWriterClient,
  LogEntry,
  LogProvider,
  LogSearchParams,
  MemoryFileChange,
  StorefrontGraphqlClient,
  WarehouseClient,
} from './types.js';

export class HttpLogProvider implements LogProvider {
  constructor(
    private readonly baseUrl: string,
    private readonly apiKey: string,
  ) {}

  async searchLogs(params: LogSearchParams): Promise<LogEntry[]> {
    const url = new URL('/v1/logs/search', this.baseUrl);
    url.searchParams.set('q', params.query);
    if (params.service) url.searchParams.set('service', params.service);
    if (params.version) url.searchParams.set('version', params.version);
    if (params.merchant) url.searchParams.set('merchant', params.merchant);
    if (params.fromIso) url.searchParams.set('from', params.fromIso);
    if (params.toIso) url.searchParams.set('to', params.toIso);
    url.searchParams.set('limit', String(params.limit ?? 30));

    const method = assertReadOnlyHttpMethod('GET');
    const res = await fetch(url, {
      method,
      headers: { Authorization: `Bearer ${this.apiKey}` },
    });
    if (!res.ok) {
      throw new Error(`Logs API HTTP ${res.status}`);
    }
    const body = (await res.json()) as { entries?: LogEntry[] };
    return body.entries ?? [];
  }
}

export class HttpAdminApiClient implements AdminApiClient {
  constructor(
    private readonly baseUrl: string,
    private readonly token: string,
  ) {}

  async get(endpointPath: string): Promise<unknown> {
    if (!endpointPath.startsWith('/')) {
      throw new Error('Admin API path must start with "/"');
    }
    const url = new URL(endpointPath, this.baseUrl);
    const baseOrigin = new URL(this.baseUrl).origin;
    if (url.origin !== baseOrigin) {
      throw new Error('Admin API path cannot change target origin');
    }
    const method = assertReadOnlyHttpMethod('GET');
    const res = await fetch(url, {
      method,
      headers: { Authorization: `Bearer ${this.token}` },
    });
    if (!res.ok) {
      throw new Error(`Admin API HTTP ${res.status}`);
    }
    return res.json();
  }
}

export class HttpStorefrontGraphqlClient implements StorefrontGraphqlClient {
  constructor(
    private readonly endpointUrl: string,
    private readonly token: string,
  ) {}

  async query(document: string, variables?: Record<string, unknown>): Promise<unknown> {
    const safeQuery = assertReadOnlyGraphql(document);
    const res = await fetch(this.endpointUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.token}`,
      },
      body: JSON.stringify({ query: safeQuery, variables }),
    });
    if (!res.ok) {
      throw new Error(`Storefront GraphQL HTTP ${res.status}`);
    }
    return res.json();
  }
}

export class HttpWarehouseClient implements WarehouseClient {
  constructor(
    private readonly endpointUrl: string,
    private readonly token: string,
  ) {}

  async select(sql: string): Promise<{ columns: string[]; rows: Array<Record<string, unknown>> }> {
    const safeSql = assertReadOnlySql(sql);
    const res = await fetch(this.endpointUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.token}`,
      },
      body: JSON.stringify({ sql: safeSql }),
    });
    if (!res.ok) {
      throw new Error(`Warehouse SQL HTTP ${res.status}`);
    }
    return (await res.json()) as { columns: string[]; rows: Array<Record<string, unknown>> };
  }
}

/**
 * Isolated GitHub writer client:
 * - Only writes to `knowledge/` paths
 * - Only pushes to `memory/...` branches
 * - Never merges pull requests
 */
export class IsolatedGitHubMemoryWriter implements GitHubWriterClient {
  constructor(
    private readonly token: string,
    private readonly repo: string,
    private readonly baseBranch: string = 'main',
  ) {}

  private assertSafeChange(branchName: string, files: MemoryFileChange[]): void {
    if (!branchName.startsWith('memory/')) {
      throw new Error(`Memory writer may only push to memory/* branches, got "${branchName}"`);
    }
    for (const file of files) {
      const normalized = file.relativePath.replace(/\\/g, '/');
      if (!normalized.startsWith('knowledge/') || normalized.includes('..')) {
        throw new Error(`Memory writer may only modify knowledge/ files, got "${file.relativePath}"`);
      }
    }
  }

  private async gh<T>(apiPath: string, init: RequestInit = {}): Promise<T> {
    const res = await fetch(`https://api.github.com${apiPath}`, {
      ...init,
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${this.token}`,
        'User-Agent': 'auto-rca-memory-bot',
        'Content-Type': 'application/json',
        ...(init.headers ?? {}),
      },
    });
    if (!res.ok) {
      throw new Error(`GitHub API HTTP ${res.status}: ${await res.text()}`);
    }
    return (await res.json()) as T;
  }

  async createMemoryPullRequest(params: {
    branchName: string;
    title: string;
    body: string;
    files: MemoryFileChange[];
  }): Promise<{ prUrl: string; dryRun: boolean }> {
    this.assertSafeChange(params.branchName, params.files);

    if (!this.token) {
      return {
        prUrl: `dry-run://github.com/${this.repo}/pull/new/${params.branchName}`,
        dryRun: true,
      };
    }

    const baseRef = await this.gh<{ object: { sha: string } }>(
      `/repos/${this.repo}/git/ref/heads/${this.baseBranch}`,
    );

    await this.gh(`/repos/${this.repo}/git/refs`, {
      method: 'POST',
      body: JSON.stringify({
        ref: `refs/heads/${params.branchName}`,
        sha: baseRef.object.sha,
      }),
    });

    for (const file of params.files) {
      let existingSha: string | undefined;
      try {
        const existing = await this.gh<{ sha: string }>(
          `/repos/${this.repo}/contents/${file.relativePath}?ref=${encodeURIComponent(params.branchName)}`,
        );
        existingSha = existing.sha;
      } catch {
        existingSha = undefined;
      }
      await this.gh(`/repos/${this.repo}/contents/${file.relativePath}`, {
        method: 'PUT',
        body: JSON.stringify({
          message: `chore(memory): update ${file.relativePath}`,
          content: Buffer.from(file.content, 'utf8').toString('base64'),
          branch: params.branchName,
          sha: existingSha,
        }),
      });
    }

    const pr = await this.gh<{ html_url: string }>(`/repos/${this.repo}/pulls`, {
      method: 'POST',
      body: JSON.stringify({
        title: params.title,
        body: params.body,
        head: params.branchName,
        base: this.baseBranch,
      }),
    });

    return { prUrl: pr.html_url, dryRun: false };
  }
}
