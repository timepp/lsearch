import { DatabaseSync } from "node:sqlite";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { createSemanticSchema, semanticSearch } from "./semantic.ts";
import { logSql } from "./sql.ts";

const APPLICATION_ID = 0x4c535243;
const INDEX_VERSION = 3;
export const MAX_GAP = 50;

export type Query = string[][];

export interface TextRange {
  start: number;
  end: number;
}

export interface Occurrence extends TextRange {
  group: number;
  term: string;
}

export interface Match extends TextRange {
  occurrences: Occurrence[];
}

export interface Index {
  db: DatabaseSync;
  path: string;
  sources: IndexedSource[];
}

export interface IndexedSource {
  id: number;
  path: string;
  aliases: string[];
  sha256: string;
  body: string;
  reused: boolean;
}

export function parseQuery(text: string): Query {
  if (!text.trim()) {
    throw new Error("Query must contain at least one search term.");
  }
  return text.trim().split(/\s+/u).map((group) => {
    const alternatives = group.split("|");
    if (alternatives.some((term) => !term)) {
      throw new Error(
        "Each | needs a term on both sides; keep alternatives in one whitespace group.",
      );
    }
    return [...new Set(alternatives)];
  });
}

function token(character: string): string {
  return `c${character.codePointAt(0)!.toString(16)}`;
}

function encode(text: string): string {
  return Array.from(text, token).join(" ");
}

