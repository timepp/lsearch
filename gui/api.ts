import { Buffer } from "node:buffer";
import { type Index, type TextRange } from "../lsearch.ts";
import { createLibrary, searchLibrary, type StoredBook } from "../library.ts";
import { ensureOllama } from "../ollama.ts";
import { readBookNames, writeBookNames } from "../seb.ts";
import { createReaderStorage } from "./storage.ts";
import {
  CLIENT_BOOK_LIMIT,
  formatPersonNames,
  PAGE_SIZE,
  pageForOffset,
  parsePersonNames,
  positiveInteger,
  prepareBook,
  type PreparedBook,
  searchDistribution,
  sliceExcerpt,
  slicePage,
  validatePersonNames,
} from "./reader.ts";

export { PAGE_SIZE, pageForOffset } from "./reader.ts";
const RESULTS_PER_PAGE = 50;

function searchLocations(body: string, offsets: number[]) {
  const targets = [...new Set(offsets)].sort((a, b) => a - b);
  const positions = new Map<
    number,
    { unit: number; line: number; column: number }
  >();
  let next = 0;
  let offset = 0;
  let unit = 0;
  let line = 1;
  let column = 1;
  for (const character of body) {
    if (targets[next] === offset) {
      positions.set(targets[next++], { unit, line, column });
    }
    if (next === targets.length) break;
    offset++;
    unit += character.length;
    if (character === "\n") {
      line++;
      column = 1;
    } else column++;
  }
  for (; next < targets.length; next++) {
    positions.set(targets[next], { unit, line, column });
  }
  return positions;
}

export interface SearchOptions {
  query: string;
  mode: "keyword" | "semantic" | "quote";
  contentId?: number;
  window: number;
  topK: number;
  offset: number;
  pageSize?: number;
}

export interface SearchResult extends TextRange {
  contentId: number;
  title: string;
  path: string;
  page: number;
  line: number;
  column: number;
  excerpt: string;
  ranges: TextRange[];
  score?: number;
}

export interface SearchDistribution {
  contentId: number;
  sha256: string;
  total: number;
  bins: number[];
}

export type { ReadingPosition } from "./storage.ts";

