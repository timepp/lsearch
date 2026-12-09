import { DatabaseSync } from "node:sqlite";
import { Buffer } from "node:buffer";
import { basename, join, parse, resolve } from "node:path";
import { openCachedIndex } from "./lsearch.ts";
import { createSemanticSchema, SEMANTIC_INSTRUCTION } from "./semantic.ts";

const APPLICATION_ID = 0x53454231;
const FORMAT_VERSION = 1;

export interface SEBMetadata {
  title: string;
  sha256: string;
  bytes: number;
  characters: number;
}

export function openSEB(path: string): DatabaseSync {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; BEGIN");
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
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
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
      const db = new DatabaseSync(path);
      try {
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
          names[position],
          source.sha256,
          source.body,
          Buffer.byteLength(source.body, "utf8"),
          Array.from(source.body).length,
        );
        for (
          const profile of index.db.prepare(
            "SELECT profile, chunk_count FROM semantic_index WHERE content_id = ?",
          ).iterate(source.id)
        ) {
          if (
            typeof profile.profile !== "string" ||
            typeof profile.chunk_count !== "number"
          ) throw new Error("Invalid source semantic profile.");
          db.prepare("INSERT INTO semantic_index VALUES (1, ?, ?)").run(
            profile.profile,
            profile.chunk_count,
          );
          const insert = db.prepare(
            "INSERT INTO semantic_chunk VALUES (1, ?, ?, ?, ?)",
          );
          let count = 0;
          for (
            const chunk of index.db.prepare(`
              SELECT start_offset, end_offset, embedding FROM semantic_chunk
              WHERE content_id = ? AND profile = ? ORDER BY start_offset
            `).iterate(source.id, profile.profile)
          ) {
            if (
              typeof chunk.start_offset !== "number" ||
              typeof chunk.end_offset !== "number" ||
              !(chunk.embedding instanceof Uint8Array)
            ) throw new Error("Invalid source semantic passage.");
            insert.run(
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
        db.exec("COMMIT");
      } finally {
        db.close();
      }
    }
    return outputs;
  } catch (error) {
    for (const path of created) Deno.removeSync(path);
    throw error;
  } finally {
    index.db.close();
  }
}

if (import.meta.main) {
  try {
    if (Deno.args.length !== 2) {
      throw new Error('Usage: deno task export-seb "<database>" "<directory>"');
    }
    for (const path of exportSEB(Deno.args[0], Deno.args[1])) console.log(path);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    Deno.exitCode = 1;
  }
}
