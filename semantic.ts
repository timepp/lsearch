import type { DatabaseSync } from "node:sqlite";
import type { Index, IndexedSource, TextRange } from "./lsearch.ts";
import { logSql, type SqlParameter } from "./sql.ts";

const MODEL = "qwen3-embedding:0.6b";
const DIMENSIONS = 1024;
const CHUNK_SIZE = 500;
const OVERLAP = 100;
const BATCH_SIZE = 8;
const OLLAMA = "http://127.0.0.1:11434";
const INSTRUCTION =
  "Retrieve passages from Chinese novels that match the described events, character relationships, and emotional changes.";

export interface SemanticMatch extends TextRange {
  source: IndexedSource;
  score: number;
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

export function semanticWindows(body: string, window: number): TextRange[] {
  if (!Number.isSafeInteger(window) || window < 1) {
    throw new Error("--window must be a positive safe integer.");
  }
  const characters = Array.from(body);
  const chunks: TextRange[] = [];
  for (let start = 0; start < characters.length;) {
    let end = Math.min(start + CHUNK_SIZE, characters.length);
    if (end < characters.length) {
      for (let offset = end; offset > start + CHUNK_SIZE / 2; offset--) {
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

async function ollama(path: string, body?: unknown): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(`${OLLAMA}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(300_000),
    });
  } catch (error) {
    throw new Error(
      `Ollama request failed at ${OLLAMA}${path}. Ensure Ollama is running.`,
      { cause: error },
    );
  }
  if (!response.ok) {
    throw new Error(
      `Ollama ${path} failed (${response.status}): ${
        (await response.text()).slice(0, 1000)
      }`,
    );
  }
  return await response.json();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

async function modelDigest(): Promise<string> {
  const data = await ollama("/api/tags");
  if (!isRecord(data) || !Array.isArray(data.models)) {
    throw new Error("Ollama returned an invalid model list.");
  }
  const model: unknown = data.models.find((value: unknown) =>
    isRecord(value) && value.name === MODEL
  );
  if (!isRecord(model)) {
    throw new Error(`Model ${MODEL} is missing. Run: ollama pull ${MODEL}`);
  }
  if (typeof model.digest !== "string" || !model.digest) {
    throw new Error("Ollama returned an invalid model digest.");
  }
  return model.digest;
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

function compare(a: SemanticMatch, b: SemanticMatch): number {
  return a.score - b.score || b.source.path.localeCompare(a.source.path) ||
    b.start - a.start;
}

function offer(
  heap: SemanticMatch[],
  match: SemanticMatch,
  limit: number,
): void {
  if (heap.length < limit) {
    heap.push(match);
    let index = heap.length - 1;
    while (index > 0) {
      const parent = Math.floor((index - 1) / 2);
      if (compare(heap[index], heap[parent]) >= 0) break;
      [heap[index], heap[parent]] = [heap[parent], heap[index]];
      index = parent;
    }
    return;
  }
  if (compare(match, heap[0]) <= 0) return;
  heap[0] = match;
  let index = 0;
  while (index * 2 + 1 < heap.length) {
    let child = index * 2 + 1;
    if (
      child + 1 < heap.length && compare(heap[child + 1], heap[child]) < 0
    ) child++;
    if (compare(heap[index], heap[child]) <= 0) break;
    [heap[index], heap[child]] = [heap[child], heap[index]];
    index = child;
  }
}

export async function semanticSearch(
  index: Index,
  query: string,
  { window = 1, topK = 5, verbose = false } = {},
): Promise<SemanticMatch[]> {
  if (!query.trim()) throw new Error("Semantic query must contain text.");
  for (const [name, value] of Object.entries({ window, "top-k": topK })) {
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new Error(`--${name} must be a positive safe integer.`);
    }
  }
  const documents = index.sources.map((source) => ({
    source,
    windows: semanticWindows(source.body, window),
  }));
  if (!documents.some((document) => document.windows.length)) return [];
  const { db } = index;
  // Release the keyword-search snapshot before network calls and cache writes.
  db.exec("COMMIT");
  const profile = JSON.stringify({
    model: MODEL,
    digest: await modelDigest(),
    dimensions: DIMENSIONS,
    chunkSize: CHUNK_SIZE,
    overlap: OVERLAP,
    window,
    format: 1,
  });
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
  }
  for (const { source, windows } of documents) {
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
    console.error(
      `Building semantic index (${windows.length} passages, window ${window}): ${source.path}`,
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
  const [queryVector] = await embed([
    `Instruct: ${INSTRUCTION}\nQuery: ${query}`,
  ]);
  db.exec("BEGIN");
  const heap: SemanticMatch[] = [];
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
      offer(heap, {
        source,
        start: expected.start,
        end: expected.end,
        score: similarity(row.embedding, queryVector),
      }, topK);
    }
    if (count !== windows.length) {
      throw new Error("The semantic index has missing passages.");
    }
  }
  return heap.sort((a, b) => compare(b, a));
}
