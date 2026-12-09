import { basename, resolve } from "node:path";
import { Buffer } from "node:buffer";
import {
  findOccurrences,
  type Index,
  nearbyMatches,
  openCachedIndex,
  openDatabase,
  parseQuery,
  type TextRange,
} from "../lsearch.ts";
import { semanticSearch } from "../semantic.ts";
import {
  CLIENT_BOOK_LIMIT,
  PAGE_SIZE,
  pageForOffset,
  positiveInteger,
  prepareBook,
  type PreparedBook,
  sliceExcerpt,
  slicePage,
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

export function createAPI(database: string) {
  const path = resolve(database);
  // Validate before starting the UI, including the empty-database case.
  openDatabase(path, true).close();
  let cachedBook:
    | { id: number; sha256: string; prepared: PreparedBook }
    | undefined;

  function content(db: Index["db"], contentId: number) {
    const row = db.prepare(`
      SELECT body, sha256 FROM content
      WHERE id = ? AND EXISTS (
        SELECT 1 FROM source WHERE content_id = content.id
      )
    `).get(contentId);
    if (
      !row || typeof row.body !== "string" || typeof row.sha256 !== "string"
    ) {
      throw new Error(
        "Book is missing from this database. Reload the library.",
      );
    }
    return { text: row.body, sha256: row.sha256 };
  }

  function read<T>(action: (index: Index) => T): T {
    const index = openCachedIndex(path);
    try {
      return action(index);
    } finally {
      index.db.close();
    }
  }

  function preparedContent(contentId: number) {
    positiveInteger(contentId, "Book ID");
    const db = openDatabase(path, true);
    try {
      const row = db.prepare(`
        SELECT sha256 FROM content
        WHERE id = ? AND EXISTS (
          SELECT 1 FROM source WHERE content_id = content.id
        )
      `).get(contentId);
      if (!row || typeof row.sha256 !== "string") {
        throw new Error(
          "Book is missing from this database. Reload the library.",
        );
      }
      if (cachedBook?.id !== contentId || cachedBook.sha256 !== row.sha256) {
        const book = content(db, contentId);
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
    getLibrary(pageSize = PAGE_SIZE) {
      positiveInteger(pageSize, "Page size");
      return read((index) => ({
        path,
        pageSize,
        books: index.sources.map((source) => {
          const characters = Array.from(source.body).length;
          return {
            id: source.id,
            title: basename(source.path),
            path: source.path,
            aliases: source.aliases,
            sha256: source.sha256,
            bytes: Buffer.byteLength(source.body, "utf8"),
            characters,
            pages: Math.max(1, Math.ceil(characters / pageSize)),
          };
        }),
      }));
    },

    getBook(contentId: number) {
      positiveInteger(contentId, "Book ID");
      const db = openDatabase(path, true);
      try {
        const book = content(db, contentId);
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

    async search(options: SearchOptions) {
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
      const index = openCachedIndex(path);
      const opened = performance.now();
      try {
        if (options.contentId !== undefined) {
          index.sources = index.sources.filter((s) =>
            s.id === options.contentId
          );
          if (!index.sources.length) {
            throw new Error(
              "Book is missing from this database. Reload the library.",
            );
          }
        }
        const matches: (TextRange & {
          source: Index["sources"][number];
          occurrences?: TextRange[];
          score?: number;
        })[] = [];
        if (options.mode === "semantic") {
          matches.push(
            ...await semanticSearch(index, options.query, {
              window: options.window,
              topK: options.topK,
              cachedOnly: true,
            }),
          );
        } else {
          const query = options.mode === "quote"
            ? [[options.query]]
            : parseQuery(options.query);
          for (const source of index.sources) {
            matches.push(
              ...nearbyMatches(
                findOccurrences(index.db, query, source.id),
                query.length,
              ).map((match) => ({ ...match, source })),
            );
          }
        }
        const searched = performance.now();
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
            title: basename(source.path),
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
          total: matches.length,
          offset: options.offset,
          limit: RESULTS_PER_PAGE,
          timings: {
            indexMs: opened - started,
            searchMs: searched - opened,
            summaryMs: performance.now() - searched,
          },
        };
      } finally {
        index.db.close();
      }
    },
  };
}

export type BackendAPI = ReturnType<typeof createAPI>;
export type Library = ReturnType<BackendAPI["getLibrary"]>;
export type Book = Library["books"][number];
export type BookPage = ReturnType<BackendAPI["getPage"]>;
export type BookExcerpt = ReturnType<BackendAPI["getExcerpt"]>;
