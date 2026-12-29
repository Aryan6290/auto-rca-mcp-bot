import {
  CloudWatchLogsClient,
  FilterLogEventsCommand,
  FilterLogEventsCommandOutput,
} from '@aws-sdk/client-cloudwatch-logs';
import { z } from 'zod';
import { clampLogTimeWindow } from '../domain/logWindow.js';
import { CodeVersion, LogEntry, LogProviderPort, LogSearchParams } from '../domain/ports.js';
import { SecurityGuardError } from '../security/guards.js';

export const CloudWatchLogGroupMapSchema = z.record(
  z.string().min(1),
  z.record(z.string().min(1), z.string().min(1)),
);
export type CloudWatchLogGroupMap = z.infer<typeof CloudWatchLogGroupMapSchema>;

export function parseCloudWatchLogGroupsJson(raw: string): CloudWatchLogGroupMap {
  if (!raw.trim()) return {};
  const parsed = JSON.parse(raw) as unknown;
  return CloudWatchLogGroupMapSchema.parse(parsed);
}

export interface CloudWatchClientLike {
  send(command: FilterLogEventsCommand): Promise<FilterLogEventsCommandOutput>;
}

export interface CloudWatchLogProviderOptions {
  region: string;
  endpointUrl?: string;
  logGroups: CloudWatchLogGroupMap;
  defaultEnv?: string;
  maxWindowMinutes?: number;
  defaultLookbackMinutes?: number;
  client?: CloudWatchClientLike;
}

