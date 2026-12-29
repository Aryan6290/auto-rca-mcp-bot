import yaml from 'yaml';
import { RootCauseDoc, RootCauseFactCardSchema } from '../types/rca.js';

const FRONTMATTER_REGEX = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/;

function parseBulletList(sectionText: string): string[] {
  return sectionText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => /^[-*]\s+/.test(l))
    .map((l) => l.replace(/^[-*]\s+/, '').trim())
    .filter(Boolean);
}

function parseSections(body: string): Record<string, string> {
  const sections: Record<string, string> = {};
  const lines = body.split(/\r?\n/);
  let currentHeading = '';
  const buffer: string[] = [];

  const flush = () => {
    if (currentHeading) {
      sections[currentHeading.toLowerCase()] = buffer.join('\n').trim();
    }
    buffer.length = 0;
  };

  for (const line of lines) {
    const match = /^##\s+(.+?)\s*$/.exec(line);
    if (match) {
      flush();
      currentHeading = match[1].trim();
    } else if (currentHeading) {
      buffer.push(line);
    }
  }
  flush();
  return sections;
}

export function parseRootCauseMarkdown(markdown: string, filePath: string): RootCauseDoc {
  const match = FRONTMATTER_REGEX.exec(markdown.trim());
  if (!match) {
    throw new Error(`Missing YAML frontmatter in root cause file: ${filePath}`);
  }
  const rawFrontmatter = yaml.parse(match[1]) as unknown;
  const card = RootCauseFactCardSchema.parse(rawFrontmatter);
  const sections = parseSections(match[2] ?? '');

  return {
    card,
    filePath,
    summary: sections['summary'] ?? '',
    symptoms: parseBulletList(sections['symptoms'] ?? ''),
    mechanism: sections['mechanism'] ?? '',
    howToCheck: parseBulletList(sections['how to check'] ?? ''),
    workaroundOrFix: sections['workaround / fix'] ?? sections['workaround'] ?? '',
    lessons: parseBulletList(sections['lessons'] ?? ''),
  };
}

export function serializeRootCause(doc: RootCauseDoc): string {
  const normalizedCard = RootCauseFactCardSchema.parse({
    ...doc.card,
    error_codes: uniqueSorted(doc.card.error_codes),
    log_signatures: uniqueSorted(doc.card.log_signatures),
    code_locations: uniqueSorted(doc.card.code_locations),
    services: uniqueSorted(doc.card.services),
    merchants: uniqueSorted(doc.card.merchants),
    tickets: uniqueSorted(doc.card.tickets),
    fix: uniqueSorted(doc.card.fix),
  });

  const frontmatter = yaml.stringify(normalizedCard, { lineWidth: 100 }).trim();
  // Cap lists to keep each root-cause file concise and predictable
  const symptoms = doc.symptoms.slice(0, 4);
  const howToCheck = doc.howToCheck.slice(0, 4);
  const lessons = doc.lessons.slice(-5); // FIFO cap: 5 most recent lessons

  const parts: string[] = [
    '---',
    frontmatter,
    '---',
    '',
    '## Summary',
    doc.summary.trim() || 'No summary recorded.',
    '',
    '## Symptoms',
    symptoms.length > 0 ? symptoms.map((s) => `- ${s}`).join('\n') : '- None recorded',
    '',
    '## Mechanism',
    doc.mechanism.trim() || 'Pending detailed analysis.',
    '',
    '## How to Check',
    howToCheck.length > 0 ? howToCheck.map((c) => `- ${c}`).join('\n') : '- Check logs and service configuration.',
    '',
    '## Workaround / Fix',
    doc.workaroundOrFix.trim() || 'No workaround recorded.',
  ];

  if (lessons.length > 0) {
    parts.push('', '## Lessons', lessons.map((l) => `- ${l}`).join('\n'));
  }

  parts.push('');
  return parts.join('\n');
}

export function regenerateIndex(docs: RootCauseDoc[]): string {
  const sorted = [...docs].sort((a, b) => a.card.id.localeCompare(b.card.id));
  const lines = [
    '# Root Cause Index',
    '',
    '| ID | Title | Status | Seen | Last Seen | Services | Tickets |',
    '|---|---|---|---|---|---|---|',
  ];
  for (const doc of sorted) {
    const c = doc.card;
    lines.push(
      `| [${c.id}](./root-causes/${c.id}.md) | ${c.title.replace(/\|/g, '/')} | ${c.status} | ${c.seen} | ${c.last_seen} | ${c.services.join(', ')} | ${c.tickets.join(', ')} |`,
    );
  }
  lines.push('');
  return lines.join('\n');
}

function uniqueSorted(items: string[]): string[] {
  return [...new Set(items.map((x) => x.trim()).filter(Boolean))].sort((a, b) =>
    a.localeCompare(b),
  );
}
