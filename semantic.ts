import type { DatabaseSync } from "node:sqlite";
import type { Index, IndexedSource, TextRange } from "./lsearch.ts";
import { logSql, type SqlParameter } from "./sql.ts";
import {
  ensureOllama,
  installedModelDigest,
  isRecord,
  MODEL,
  ollama,
} from "./ollama.ts";

const DIMENSIONS = 1024;
export const DEFAULT_CHUNK_SIZE = 500;
const OVERLAP = 100;
const BATCH_SIZE = 8;
const COMPOUND_CANDIDATES = 100;
const MAX_CHUNK_DISTANCE = 2;
export const SEMANTIC_INSTRUCTION =
  "Retrieve passages from Chinese novels that match the described events, character relationships, and emotional changes.";

export interface SemanticMatch extends TextRange {
  source: IndexedSource;
  score: number;
}

export interface SemanticCandidate extends SemanticMatch {
  chunk: number;
}

export function parseSemanticQuery(query: string): string[][] {
  const stages: string[][] = [[]];
  for (const [index, part] of query.split(/(&&|->)/u).entries()) {
    if (index % 2) {
      if (part === "->") stages.push([]);
    } else {
      if (!part.trim()) {
        throw new Error("Semantic query must contain text between operators.");
      }
      stages[stages.length - 1].push(part.trim());
    }
  }
  return stages;
}