function escapeFilterPattern(query: string): string | undefined {
  const trimmed = query.trim();
  if (!trimmed) return undefined;
  // Quoting ensures characters like "=", "[", ":" match literally in CloudWatch FilterLogEvents
  return `"${trimmed.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function normalizeLevel(raw: unknown, fallbackText: string): LogEntry['level'] {
  const candidate = String(raw ?? '').toUpperCase();
  if (candidate === 'ERROR' || candidate === 'WARN' || candidate === 'INFO' || candidate === 'DEBUG') {
    return candidate;
  }
  if (/\bERROR\b/i.test(fallbackText)) return 'ERROR';
  if (/\bWARN(?:ING)?\b/i.test(fallbackText)) return 'WARN';
  if (/\bDEBUG\b/i.test(fallbackText)) return 'DEBUG';
  return 'INFO';
}

function normalizeVersion(raw: unknown): CodeVersion {
  return String(raw ?? '').toLowerCase() === 'latest' ? 'latest' : 'stable';
}

function parseLogEventMessage(
  rawMessage: string,
  eventTimestampMs: number | undefined,
  service: string,
): LogEntry {
  const fallbackTs = new Date(eventTimestampMs ?? Date.now()).toISOString();
  const trimmed = rawMessage.trim();

  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;
      const tsCandidate = obj.ts ?? obj.timestamp ?? obj.time;
      const ts =
        typeof tsCandidate === 'string' && !Number.isNaN(Date.parse(tsCandidate))
          ? new Date(tsCandidate).toISOString()
          : fallbackTs;
      const message = String(obj.message ?? obj.msg ?? obj.error ?? trimmed);
      return {
        ts,
        service: typeof obj.service === 'string' ? obj.service : service,
        version: normalizeVersion(obj.version ?? obj.release),
        level: normalizeLevel(obj.level ?? obj.severity, message),
        merchant: typeof obj.merchant === 'string' ? obj.merchant : undefined,
        orderId: typeof obj.orderId === 'string' ? obj.orderId : typeof obj.order_id === 'string' ? obj.order_id : undefined,
        checkoutId:
          typeof obj.checkoutId === 'string'
            ? obj.checkoutId
            : typeof obj.checkout_id === 'string'
              ? obj.checkout_id
              : undefined,
        message,
      };
    } catch {
      // Fall through to plain-text parsing
    }
  }

  return {
    ts: fallbackTs,
    service,
    version: /\blatest\b/i.test(trimmed) ? 'latest' : 'stable',
    level: normalizeLevel(undefined, trimmed),
    message: trimmed,
  };
}

/**
 * Multi-environment AWS CloudWatch Logs adapter (read-only).
 * Enforces an explicit env -> service -> logGroup allowlist and clamps single-query
 * time-window width while supporting any historical incident date within retention.
 */
export class CloudWatchLogProvider implements LogProviderPort {
  private readonly client: CloudWatchClientLike;
  private readonly logGroups: CloudWatchLogGroupMap;
  private readonly defaultEnv: string;
  private readonly maxWindowMinutes: number;
  private readonly defaultLookbackMinutes: number;

  constructor(options: CloudWatchLogProviderOptions) {
    this.logGroups = CloudWatchLogGroupMapSchema.parse(options.logGroups);
    this.defaultEnv = options.defaultEnv ?? 'prod';
    this.maxWindowMinutes = options.maxWindowMinutes ?? 360;
    this.defaultLookbackMinutes = options.defaultLookbackMinutes ?? 60;
    const hasHostCreds = Boolean(process.env.AWS_ACCESS_KEY_ID || process.env.AWS_PROFILE);
    this.client =
      options.client ??
      new CloudWatchLogsClient({
        region: options.region,
        ...(options.endpointUrl
          ? {
              endpoint: options.endpointUrl,
              ...(!hasHostCreds
                ? { credentials: { accessKeyId: 'test', secretAccessKey: 'test' } }
                : {}),
            }
          : {}),
      });
  }

  private resolveTargets(envRaw?: string, service?: string, logGroup?: string): Array<{ service: string; logGroup: string }> {
    const env = (envRaw?.trim() || this.defaultEnv).toLowerCase();
    const envMap = this.logGroups[env];
    if (!envMap) {
      throw new SecurityGuardError(
        `Unknown or unconfigured log environment "${env}". Allowed: ${Object.keys(this.logGroups).join(', ') || 'none'}`,
        'DISALLOWED_LOG_ENV',
      );
    }

    if (logGroup) {
      const matchEntry = Object.entries(envMap).find(([, group]) => group === logGroup);
      if (!matchEntry) {
        throw new SecurityGuardError(
          `Log group "${logGroup}" is not allowlisted for environment "${env}"`,
          'DISALLOWED_LOG_GROUP',
        );
      }
      return [{ service: service ?? matchEntry[0], logGroup: matchEntry[1] }];
    }

    if (service) {
      const group = envMap[service];
      if (!group) {
        throw new SecurityGuardError(
          `Service "${service}" has no allowlisted log group in environment "${env}"`,
          'DISALLOWED_LOG_SERVICE',
        );
      }
      return [{ service, logGroup: group }];
    }

    return Object.entries(envMap).map(([svc, group]) => ({ service: svc, logGroup: group }));
  }

  async searchLogs(params: LogSearchParams): Promise<LogEntry[]> {
    const targets = this.resolveTargets(params.env, params.service, params.logGroup);
    const window = clampLogTimeWindow({
      fromIso: params.fromIso,
      toIso: params.toIso,
      maxWindowMinutes: this.maxWindowMinutes,
      defaultLookbackMinutes: this.defaultLookbackMinutes,
    });
    const limit = Math.min(Math.max(params.limit ?? 20, 1), 100);
    const filterPattern = escapeFilterPattern(params.query);

    const collected: LogEntry[] = [];
    for (const target of targets) {
      const cmd = new FilterLogEventsCommand({
        logGroupName: target.logGroup,
        startTime: window.fromMs,
        endTime: window.toMs,
        filterPattern,
        limit,
      });
      const response = await this.client.send(cmd);
      for (const evt of response.events ?? []) {
        if (!evt.message) continue;
        const entry = parseLogEventMessage(evt.message, evt.timestamp, target.service);
        if (params.version && entry.version !== params.version) continue;
        if (params.merchant) {
          const hay = `${entry.merchant ?? ''} ${entry.message}`.toLowerCase();
          if (!hay.includes(params.merchant.toLowerCase())) continue;
        }
        collected.push(entry);
      }
    }

    return collected.sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts)).slice(0, limit);
  }
}
