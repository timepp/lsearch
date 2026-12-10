import { DatabaseSync } from "node:sqlite";
import { Buffer } from "node:buffer";
import { basename, dirname, extname, join, parse, resolve } from "node:path";
import {
  type IndexedSource,
  openCachedIndex,
  readSourceFile,
} from "./lsearch.ts";
import {
  buildSemanticIndex,
  createSemanticSchema,
  DEFAULT_CHUNK_SIZE,
  SEMANTIC_INSTRUCTION,
  semanticProfile,
} from "./semantic.ts";

const APPLICATION_ID = 0x53454231;
const FORMAT_VERSION = 1;

export interface SEBMetadata {
  title: string;
  sha256: string;
  bytes: number;
  characters: number;
}

export function openSEB(path: string, readOnly = true): DatabaseSync {
  if (!readOnly && !Deno.statSync(path).isFile) {
    throw new Error(`Not an ebook file: ${path}`);
  }
  const db = new DatabaseSync(path, { readOnly });
  try {
    db.exec("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;");
    db.exec(readOnly ? "BEGIN" : "BEGIN IMMEDIATE");
    if (
      db.prepare("PRAGMA application_id").get()?.application_id !==
        APPLICATION_ID ||
      db.prepare("PRAGMA user_version").get()?.user_version !== FORMAT_VERSION
    ) {
      throw new Error(`Unsupported semantic ebook format: ${path}`);
    }
    if (
      db.prepare("SELECT value FROM metadata WHERE key = 'query_instruction'")
          .get()?.value !== SEMANTIC_INSTRUCTION ||
      db.prepare("SELECT value FROM metadata WHERE key = 'offset_unit'")
          .get()?.value !== "unicode-code-point"
    ) {
      throw new Error(
        `Unsupported semantic ebook search configuration: ${path}`,
      );
    }
    if (!readOnly) db.exec("COMMIT");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function readBookNames(db: DatabaseSync, contentId: number): string {
  if (
    !db.prepare(
      "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'book_annotations'",
    ).get()
  ) return "";
  const row = db.prepare(
    "SELECT person_names FROM book_annotations WHERE content_id = ?",
  ).get(contentId);
  if (!row) return "";
  if (typeof row.person_names !== "string") {
    throw new Error("Invalid book character annotations.");
  }
  return row.person_names;
}

export function writeBookNames(
  db: DatabaseSync,
  contentId: number,
  names: string,
): void {
  db.exec(`CREATE TABLE IF NOT EXISTS book_annotations (
    content_id INTEGER PRIMARY KEY REFERENCES content(id) ON DELETE CASCADE,
    person_names TEXT NOT NULL
  )`);
  db.prepare(`INSERT INTO book_annotations VALUES (?, ?)
    ON CONFLICT(content_id) DO UPDATE SET person_names = excluded.person_names`)
    .run(contentId, names);
}

export function readSEBMetadata(db: DatabaseSync): SEBMetadata {
  const row = db.prepare(
    "SELECT title, sha256, bytes, characters FROM content WHERE id = 1",
  ).get();
  if (
    !row || typeof row.title !== "string" || !row.title.trim() ||
    typeof row.sha256 !== "string" || !/^[0-9a-f]{64}$/u.test(row.sha256) ||
    typeof row.bytes !== "number" || !Number.isSafeInteger(row.bytes) ||
    row.bytes < 0 ||
    typeof row.characters !== "number" ||
    !Number.isSafeInteger(row.characters) || row.characters < 0
  ) {
    throw new Error("The semantic ebook has invalid book metadata.");
  }
  return {
    title: row.title,
    sha256: row.sha256,
    bytes: row.bytes,
    characters: row.characters,
  };
}

function copySemanticCache(
  from: DatabaseSync,
  sourceId: number,
  to: DatabaseSync,
  targetId: number,
): void {
  for (
    const profile of from.prepare(
      "SELECT profile, chunk_count FROM semantic_index WHERE content_id = ?",
    ).iterate(sourceId)
  ) {
    if (
      typeof profile.profile !== "string" ||
      typeof profile.chunk_count !== "number"
    ) {
      throw new Error("Invalid source semantic profile.");
    }
    to.prepare("INSERT INTO semantic_index VALUES (?, ?, ?)")
      .run(targetId, profile.profile, profile.chunk_count);
    const insert = to.prepare(
      "INSERT INTO semantic_chunk VALUES (?, ?, ?, ?, ?)",
    );
    let count = 0;
    for (
      const chunk of from.prepare(`
      SELECT start_offset, end_offset, embedding FROM semantic_chunk
      WHERE content_id = ? AND profile = ? ORDER BY start_offset
    `).iterate(sourceId, profile.profile)
    ) {
      if (
        typeof chunk.start_offset !== "number" ||
        typeof chunk.end_offset !== "number" ||
        !(chunk.embedding instanceof Uint8Array)
      ) throw new Error("Invalid source semantic passage.");
      insert.run(
        targetId,
        profile.profile,
        chunk.start_offset,
        chunk.end_offset,
        chunk.embedding,
      );
      count++;
    }
    if (count !== profile.chunk_count) {
      throw new Error("The source semantic cache has missing passages.");
    }
  }
}

function initializeSEB(
  db: DatabaseSync,
  title: string,
  source: Pick<IndexedSource, "sha256" | "body">,
): void {
  db.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA application_id = ${APPLICATION_ID};
    PRAGMA user_version = ${FORMAT_VERSION};
    BEGIN IMMEDIATE;
    CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE content (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      title TEXT NOT NULL,
      sha256 TEXT NOT NULL,
      body TEXT NOT NULL,
      bytes INTEGER NOT NULL CHECK (bytes >= 0),
      characters INTEGER NOT NULL CHECK (characters >= 0)
    );
  `);
  createSemanticSchema(db);
  const metadata = db.prepare("INSERT INTO metadata VALUES (?, ?)");
  metadata.run("query_instruction", SEMANTIC_INSTRUCTION);
  metadata.run("offset_unit", "unicode-code-point");
  db.prepare("INSERT INTO content VALUES (1, ?, ?, ?, ?, ?)").run(
    title,
    source.sha256,
    source.body,
    Buffer.byteLength(source.body, "utf8"),
    Array.from(source.body).length,
  );
}

function writeSEB(
  path: string,
  title: string,
  source: IndexedSource,
  cache: DatabaseSync,
): void {
  const db = new DatabaseSync(path);
  try {
    initializeSEB(db, title, source);
    copySemanticCache(cache, source.id, db, 1);
    const names = readBookNames(cache, source.id);
    if (names) writeBookNames(db, 1, names);
    db.exec("COMMIT");
  } finally {
    db.close();
  }
}

export async function indexSEB(
  filename: string,
  window = 1,
  verbose = false,
  chunkSize = DEFAULT_CHUNK_SIZE,
): Promise<string> {
  const source = Deno.realPathSync(filename);
  if (
    !Deno.statSync(source).isFile || extname(source).toLowerCase() === ".seb"
  ) {
    throw new Error("index requires a UTF-8 source file, such as .txt or .md.");
  }
  const destination = join(dirname(source), `${parse(source).name}.seb`);
  let existing: DatabaseSync | undefined;
  try {
    const info = Deno.lstatSync(destination);
    if (!info.isFile || info.isSymlink) {
      throw new Error(`Output must be a regular SEB file: ${destination}`);
    }
    existing = openSEB(destination);
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
  try {
    const metadata = existing ? readSEBMetadata(existing) : undefined;
    const currentSource = await readSourceFile(source);
    const profile = await semanticProfile(window, false, chunkSize);
    if (
      existing && metadata?.sha256 === currentSource.sha256 &&
      metadata.title === parse(source).name &&
      existing.prepare(
        "SELECT 1 FROM semantic_index WHERE content_id = 1 AND profile = ?",
      ).get(profile)
    ) {
      await buildSemanticIndex({
        db: existing,
        path: destination,
        sources: [{ ...currentSource, id: 1, aliases: [], reused: true }],
      }, { window, chunkSize, verbose, cachedOnly: true, profile });
      console.error(`Semantic ebook reused: ${destination}`);
      return destination;
    }
    const db = new DatabaseSync(":memory:");
    try {
      initializeSEB(db, parse(source).name, currentSource);
      const current = {
        ...currentSource,
        id: 1,
        aliases: [],
        reused: false,
      };
      if (existing) {
        const names = readBookNames(existing, 1);
        if (names) writeBookNames(db, 1, names);
      }
      const sameContent = metadata?.sha256 === currentSource.sha256;
      if (existing && sameContent) {
        copySemanticCache(existing, 1, db, 1);
      }
      await buildSemanticIndex({
        db,
        path: destination,
        sources: [current],
      }, { window, chunkSize, verbose, profile });
      db.exec("COMMIT");
      existing?.close();
      existing = undefined;
      Deno.openSync(destination, {
        write: true,
        create: true,
        truncate: true,
      }).close();
      writeSEB(destination, parse(source).name, current, db);
    } finally {
      db.close();
    }
    console.error(`Semantic ebook updated: ${destination}`);
    return destination;
  } finally {
    existing?.close();
  }
}

export function exportSEB(database: string, directory: string): string[] {
  const destination = resolve(directory);
  if (!Deno.statSync(destination).isDirectory) {
    throw new Error(`Export destination must be a directory: ${destination}`);
  }
  const index = openCachedIndex(database);
  const created: string[] = [];
  try {
    const names = index.sources.map((source) =>
      parse(basename(source.path)).name
    );
    const outputs = index.sources.map((source, position) => {
      const name = names[position];
      return join(
        destination,
        `${name}${
          names.filter((value) =>
              value.toLocaleLowerCase() === name.toLocaleLowerCase()
            )
              .length > 1
            ? `-${source.sha256.slice(0, 12)}`
            : ""
        }.seb`,
      );
    });
    for (const path of outputs) {
      try {
        Deno.lstatSync(path);
      } catch (error) {
        if (error instanceof Deno.errors.NotFound) continue;
        throw error;
      }
      throw new Error(`Export destination already exists: ${path}`);
    }
    for (const [position, source] of index.sources.entries()) {
      const path = outputs[position];
      Deno.openSync(path, { write: true, createNew: true }).close();
      created.push(path);
      writeSEB(path, names[position], source, index.db);
    }
    return outputs;
  } catch (error) {
    for (const path of created) Deno.removeSync(path);
    throw error;
  } finally {
    index.db.close();
  }
}