export function createAPI(database: string, dataDirectory?: string) {
  const library = createLibrary(database, true);
  const { path } = library;
  let cachedBook:
    | { id: number; sha256: string; prepared: PreparedBook }
    | undefined;

  function bookInfo(book: StoredBook, pageSize = PAGE_SIZE) {
    const { id, title, path, aliases, sha256, bytes, characters } = book;
    return {
      id,
      title,
      path,
      aliases,
      sha256,
      bytes,
      characters,
      pages: Math.max(1, Math.ceil(characters / pageSize)),
    };
  }

  function content(db: Index["db"], book: StoredBook) {
    const row = db.prepare(`
      SELECT body, sha256 FROM content
      WHERE id = ? ${
      book.seb ? "" : `AND EXISTS (
        SELECT 1 FROM source WHERE content_id = content.id
      )`
    }
    `).get(book.contentId);
    if (
      !row || typeof row.body !== "string" || typeof row.sha256 !== "string"
    ) {
      throw new Error(
        "Book is missing from this database. Reload the library.",
      );
    }
    return { text: row.body, sha256: row.sha256 };
  }

  function preparedContent(contentId: number) {
    positiveInteger(contentId, "Book ID");
    const stored = library.book(contentId);
    const db = library.open(stored);
    try {
      const row = db.prepare(`
        SELECT sha256 FROM content
        WHERE id = ? ${
        stored.seb ? "" : `AND EXISTS (
          SELECT 1 FROM source WHERE content_id = content.id
        )`
      }
      `).get(stored.contentId);
      if (!row || typeof row.sha256 !== "string") {
        throw new Error(
          "Book is missing from this database. Reload the library.",
        );
      }
      if (cachedBook?.id !== contentId || cachedBook.sha256 !== row.sha256) {
        const book = content(db, stored);
        cachedBook = {
          id: contentId,
          sha256: book.sha256,
          prepared: prepareBook(book.text),
        };
      }
      return cachedBook;
    } finally {
      db.close();
    }
  }

  return {
    ...createReaderStorage(dataDirectory),
    getPersonNames(contentId: number) {
      const stored = library.book(contentId);
      const db = library.open(stored);
      try {
        if (content(db, stored).sha256 !== stored.sha256) {
          throw new Error("书籍内容已更新，请刷新书库。");
        }
        return {
          sha256: stored.sha256,
          names: parsePersonNames(readBookNames(db, stored.contentId)),
        };
      } finally {
        db.close();
      }
    },
    setPersonNames(contentId: number, sha256: string, value: unknown) {
      const names = validatePersonNames(value);
      const stored = library.book(contentId);
      const db = library.open(stored, false);
      try {
        db.exec("BEGIN IMMEDIATE");
        if (content(db, stored).sha256 !== sha256) {
          throw new Error("书籍内容已更新，请刷新后重新编辑人名。");
        }
        writeBookNames(db, stored.contentId, formatPersonNames(names));
        db.exec("COMMIT");
        return names;
      } finally {
        db.close();
      }
    },
    getLibrary(pageSize = PAGE_SIZE) {
      positiveInteger(pageSize, "Page size");
      return {
        path,
        lazyDirectory: library.lazyDirectory,
        pageSize,
        books: library.refresh().map((book) => {
          if (book.sha256 !== undefined) return bookInfo(book, pageSize);
          const { id, title, path, aliases } = book;
          return {
            id,
            title,
            path,
            aliases,
            sha256: undefined,
            bytes: undefined,
            characters: undefined,
            pages: undefined,
          };
        }),
      };
    },

    getBookMetadata(contentId: number) {
      positiveInteger(contentId, "Book ID");
      return bookInfo(library.book(contentId));
    },

    getBook(contentId: number) {
      positiveInteger(contentId, "Book ID");
      const stored = library.book(contentId);
      const db = library.open(stored);
      try {
        const book = content(db, stored);
        if (Buffer.byteLength(book.text, "utf8") > CLIENT_BOOK_LIMIT) {
          throw new Error(
            "Book exceeds the 10 MiB local-reading limit. Use paged reading.",
          );
        }
        return book;
      } finally {
        db.close();
      }
    },

    getChapters(contentId: number) {
      const book = preparedContent(contentId);
      return { chapters: book.prepared.chapters, sha256: book.sha256 };
    },

    getPage(contentId: number, page: number, pageSize = PAGE_SIZE) {
      positiveInteger(page, "Page");
      positiveInteger(pageSize, "Page size");
      return slicePage(
        preparedContent(contentId).prepared,
        contentId,
        page,
        pageSize,
      );
    },

    getExcerpt(contentId: number, start: number, length: number) {
      const book = preparedContent(contentId);
      return {
        ...sliceExcerpt(book.prepared, contentId, start, length),
        sha256: book.sha256,
      };
    },

    async search(
      options: SearchOptions,
      confirmSetup?: (message: string) => Promise<boolean>,
    ) {
      const started = performance.now();
      if (!options.query.trim()) throw new Error("请输入搜索内容。");
      if (!["keyword", "semantic", "quote"].includes(options.mode)) {
        throw new Error("Unknown search mode.");
      }
      if (!Number.isSafeInteger(options.offset) || options.offset < 0) {
        throw new Error("Result offset must be a non-negative safe integer.");
      }
      if (options.contentId !== undefined) {
        positiveInteger(options.contentId, "Book ID");
      }
      const pageSize = options.pageSize ?? PAGE_SIZE;
      positiveInteger(pageSize, "Page size");
      if (options.mode === "semantic") {
        positiveInteger(options.window, "--window");
        positiveInteger(options.topK, "--top-k");
        if (confirmSetup) await ensureOllama({ confirm: confirmSetup });
      }
      const opened = performance.now();
      const matches = await searchLibrary(library, options);
      const searched = performance.now();
      const grouped = new Map<number, { total: number; ranges: TextRange[] }>();
      for (const match of matches) {
        let group = grouped.get(match.source.id);
        if (!group) {
          group = { total: 0, ranges: [] };
          grouped.set(match.source.id, group);
        }
        group.total++;
        for (const range of match.occurrences ?? [match]) {
          group.ranges.push(range);
        }
      }
      const distributions: SearchDistribution[] = Array.from(
        grouped,
        ([contentId, { total, ranges }]) => {
          const book = library.book(contentId);
          return {
            contentId,
            sha256: book.sha256,
            total,
            bins: searchDistribution(ranges, book.characters),
          };
        },
      );
      const pageMatches = matches.slice(
        options.offset,
        options.offset + RESULTS_PER_PAGE,
      );
      const positions = new Map<number, ReturnType<typeof searchLocations>>();
      for (const { source } of pageMatches) {
        if (!positions.has(source.id)) {
          positions.set(
            source.id,
            searchLocations(
              source.body,
              pageMatches.filter((match) => match.source.id === source.id)
                .flatMap((
                  { start },
                ) => [Math.max(0, start - 30), start, start + 150]),
            ),
          );
        }
      }
      const results = pageMatches.map((match): SearchResult => {
        const { source } = match;
        const points = positions.get(source.id)!;
        const { line, column } = points.get(match.start)!;
        return {
          contentId: source.id,
          title: source.title,
          path: source.path,
          start: match.start,
          end: match.end,
          page: pageForOffset(match.start, pageSize),
          line,
          column,
          excerpt: source.body.slice(
            points.get(Math.max(0, match.start - 30))!.unit,
            points.get(match.start + 150)!.unit,
          ),
          ranges: (match.occurrences ?? [match]).map(({ start, end }) => ({
            start,
            end,
          })),
          score: match.score,
        };
      });
      return {
        results,
        distributions,
        total: matches.length,
        offset: options.offset,
        limit: RESULTS_PER_PAGE,
        timings: {
          indexMs: opened - started,
          searchMs: searched - opened,
          summaryMs: performance.now() - searched,
        },
      };
    },
  };
}

export type BackendAPI = ReturnType<typeof createAPI>;
export type Library = ReturnType<BackendAPI["getLibrary"]>;
export type LibraryBook = Library["books"][number];
export type Book = ReturnType<BackendAPI["getBookMetadata"]>;
export type BookPage = ReturnType<BackendAPI["getPage"]>;
export type BookExcerpt = ReturnType<BackendAPI["getExcerpt"]>;