export function openDatabase(path: string, readOnly = false): DatabaseSync {
  const db = new DatabaseSync(path, { readOnly });
  try {
    db.exec("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;");
    db.exec(readOnly ? "BEGIN" : "BEGIN IMMEDIATE");
    const applicationId = db.prepare("PRAGMA application_id").get()
      ?.application_id;
    let version = db.prepare("PRAGMA user_version").get()?.user_version;
    if (
      !readOnly && applicationId === 0 &&
      version === 0 &&
      !db.prepare(
        "SELECT 1 FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' LIMIT 1",
      ).get()
    ) {
      db.exec(`
        PRAGMA application_id = ${APPLICATION_ID};
        CREATE TABLE content (
          id INTEGER PRIMARY KEY,
          sha256 TEXT NOT NULL UNIQUE,
          body TEXT NOT NULL
        );
        CREATE TABLE source (
          path TEXT PRIMARY KEY,
          content_id INTEGER NOT NULL REFERENCES content(id)
        );
        CREATE INDEX source_content ON source(content_id);
        CREATE VIRTUAL TABLE postings USING fts5(body, content='', tokenize='ascii');
      `);
      version = 2;
    } else {
      if (applicationId !== APPLICATION_ID) {
        throw new Error(`Existing file is not an lsearch index: ${path}`);
      }
      if (
        version !== 2 && version !== INDEX_VERSION
      ) {
        throw new Error(
          `Unsupported lsearch index version. Move aside this index to rebuild: ${path}`,
        );
      }
    }
    if (!readOnly && version === 2) {
      createSemanticSchema(db);
      db.exec(`PRAGMA user_version = ${INDEX_VERSION}`);
    }
    if (!readOnly) db.exec("COMMIT");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function sourcePaths(db: DatabaseSync) {
  return db.prepare("SELECT path, content_id FROM source ORDER BY path").all()
    .map((row) => {
      if (typeof row.path !== "string" || typeof row.content_id !== "number") {
        throw new Error("The lsearch index has invalid source metadata.");
      }
      return { path: row.path, contentId: row.content_id };
    });
}

function printStatus(db: DatabaseSync, path: string, verbose: boolean): void {
  const version = db.prepare("PRAGMA user_version").get()?.user_version;
  const files = sourcePaths(db);
  const contents = new Map<number, {
    sha256: string;
    characters: number;
    han: number;
    paths: number;
  }>();
  let characters = 0;
  let han = 0;
  for (
    const row of db.prepare("SELECT id, sha256, body FROM content ORDER BY id")
      .iterate()
  ) {
    if (
      typeof row.id !== "number" || typeof row.sha256 !== "string" ||
      typeof row.body !== "string"
    ) {
      throw new Error("The lsearch index has invalid content metadata.");
    }
    let count = 0;
    let chinese = 0;
    for (const character of row.body) {
      count++;
      if (/\p{Script=Han}/u.test(character)) chinese++;
    }
    contents.set(row.id, {
      sha256: row.sha256,
      characters: count,
      han: chinese,
      paths: 0,
    });
    characters += count;
    han += chinese;
  }
  for (const file of files) {
    const content = contents.get(file.contentId);
    if (!content) throw new Error("An indexed file has no stored content.");
    content.paths++;
  }
  const profiles = new Map<string, {
    id: number;
    contents: number;
    passages: number;
    bytes: number;
  }>();
  const semantics = new Map<number, {
    profile: number;
    passages: number;
    bytes: number;
  }[]>();
  const rows = version === 2 ? [] : db.prepare(`
    SELECT i.content_id, i.profile, count(c.start_offset) AS passages,
      coalesce(sum(length(c.embedding)), 0) AS vector_bytes
    FROM semantic_index i
    LEFT JOIN semantic_chunk c
      ON c.content_id = i.content_id AND c.profile = i.profile
    GROUP BY i.content_id, i.profile
    ORDER BY i.profile, i.content_id
  `).all();
  let passages = 0;
  let vectorBytes = 0;
  for (const row of rows) {
    if (
      typeof row.content_id !== "number" || typeof row.profile !== "string" ||
      typeof row.passages !== "number" ||
      typeof row.vector_bytes !== "number" ||
      !contents.has(row.content_id)
    ) {
      throw new Error("The lsearch index has invalid semantic metadata.");
    }
    let profile = profiles.get(row.profile);
    if (!profile) {
      profile = { id: profiles.size + 1, contents: 0, passages: 0, bytes: 0 };
      profiles.set(row.profile, profile);
    }
    profile.contents++;
    profile.passages += row.passages;
    profile.bytes += row.vector_bytes;
    const detail = {
      profile: profile.id,
      passages: row.passages,
      bytes: row.vector_bytes,
    };
    const details = semantics.get(row.content_id);
    if (details) details.push(detail);
    else semantics.set(row.content_id, [detail]);
    passages += row.passages;
    vectorBytes += row.vector_bytes;
  }
  console.log(`Database: ${path}`);
  console.log(`Schema version: ${version}`);
  console.log(`Database size (bytes): ${Deno.statSync(path).size}`);
  console.log(`Indexed files: ${files.length}`);
  console.log(`Unique contents: ${contents.size}`);
  console.log(`Characters (unique contents): ${characters}`);
  console.log(`Han characters (unique contents): ${han}`);
  console.log(`Semantic configurations: ${profiles.size}`);
  console.log(`Contents with semantic index: ${semantics.size}`);
  console.log(
    `Contents without semantic index: ${contents.size - semantics.size}`,
  );
  console.log(`Semantic passages: ${passages}`);
  console.log(`Semantic vector bytes: ${vectorBytes}`);
  for (const [configuration, profile] of profiles) {
    console.log(`Semantic profile ${profile.id}: ${configuration}`);
    console.log(
      `  Contents: ${profile.contents}; passages: ${profile.passages}; vector bytes: ${profile.bytes}`,
    );
  }
  if (!verbose) return;
  for (const file of files) {
    const content = contents.get(file.contentId);
    if (!content) throw new Error("An indexed file has no stored content.");
    const details = semantics.get(file.contentId) ?? [];
    console.log(`File: ${JSON.stringify(file.path)}`);
    console.log(`  Content ID: ${file.contentId}`);
    console.log(`  SHA-256: ${content.sha256}`);
    console.log(`  Characters: ${content.characters}`);
    console.log(`  Han characters: ${content.han}`);
    console.log(`  Paths sharing content: ${content.paths}`);
    console.log(
      `  Semantic passages: ${
        details.reduce((sum, detail) => sum + detail.passages, 0)
      }`,
    );
    console.log(`  Semantic configurations: ${details.length}`);
    for (const detail of details) {
      console.log(
        `  Semantic profile ${detail.profile}: ${detail.passages} passages; ${detail.bytes} vector bytes`,
      );
    }
  }
}

function indexedSources(
  db: DatabaseSync,
  requestedPath?: string,
  built = new Set<number>(),
): IndexedSource[] {
  const pathsByContent = new Map<number, string[]>();
  for (const source of sourcePaths(db)) {
    const paths = pathsByContent.get(source.contentId);
    if (paths) paths.push(source.path);
    else pathsByContent.set(source.contentId, [source.path]);
  }
  const rows = requestedPath === undefined
    ? db.prepare("SELECT id, sha256, body FROM content").all()
    : db.prepare(`
      SELECT id, sha256, body FROM content
      WHERE id = (SELECT content_id FROM source WHERE path = ?)
    `).all(requestedPath);
  return rows.map((row): IndexedSource => {
    if (
      typeof row.id !== "number" || typeof row.body !== "string" ||
      typeof row.sha256 !== "string"
    ) {
      throw new Error("The lsearch index has invalid content metadata.");
    }
    const paths = pathsByContent.get(row.id);
    if (!paths?.length) {
      throw new Error("Indexed content has no registered source.");
    }
    const sourcePath = requestedPath ?? paths[0];
    return {
      id: row.id,
      path: sourcePath,
      aliases: paths.filter((path) => path !== sourcePath),
      sha256: row.sha256,
      body: row.body,
      reused: !built.has(row.id),
    };
  }).sort((a, b) => a.path.localeCompare(b.path));
}

export function openCachedIndex(database: string): Index {
  const path = resolve(database);
  const db = openDatabase(path, true);
  try {
    return { db, path, sources: indexedSources(db) };
  } catch (error) {
    db.close();
    throw error;
  }
}

export async function openIndex(
  filename?: string,
  database = join(Deno.cwd(), "lsearch.index"),
): Promise<Index> {
  const requestedPath = filename === undefined
    ? undefined
    : Deno.realPathSync(resolve(filename));
  const path = resolve(database);
  const db = openDatabase(path);
  try {
    const paths = requestedPath === undefined
      ? sourcePaths(db).map((source) => source.path)
      : [requestedPath];
    const updates: { path: string; sha256: string; body: string }[] = [];
    for (const sourcePath of paths) {
      let bytes: Uint8Array<ArrayBuffer>;
      try {
        if (!Deno.statSync(sourcePath).isFile) {
          throw new Error(
            `Input must be a regular UTF-8 text file: ${sourcePath}`,
          );
        }
        bytes = await Deno.readFile(sourcePath);
      } catch (error) {
        if (filename === undefined && error instanceof Deno.errors.NotFound) {
          console.error(
            `Source missing; searching cached content: ${sourcePath}`,
          );
          continue;
        }
        throw error;
      }
      const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
      updates.push({
        path: sourcePath,
        sha256: Array.from(hash, (byte) => byte.toString(16).padStart(2, "0"))
          .join(""),
        body: new TextDecoder("utf-8", { fatal: true }).decode(bytes),
      });
    }
    const built = new Set<number>();
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const source of updates) {
        let row = db.prepare("SELECT id FROM content WHERE sha256 = ?").get(
          source.sha256,
        );
        if (!row) {
          row = db.prepare(
            "INSERT INTO content(sha256, body) VALUES (?, ?) RETURNING id",
          ).get(source.sha256, source.body);
          if (!row || typeof row.id !== "number") {
            throw new Error("Failed to create indexed content.");
          }
          // Character tokens preserve punctuation, whitespace, and code-point offsets.
          db.prepare("INSERT INTO postings(rowid, body) VALUES (?, ?)").run(
            row.id,
            encode(source.body),
          );
          built.add(row.id);
        }
        if (typeof row.id !== "number") {
          throw new Error("The lsearch index has an invalid content ID.");
        }
        db.prepare(`
          INSERT INTO source(path, content_id) VALUES (?, ?)
          ON CONFLICT(path) DO UPDATE SET content_id = excluded.content_id
          WHERE source.content_id != excluded.content_id
        `).run(source.path, row.id);
      }
      const orphaned = db.prepare(`
        SELECT id, body FROM content
        WHERE NOT EXISTS (SELECT 1 FROM source WHERE content_id = content.id)
      `).all();
      for (const row of orphaned) {
        if (typeof row.id !== "number" || typeof row.body !== "string") {
          throw new Error("The lsearch index has invalid content metadata.");
        }
        db.prepare(
          "INSERT INTO postings(postings, rowid, body) VALUES ('delete', ?, ?)",
        ).run(row.id, encode(row.body));
        db.prepare("DELETE FROM content WHERE id = ?").run(row.id);
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    db.exec("BEGIN");
    const sources = indexedSources(db, requestedPath, built);
    if (
      requestedPath !== undefined && sources.length !== 1
    ) {
      throw new Error(`Source is missing from the index: ${requestedPath}`);
    }
    return { db, path, sources };
  } catch (error) {
    db.close();
    throw error;
  }
}

export function findTextOccurrences(body: string, query: Query): Occurrence[] {
  const occurrences: Occurrence[] = [];
  for (const [group, alternatives] of query.entries()) {
    for (const term of alternatives) {
      if (!term.length) throw new Error("Search terms must contain text.");
      const length = Array.from(term).length;
      let unit = 0;
      let offset = 0;
      for (
        let found = body.indexOf(term);
        found >= 0;
        found = body.indexOf(term, found + 1)
      ) {
        offset += Array.from(body.slice(unit, found)).length;
        occurrences.push({ group, term, start: offset, end: offset + length });
        unit = found;
      }
    }
  }
  return occurrences;
}

export function findOccurrences(
  db: DatabaseSync,
  query: Query,
  documentId: number,
  verbose = false,
): Occurrence[] {
  const expression = query.map((group) =>
    `(${group.map((term) => `"${encode(term)}"`).join(" OR ")})`
  ).join(" AND ");
  const filterSql =
    "SELECT 1 FROM postings WHERE postings MATCH ? AND rowid = ? LIMIT 1";
  logSql(filterSql, [expression, documentId], verbose);
  if (
    !db.prepare(filterSql).get(expression, documentId)
  ) {
    return [];
  }
  const vocabularySql =
    "CREATE VIRTUAL TABLE IF NOT EXISTS temp.vocabulary USING fts5vocab(main, postings, 'instance')";
  logSql(vocabularySql, [], verbose);
  db.exec(vocabularySql);
  const positionSql =
    "SELECT offset AS position FROM temp.vocabulary WHERE term = ? AND doc = ? ORDER BY offset";
  const statement = db.prepare(positionSql);
  const positions = new Map<string, Set<number>>();
  function positionsFor(character: string): Set<number> {
    let values = positions.get(character);
    if (!values) {
      const parameter = token(character);
      logSql(positionSql, [parameter, documentId], verbose);
      values = new Set(
        statement.all(parameter, documentId).map((row) => {
          if (typeof row.position !== "number") {
            throw new Error("Invalid FTS position in index.");
          }
          return row.position;
        }),
      );
      positions.set(character, values);
    }
    return values;
  }
  const occurrences: Occurrence[] = [];
  for (const [group, alternatives] of query.entries()) {
    for (const term of alternatives) {
      const characters = Array.from(term);
      const lists = characters.map(positionsFor);
      let anchor = 0;
      for (let index = 1; index < lists.length; index++) {
        if (lists[index].size < lists[anchor].size) anchor = index;
      }
      for (const position of lists[anchor]) {
        const start = position - anchor;
        if (
          start >= 0 &&
          lists.every((values, offset) => values.has(start + offset))
        ) {
          occurrences.push({
            group,
            term,
            start,
            end: start + characters.length,
          });
        }
      }
    }
  }
  return occurrences;
}

export function nearbyMatches(
  occurrences: Occurrence[],
  groupCount: number,
): Match[] {
  const byStart = [...occurrences].sort((a, b) =>
    a.start - b.start || a.end - b.end || a.group - b.group
  );
  const byEnd = [...occurrences].sort((a, b) => a.end - b.end);
  const active = Array.from(
    { length: groupCount },
    () => new Set<Occurrence>(),
  );
  const pending = new Set<Occurrence>();
  const matches = new Map<string, Match>();
  let expired = 0;
  let represented = 0;
  for (const occurrence of byStart) {
    // Pairwise gaps <= 50 exactly when all intervals [start, end + 50] share a point.
    while (
      expired < byEnd.length && byEnd[expired].end + MAX_GAP < occurrence.start
    ) {
      const old = byEnd[expired++];
      if (active[old.group].delete(old) && active[old.group].size === 0) {
        represented--;
      }
      pending.delete(old);
    }
    const group = active[occurrence.group];
    if (group.size === 0) represented++;
    group.add(occurrence);
    pending.add(occurrence);
    if (represented !== groupCount) continue;
    const representatives = active.map((values) => {
      const first = values.values().next().value;
      if (!first) throw new Error("Missing active query condition.");
      return first;
    });
    for (const anchor of pending) {
      const selected = representatives.map((value, group) =>
        group === anchor.group ? anchor : value
      );
      const start = Math.min(...selected.map((value) => value.start));
      const end = Math.max(...selected.map((value) => value.end));
      const key = selected.map((value) => `${value.start}:${value.end}`).join(
        ";",
      );
      matches.set(key, { start, end, occurrences: selected });
    }
    pending.clear();
  }
  const sorted = [...matches.values()].sort((a, b) =>
    a.start - b.start || a.end - b.end
  );
  if (groupCount === 1) return sorted;
  const merged: Match[] = [];
  for (const match of sorted) {
    const previous = merged.at(-1);
    if (previous && match.start < previous.end) {
      previous.end = Math.max(previous.end, match.end);
      previous.occurrences.push(...match.occurrences);
    } else {
      merged.push(match);
    }
  }
  for (const match of merged) {
    match.occurrences = [...new Set(match.occurrences)];
  }
  return merged;
}

export function lineStarts(characters: string[]): number[] {
  const starts = [0];
  for (const [offset, character] of characters.entries()) {
    if (character === "\n") starts.push(offset + 1);
  }
  return starts;
}

export function location(starts: number[], offset: number) {
  let low = 0;
  let high = starts.length;
  while (low + 1 < high) {
    const middle = Math.floor((low + high) / 2);
    if (starts[middle] <= offset) low = middle;
    else high = middle;
  }
  return { line: low + 1, column: offset - starts[low] + 1 };
}

export function snippet(
  characters: string[],
  match: TextRange & { occurrences?: readonly TextRange[] },
  color = false,
): string {
  function text(start: number, end: number): string {
    return JSON.stringify(characters.slice(start, end).join("")).slice(1, -1);
  }
  const start = Math.max(0, match.start - 30);
  const end = Math.min(characters.length, match.end + 30);
  const ranges: { start: number; end: number }[] = [];
  for (
    const occurrence of [...(match.occurrences ?? [match])].sort((a, b) =>
      a.start - b.start
    )
  ) {
    const previous = ranges.at(-1);
    if (previous && occurrence.start <= previous.end) {
      previous.end = Math.max(previous.end, occurrence.end);
    } else {
      ranges.push({ start: occurrence.start, end: occurrence.end });
    }
  }
  let cursor = start;
  const parts = [start > 0 ? "..." : ""];
  for (const range of ranges) {
    parts.push(
      text(cursor, range.start),
      color
        ? `\x1b[33m${text(range.start, range.end)}\x1b[39m`
        : `[${text(range.start, range.end)}]`,
    );
    cursor = range.end;
  }
  parts.push(
    text(cursor, end),
    end < characters.length ? "..." : "",
  );
  return `"${parts.join("")}"`;
}

export async function main(
  args: string[],
  directory = Deno.cwd(),
): Promise<void> {
  const { values, positionals } = parseArgs({
    args,
    options: {
      verbose: { type: "boolean", short: "v" },
      help: { type: "boolean", short: "h" },
      semantic: { type: "boolean" },
      window: { type: "string" },
      "top-k": { type: "string" },
      db: { type: "string" },
    },
    allowPositionals: true,
  });
  const usage =
    'Usage: deno run -A lsearch.ts [-v] [--db <path>] [--semantic [--window N] [--top-k K]] [<file>] ["<query>"]';
  if (values.help && positionals.length === 0) {
    console.log(usage);
    console.log('Examples: "今天 出去", "今天 出去|回来"');
    console.log("Omit <file> to refresh and search all registered files.");
    console.log("Omit <query> to show read-only database status.");
    console.log(
      "-v, --verbose: Print search SQL, or include per-file status details.",
    );
    console.log("--db <path>: Database file (default ./lsearch.index).");
    console.log(
      "--semantic: Search by meaning with local qwen3-embedding:0.6b.",
    );
    console.log("--window N: Adjacent semantic chunks (default 1).");
    console.log(
      "--top-k K: Semantic results across all searched content (default 5).",
    );
    console.log(
      "Whitespace = AND; | within a group = OR; unordered pairwise gaps <= 50 characters.",
    );
    return;
  }
  if (
    positionals.length > 2 || values.help
  ) {
    throw new Error(usage);
  }
  if (values.db !== undefined && !values.db.trim()) {
    throw new Error("--db must contain a database file path.");
  }
  const database = resolve(directory, values.db ?? "lsearch.index");
  if (positionals.length === 0) {
    const db = openDatabase(database, true);
    try {
      printStatus(db, database, values.verbose === true);
    } finally {
      db.close();
    }
    return;
  }
  if (
    !values.semantic &&
    (values.window !== undefined || values["top-k"] !== undefined)
  ) {
    throw new Error("--window and --top-k require --semantic.");
  }
  const filename = positionals.length === 2 ? positionals[0] : undefined;
  const queryText = positionals[positionals.length - 1];
  if (!queryText.trim()) throw new Error("Query must contain text.");
  const query = values.semantic ? undefined : parseQuery(queryText);
  const window = Number(values.window ?? 1);
  const topK = Number(values["top-k"] ?? 5);
  if (
    !Number.isSafeInteger(window) || window < 1 ||
    !Number.isSafeInteger(topK) || topK < 1
  ) {
    throw new Error("--window and --top-k must be positive safe integers.");
  }
  const index = await openIndex(filename, database);
  try {
    console.error(`Index: ${index.path}`);
    let total = 0;
    const color = Deno.stdout.isTerminal() && !Deno.noColor;
    const printAliases = (source: IndexedSource): void => {
      if (source.aliases.length) {
        console.log(
          `Shared content index with: ${
            source.aliases.map((path) => JSON.stringify(path)).join(", ")
          }`,
        );
      }
    };
    if (query === undefined) {
      const matches = await semanticSearch(index, queryText, {
        window,
        topK,
        verbose: values.verbose,
      });
      for (const match of matches) {
        const { source } = match;
        const characters = Array.from(source.body);
        const { line, column } = location(lineStarts(characters), match.start);
        printAliases(source);
        console.log(
          `${source.path}:${line}:${column} (similarity=${
            match.score.toFixed(4)
          })`,
        );
        console.log(snippet(characters, match, color));
      }
      console.log(
        matches.length ? `${matches.length} semantic matches.` : "No matches.",
      );
      return;
    }
    for (const source of index.sources) {
      console.error(
        `Content index ${source.reused ? "reused" : "built"}: ${source.path}`,
      );
      const matches = nearbyMatches(
        findOccurrences(index.db, query, source.id, values.verbose),
        query.length,
      );
      if (!matches.length) continue;
      printAliases(source);
      const characters = Array.from(source.body);
      const starts = lineStarts(characters);
      for (const match of matches) {
        const { line, column } = location(starts, match.start);
        console.log(`${source.path}:${line}:${column}`);
        console.log(snippet(characters, match, color));
      }
      total += matches.length;
    }
    console.log(total ? `${total} matching windows.` : "No matches.");
  } finally {
    index.db.close();
  }
}

if (import.meta.main) {
  try {
    await main(Deno.args);
  } catch (error) {
    console.error(
      `Error: ${error instanceof Error ? error.message : String(error)}`,
    );
    Deno.exitCode = 1;
  }
}