export function createSemanticSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE semantic_index (
      content_id INTEGER NOT NULL REFERENCES content(id) ON DELETE CASCADE,
      profile TEXT NOT NULL,
      chunk_count INTEGER NOT NULL CHECK (chunk_count >= 0),
      PRIMARY KEY (content_id, profile)
    );
    CREATE TABLE semantic_chunk (
      content_id INTEGER NOT NULL,
      profile TEXT NOT NULL,
      start_offset INTEGER NOT NULL,
      end_offset INTEGER NOT NULL,
      embedding BLOB NOT NULL,
      PRIMARY KEY (content_id, profile, start_offset),
      FOREIGN KEY (content_id, profile)
        REFERENCES semantic_index(content_id, profile) ON DELETE CASCADE
    );
  `);
}

export function validateChunkSize(chunkSize: number): void {
  if (!Number.isSafeInteger(chunkSize) || chunkSize < OVERLAP * 2) {
    throw new Error(
      `--chunk-size must be a safe integer of at least ${OVERLAP * 2}.`,
    );
  }
}

export function semanticWindows(
  body: string,
  window: number,
  chunkSize = DEFAULT_CHUNK_SIZE,
): TextRange[] {
  if (!Number.isSafeInteger(window) || window < 1) {
    throw new Error("--window must be a positive safe integer.");
  }
  const characters = Array.from(body);
  validateChunkSize(chunkSize);
  const chunks: TextRange[] = [];
  for (let start = 0; start < characters.length;) {
    let end = Math.min(start + chunkSize, characters.length);
    if (end < characters.length) {
      for (let offset = end; offset > start + chunkSize / 2; offset--) {
        if (/[\n\u3002\uff01\uff1f.!?]/u.test(characters[offset - 1])) {
          end = offset;
          break;
        }
      }
    }
    chunks.push({ start, end });
    if (end === characters.length) break;
    start = end - OVERLAP;
  }
  if (!chunks.length) return [];
  const size = Math.min(window, chunks.length);
  return Array.from({ length: chunks.length - size + 1 }, (_, index) => ({
    start: chunks[index].start,
    end: chunks[index + size - 1].end,
  })).filter(({ start, end }) =>
    characters.slice(start, end).join("").trim().length > 0
  );
}

async function embed(input: string[]): Promise<Float32Array[]> {
  const data = await ollama("/api/embed", {
    model: MODEL,
    input,
    dimensions: DIMENSIONS,
    truncate: false,
  });
  if (
    !isRecord(data) || !Array.isArray(data.embeddings) ||
    data.embeddings.length !== input.length
  ) {
    throw new Error("Ollama returned the wrong number of embeddings.");
  }
  return data.embeddings.map((value: unknown) => {
    if (!Array.isArray(value) || value.length !== DIMENSIONS) {
      throw new Error(`Ollama embeddings must have ${DIMENSIONS} dimensions.`);
    }
    const numbers = value.map((element: unknown) => {
      if (typeof element !== "number" || !Number.isFinite(element)) {
        throw new Error("Ollama returned a non-finite embedding value.");
      }
      return element;
    });
    const norm = Math.hypot(...numbers);
    if (!Number.isFinite(norm) || norm === 0) {
      throw new Error("Ollama returned an invalid embedding norm.");
    }
    return Float32Array.from(numbers, (element) => element / norm);
  });
}

function encodeVector(vector: Float32Array): Uint8Array {
  const bytes = new Uint8Array(DIMENSIONS * 4);
  const view = new DataView(bytes.buffer);
  vector.forEach((value, index) => view.setFloat32(index * 4, value, true));
  return bytes;
}

function similarity(bytes: Uint8Array, query: Float32Array): number {
  if (bytes.byteLength !== DIMENSIONS * 4) {
    throw new Error("The semantic index has an invalid vector size.");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let score = 0;
  let norm = 0;
  for (let index = 0; index < DIMENSIONS; index++) {
    const value = view.getFloat32(index * 4, true);
    score += value * query[index];
    norm += value * value;
  }
  if (!Number.isFinite(norm) || Math.abs(norm - 1) > 0.001) {
    throw new Error("The semantic index has an invalid normalized vector.");
  }
  return Math.max(-1, Math.min(1, score));
}

export function compareSemanticMatches(
  a: SemanticMatch,
  b: SemanticMatch,
): number {
  return a.score - b.score || b.source.path.localeCompare(a.source.path) ||
    b.start - a.start;
}

function offer<T extends SemanticMatch>(
  heap: T[],
  match: T,
  limit: number,
): void {
  if (heap.length < limit) {
    heap.push(match);
    let index = heap.length - 1;
    while (index > 0) {
      const parent = Math.floor((index - 1) / 2);
      if (compareSemanticMatches(heap[index], heap[parent]) >= 0) break;
      [heap[index], heap[parent]] = [heap[parent], heap[index]];
      index = parent;
    }
    return;
  }
  if (compareSemanticMatches(match, heap[0]) <= 0) return;
  heap[0] = match;
  let index = 0;
  while (index * 2 + 1 < heap.length) {
    let child = index * 2 + 1;
    if (
      child + 1 < heap.length &&
      compareSemanticMatches(heap[child + 1], heap[child]) < 0
    ) child++;
    if (compareSemanticMatches(heap[index], heap[child]) <= 0) break;
    [heap[index], heap[child]] = [heap[child], heap[index]];
    index = child;
  }
}

export interface SemanticQuery {
  query: string;
  window: number;
  chunkSize: number;
  profile: string;
  vectors?: Float32Array[];
}

export async function prepareSemanticQuery(
  query: string,
  window: number,
  cachedOnly: boolean,
  chunkSize = DEFAULT_CHUNK_SIZE,
): Promise<SemanticQuery> {
  parseSemanticQuery(query);
  if (!Number.isSafeInteger(window) || window < 1) {
    throw new Error("--window must be a positive safe integer.");
  }
  return {
    query,
    window,
    chunkSize,
    profile: await semanticProfile(window, cachedOnly, chunkSize),
  };
}

export async function semanticProfile(
  window: number,
  cachedOnly: boolean,
  chunkSize = DEFAULT_CHUNK_SIZE,
): Promise<string> {
  if (!Number.isSafeInteger(window) || window < 1) {
    throw new Error("--window must be a positive safe integer.");
  }
  validateChunkSize(chunkSize);
  return JSON.stringify({
    model: MODEL,
    digest: await (cachedOnly ? installedModelDigest() : ensureOllama()),
    dimensions: DIMENSIONS,
    chunkSize,
    overlap: OVERLAP,
    window,
    format: 1,
  });
}

export async function buildSemanticIndex(
  index: Index,
  {
    window = 1,
    chunkSize = DEFAULT_CHUNK_SIZE,
    verbose = false,
    cachedOnly = false,
    profile,
  }: {
    window?: number;
    chunkSize?: number;
    verbose?: boolean;
    cachedOnly?: boolean;
    profile?: string;
  } = {},
) {
  if (!Number.isSafeInteger(window) || window < 1) {
    throw new Error("--window must be a positive safe integer.");
  }
  const documents = index.sources.map((source) => ({
    source,
    windows: semanticWindows(source.body, window, chunkSize),
  }));
  const { db } = index;
  // Keep the read-only snapshot stable; release writable snapshots for cache writes.
  if (!cachedOnly) db.exec("COMMIT");
  profile ??= await semanticProfile(window, cachedOnly, chunkSize);
  function trace(sql: string, parameters: SqlParameter[] = []): string {
    logSql(sql, parameters, verbose);
    return sql;
  }
  function checkContent(source: IndexedSource): void {
    const sql = trace(
      "SELECT 1 FROM content WHERE id = ? AND sha256 = ?",
      [source.id, source.sha256],
    );
    if (!db.prepare(sql).get(source.id, source.sha256)) {
      throw new Error("Indexed content changed during semantic search; retry.");
    }
    if (
      cachedOnly &&
      db.prepare("PRAGMA user_version").get()?.user_version === 2
    ) {
      throw new Error(
        "Semantic cache is missing. Build it with the CLI first.",
      );
    }
  }
  for (const { source, windows } of documents) {
    checkContent(source);
    const cacheSql = trace(
      "SELECT chunk_count FROM semantic_index WHERE content_id = ? AND profile = ?",
      [source.id, profile],
    );
    const cached = db.prepare(cacheSql).get(source.id, profile);
    if (cached) {
      if (cached.chunk_count !== windows.length) {
        throw new Error("The semantic index has an invalid passage count.");
      }
      console.error(
        `Semantic index reused (${windows.length} passages): ${source.path}`,
      );
      continue;
    }
    if (cachedOnly) {
      throw new Error(
        `Semantic cache is missing for ${source.path} (window ${window}, chunk size ${chunkSize}, current model digest). Build it with the CLI first.`,
      );
    }
    console.error(
      `Building semantic index (${windows.length} passages, window ${window}, chunk size ${chunkSize}): ${source.path}`,
    );
    const characters = Array.from(source.body);
    const vectors: Uint8Array[] = [];
    for (let offset = 0; offset < windows.length; offset += BATCH_SIZE) {
      const batch = windows.slice(offset, offset + BATCH_SIZE);
      const embeddings = await embed(
        batch.map(({ start, end }) => characters.slice(start, end).join("")),
      );
      vectors.push(...embeddings.map(encodeVector));
      console.error(`Embedded ${vectors.length}/${windows.length} passages.`);
    }
    db.exec("BEGIN IMMEDIATE");
    try {
      checkContent(source);
      const markerSql = trace(
        "INSERT INTO semantic_index(content_id, profile, chunk_count) VALUES (?, ?, ?) ON CONFLICT DO NOTHING",
        [source.id, profile, windows.length],
      );
      const inserted = db.prepare(markerSql).run(
        source.id,
        profile,
        windows.length,
      );
      if (inserted.changes) {
        const sql =
          "INSERT INTO semantic_chunk(content_id, profile, start_offset, end_offset, embedding) VALUES (?, ?, ?, ?, ?)";
        const statement = db.prepare(sql);
        for (const [offset, range] of windows.entries()) {
          const parameters = [
            source.id,
            profile,
            range.start,
            range.end,
            vectors[offset],
          ];
          trace(sql, parameters);
          statement.run(...parameters);
        }
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  if (!cachedOnly) db.exec("BEGIN");
  return { documents, profile, checkContent, trace };
}

interface SemanticSearchOptions {
  window?: number;
  chunkSize?: number;
  topK?: number;
  verbose?: boolean;
  cachedOnly?: boolean;
  preparedQuery?: SemanticQuery;
}

export async function semanticCandidates(
  index: Index,
  query: string,
  {
    window = 1,
    chunkSize = DEFAULT_CHUNK_SIZE,
    topK = 5,
    verbose = false,
    cachedOnly = false,
    preparedQuery,
  }: SemanticSearchOptions = {},
): Promise<SemanticCandidate[][]> {
  const stages = parseSemanticQuery(query);
  for (const [name, value] of Object.entries({ window, "top-k": topK })) {
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new Error(`--${name} must be a positive safe integer.`);
    }
  }
  const clauses = stages.flat();
  const heaps: SemanticCandidate[][] = clauses.map(() => []);
  if (!index.sources.some((source) => source.body.trim())) return heaps;
  const prepared = preparedQuery ??
    await prepareSemanticQuery(query, window, cachedOnly, chunkSize);
  if (
    prepared.query !== query || prepared.window !== window ||
    prepared.chunkSize !== chunkSize
  ) {
    throw new Error("Prepared semantic query does not match the search.");
  }
  const { documents, profile, checkContent, trace } = await buildSemanticIndex(
    index,
    {
      window,
      chunkSize,
      verbose,
      cachedOnly,
      profile: prepared.profile,
    },
  );
  const { db } = index;
  if (!cachedOnly) db.exec("COMMIT");
  if (!prepared.vectors) {
    const vectors: Float32Array[] = [];
    for (let offset = 0; offset < clauses.length; offset += BATCH_SIZE) {
      vectors.push(
        ...await embed(
          clauses.slice(offset, offset + BATCH_SIZE).map((clause) =>
            `Instruct: ${SEMANTIC_INSTRUCTION}\nQuery: ${
              clauses.length === 1 ? query : clause
            }`
          ),
        ),
      );
    }
    prepared.vectors = vectors;
  }
  if (!cachedOnly) db.exec("BEGIN");
  const limit = clauses.length === 1
    ? topK
    : Math.max(COMPOUND_CANDIDATES, topK);
  for (const { source, windows } of documents) {
    checkContent(source);
    const sql = trace(
      "SELECT start_offset, end_offset, embedding FROM semantic_chunk WHERE content_id = ? AND profile = ? ORDER BY start_offset",
      [source.id, profile],
    );
    let count = 0;
    for (const row of db.prepare(sql).iterate(source.id, profile)) {
      const expected = windows[count++];
      if (
        !expected || row.start_offset !== expected.start ||
        row.end_offset !== expected.end ||
        !(row.embedding instanceof Uint8Array)
      ) {
        throw new Error("The semantic index has invalid passage metadata.");
      }
      for (const [clause, vector] of prepared.vectors.entries()) {
        offer(heaps[clause], {
          source,
          chunk: count - 1,
          start: expected.start,
          end: expected.end,
          score: similarity(row.embedding, vector),
        }, limit);
      }
    }
    if (count !== windows.length) {
      throw new Error("The semantic index has missing passages.");
    }
  }
  return heaps;
}

export function rankSemanticCandidates(
  candidates: SemanticCandidate[][],
  stages: string[][],
  topK: number,
): SemanticMatch[] {
  const limit = candidates.length === 1
    ? topK
    : Math.max(COMPOUND_CANDIDATES, topK);
  const ranked = candidates.map((matches) =>
    matches.sort((a, b) => compareSemanticMatches(b, a)).slice(0, limit)
  );
  if (ranked.length === 1) {
    return ranked[0].map(({ source, start, end, score }) => ({
      source,
      start,
      end,
      score,
    }));
  }
  type RankedCandidate = { match: SemanticCandidate; rank: number };
  const books = new Map<
    number,
    Map<number, RankedCandidate>[]
  >();
  for (const [clause, matches] of ranked.entries()) {
    for (const [rank, match] of matches.entries()) {
      let book = books.get(match.source.id);
      if (!book) {
        book = ranked.map(() => new Map());
        books.set(match.source.id, book);
      }
      book[clause].set(match.chunk, { match, rank: rank + 1 });
    }
  }
  const combined: SemanticMatch[] = [];
  for (const book of books.values()) {
    if (book.some((clause) => !clause.size)) continue;
    const starts = new Set(book.flatMap((clause) => [...clause.keys()]));
    const ranges = new Map<string, SemanticMatch>();
    for (const start of starts) {
      for (let width = 0; width <= MAX_CHUNK_DISTANCE; width++) {
        const end = start + width;
        type Path = { matches: SemanticCandidate[]; rankSum: number };
        let paths = new Map<number, Path>([[start, {
          matches: [],
          rankSum: 0,
        }]]);
        let clause = 0;
        // A stage boundary bounds all clauses in the stage, including unordered ones.
        for (const stage of stages) {
          const next = new Map<number, Path>();
          for (const [lower, path] of paths) {
            for (let upper = lower; upper <= end; upper++) {
              const matches = [...path.matches];
              let rankSum = path.rankSum;
              for (let index = 0; index < stage.length; index++) {
                let best: RankedCandidate | undefined;
                for (let chunk = lower; chunk <= upper; chunk++) {
                  const candidate = book[clause + index].get(chunk);
                  if (candidate && (!best || candidate.rank < best.rank)) {
                    best = candidate;
                  }
                }
                if (!best) break;
                matches.push(best.match);
                rankSum += best.rank;
              }
              if (
                matches.length === path.matches.length + stage.length &&
                rankSum < (next.get(upper)?.rankSum ?? Infinity)
              ) {
                next.set(upper, { matches, rankSum });
              }
            }
          }
          paths = next;
          clause += stage.length;
        }
        for (const path of paths.values()) {
          const match = {
            source: path.matches[0].source,
            start: Math.min(...path.matches.map((match) => match.start)),
            end: Math.max(...path.matches.map((match) => match.end)),
            score: ranked.length / path.rankSum / (1 + width * 0.1),
          };
          const key = `${match.start}:${match.end}`;
          if (match.score > (ranges.get(key)?.score ?? -Infinity)) {
            ranges.set(key, match);
          }
        }
      }
    }
    const distinct: SemanticMatch[] = [];
    for (
      const match of [...ranges.values()].sort((a, b) =>
        compareSemanticMatches(b, a)
      )
    ) {
      if (
        distinct.every((other) =>
          match.start >= other.end || match.end <= other.start
        )
      ) distinct.push(match);
    }
    combined.push(...distinct);
  }
  return combined.sort((a, b) => compareSemanticMatches(b, a)).slice(0, topK);
}

export async function semanticSearch(
  index: Index,
  query: string,
  options: SemanticSearchOptions = {},
): Promise<SemanticMatch[]> {
  return rankSemanticCandidates(
    await semanticCandidates(index, query, options),
    parseSemanticQuery(query),
    options.topK ?? 5,
  );
}
