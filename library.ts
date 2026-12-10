import { Buffer } from "node:buffer";
import { basename, extname, join, resolve } from "node:path";
import {
  findOccurrences,
  findTextOccurrences,
  type IndexedSource,
  nearbyMatches,
  openCachedIndex,
  openDatabase,
  parseQuery,
  type TextRange,
} from "./lsearch.ts";
import { openSEB, readSEBMetadata, type SEBMetadata } from "./seb.ts";
import {
  parseSemanticQuery,
  prepareSemanticQuery,
  rankSemanticCandidates,
  type SemanticCandidate,
  semanticCandidates,
  type SemanticQuery,
} from "./semantic.ts";

export interface StoredBook extends SEBMetadata {
  id: number;
  path: string;
  aliases: string[];
  database: string;
  contentId: number;
  seb: boolean;
}

type PendingBook = Omit<StoredBook, keyof SEBMetadata> & {
  title: string;
  sha256?: undefined;
  bytes?: undefined;
  characters?: undefined;
};

export type LibraryEntry = StoredBook | PendingBook;

export interface LibraryMatch extends TextRange {
  source: IndexedSource & { title: string };
  occurrences?: TextRange[];
  score?: number;
}

export async function searchLibrary(
  library: ReturnType<typeof createLibrary>,
  options: {
    query: string;
    mode: "keyword" | "semantic" | "quote";
    contentId?: number;
    window: number;
    chunkSize?: number;
    topK: number;
    verbose?: boolean;
  },
): Promise<LibraryMatch[]> {
  const selected = options.contentId === undefined
    ? library.entries()
    : [library.book(options.contentId)];
  const matches: LibraryMatch[] = [];
  const seen = new Set<string>();
  const stages = options.mode === "semantic"
    ? parseSemanticQuery(options.query)
    : [];
  const candidates: SemanticCandidate[][] = stages.flat().map(() => []);
  const sources = new Map<number, LibraryMatch["source"]>();
  let preparedQuery: SemanticQuery | undefined;
  const query = options.mode === "quote"
    ? [[options.query]]
    : options.mode === "keyword"
    ? parseQuery(options.query)
    : undefined;
  for (const entry of selected) {
    const stored = library.book(entry.id);
    if (seen.has(stored.sha256)) continue;
    seen.add(stored.sha256);
    const db = library.open(stored);
    try {
      const row = db.prepare("SELECT body, sha256 FROM content WHERE id = ?")
        .get(stored.contentId);
      if (
        !row || typeof row.body !== "string" || row.sha256 !== stored.sha256
      ) {
        throw new Error("书籍内容已更新，请刷新书库后重新搜索。");
      }
      const source = {
        id: stored.id,
        title: stored.title,
        path: stored.path,
        aliases: stored.aliases,
        sha256: stored.sha256,
        body: row.body,
        reused: true,
      };
      if (options.mode === "semantic") {
        if (!source.body.trim()) continue;
        preparedQuery ??= await prepareSemanticQuery(
          options.query,
          options.window,
          true,
          options.chunkSize,
        );
        sources.set(source.id, source);
        const found = await semanticCandidates(
          {
            db,
            path: stored.database,
            sources: [{ ...source, id: stored.contentId }],
          },
          options.query,
          {
            window: options.window,
            chunkSize: options.chunkSize,
            topK: options.topK,
            cachedOnly: true,
            preparedQuery,
            verbose: options.verbose,
          },
        );
        for (const [clause, results] of found.entries()) {
          candidates[clause].push(
            ...results.map((match) => ({ ...match, source })),
          );
        }
      } else if (query) {
        matches.push(
          ...nearbyMatches(
            stored.seb
              ? findTextOccurrences(source.body, query)
              : findOccurrences(db, query, stored.contentId, options.verbose),
            query.length,
          ).map((match) => ({ ...match, source })),
        );
      }
    } finally {
      db.close();
    }
  }
  if (options.mode === "semantic") {
    return rankSemanticCandidates(candidates, stages, options.topK).map(
      (match) => ({ ...match, source: sources.get(match.source.id)! }),
    );
  }
  return matches;
}

export function createLibrary(input: string, lazyDirectory = false) {
  const path = resolve(input);
  const directory = Deno.statSync(path).isDirectory;
  const seb = directory || extname(path).toLocaleLowerCase() === ".seb";
  const ids = new Map<string, number>();
  lazyDirectory = lazyDirectory && directory;
  let books: LibraryEntry[] = [];

  function refresh(): LibraryEntry[] {
    if (!seb) {
      const index = openCachedIndex(path);
      try {
        books = index.sources.map((source) => ({
          id: source.id,
          title: basename(source.path),
          path: source.path,
          aliases: source.aliases,
          sha256: source.sha256,
          bytes: Buffer.byteLength(source.body, "utf8"),
          characters: Array.from(source.body).length,
          database: path,
          contentId: source.id,
          seb: false,
        }));
      } finally {
        index.db.close();
      }
    } else {
      const paths = directory
        ? Array.from(Deno.readDirSync(path))
          .filter((entry) =>
            entry.isFile && extname(entry.name).toLocaleLowerCase() === ".seb"
          )
          .map((entry) => join(path, entry.name)).sort()
        : [path];
      if (lazyDirectory) {
        books = paths.map((file) => {
          let id = ids.get(file);
          if (id === undefined) {
            id = ids.size + 1;
            ids.set(file, id);
          }
          return {
            id,
            title: basename(file, extname(file)),
            path: file,
            aliases: [],
            database: file,
            contentId: 1,
            seb: true,
          };
        });
        return books;
      }
      const contents = new Map<string, StoredBook>();
      for (const file of paths) {
        const db = openSEB(file);
        try {
          const metadata = readSEBMetadata(db);
          const existing = contents.get(metadata.sha256);
          if (existing) {
            existing.aliases.push(file);
            continue;
          }
          let id = ids.get(metadata.sha256);
          if (id === undefined) {
            id = ids.size + 1;
            ids.set(metadata.sha256, id);
          }
          contents.set(metadata.sha256, {
            ...metadata,
            id,
            path: file,
            aliases: [],
            database: file,
            contentId: 1,
            seb: true,
          });
        } finally {
          db.close();
        }
      }
      books = [...contents.values()];
    }
    return books;
  }

  function book(id: number): StoredBook {
    const found = books.find((book) => book.id === id);
    if (!found) {
      throw new Error("Book is missing from this library. Reload the library.");
    }
    if (found.sha256 !== undefined) return found;
    const db = openSEB(found.path);
    try {
      const loaded = { ...found, ...readSEBMetadata(db) };
      books[books.indexOf(found)] = loaded;
      return loaded;
    } finally {
      db.close();
    }
  }

  refresh();
  return {
    path,
    lazyDirectory,
    refresh,
    book,
    entries: () => books,
    books: () => books.map((entry) => book(entry.id)),
    open: (book: StoredBook, readOnly = true) => {
      if (!readOnly && !Deno.statSync(book.database).isFile) {
        throw new Error(`Not a book database: ${book.database}`);
      }
      return book.seb
        ? openSEB(book.database, readOnly)
        : openDatabase(book.database, readOnly);
    },
  };
}
