export interface Bm25Document {
  id: string;
  text: string;
}

export interface Bm25Result {
  id: string;
  score: number;
}

const STOP_WORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'of', 'to', 'in', 'on', 'for', 'with', 'at', 'by',
  'from', 'is', 'was', 'were', 'are', 'be', 'been', 'it', 'this', 'that', 'as', 'had',
  'has', 'have', 'not', 'no', 'but', 'if', 'then', 'when', 'their', 'they', 'we', 'our',
]);

export function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, ' ')
    .split(/\s+/)
    .filter((tok) => tok.length >= 2 && !STOP_WORDS.has(tok));
}

export class Bm25Index {
  private readonly k1 = 1.5;
  private readonly b = 0.75;
  private readonly docTermFreqs = new Map<string, Map<string, number>>();
  private readonly docLengths = new Map<string, number>();
  private readonly docFreq = new Map<string, number>();
  private avgDocLength = 0;
  private docCount = 0;

  constructor(docs: Bm25Document[]) {
    this.docCount = docs.length;
    let totalLen = 0;

    for (const doc of docs) {
      const tokens = tokenize(doc.text);
      const tf = new Map<string, number>();
      for (const tok of tokens) {
        tf.set(tok, (tf.get(tok) ?? 0) + 1);
      }
      this.docTermFreqs.set(doc.id, tf);
      this.docLengths.set(doc.id, tokens.length);
      totalLen += tokens.length;

      for (const uniqueTok of tf.keys()) {
        this.docFreq.set(uniqueTok, (this.docFreq.get(uniqueTok) ?? 0) + 1);
      }
    }

    this.avgDocLength = this.docCount > 0 ? totalLen / this.docCount : 1;
  }

  search(query: string): Bm25Result[] {
    const queryTokens = tokenize(query);
    if (queryTokens.length === 0 || this.docCount === 0) return [];

    const results: Bm25Result[] = [];
    for (const [docId, tf] of this.docTermFreqs.entries()) {
      const docLen = this.docLengths.get(docId) ?? 0;
      let score = 0;

      for (const tok of queryTokens) {
        const freq = tf.get(tok) ?? 0;
        if (freq === 0) continue;
        const df = this.docFreq.get(tok) ?? 0;
        const idf = Math.log(1 + (this.docCount - df + 0.5) / (df + 0.5));
        const numerator = freq * (this.k1 + 1);
        const denominator = freq + this.k1 * (1 - this.b + this.b * (docLen / this.avgDocLength));
        score += idf * (numerator / denominator);
      }

      if (score > 0) {
        results.push({ id: docId, score });
      }
    }

    return results.sort((a, b) => b.score - a.score);
  }
}
