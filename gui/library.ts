import { Buffer } from "node:buffer";
import { basename, extname, join, resolve } from "node:path";
import { openCachedIndex, openDatabase } from "../lsearch.ts";
import { openSEB, readSEBMetadata, type SEBMetadata } from "../seb.ts";

export interface StoredBook extends SEBMetadata {
  id: number;
  path: string;
  aliases: string[];
  database: string;
  contentId: number;
  seb: boolean;
}

export function createLibrary(input: string) {
  const path = resolve(input);
  const directory = Deno.statSync(path).isDirectory;
  const seb = directory || extname(path).toLocaleLowerCase() === ".seb";
  const ids = new Map<string, number>();
  let books: StoredBook[] = [];

  function refresh(): StoredBook[] {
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
    return found;
  }

  refresh();
  return {
    path,
    refresh,
    book,
    books: () => books,
    open: (book: StoredBook) =>
      book.seb ? openSEB(book.database) : openDatabase(book.database, true),
  };
}
