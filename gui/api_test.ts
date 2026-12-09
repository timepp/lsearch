import assert from "node:assert/strict";
import { join } from "node:path";
import { lineStarts, location, openDatabase, openIndex } from "../lsearch.ts";
import { MODEL } from "../ollama.ts";
import { semanticSearch } from "../semantic.ts";
import {
  createAPI,
  PAGE_SIZE,
  pageForOffset,
  type SearchOptions,
} from "./api.ts";
import {
  CLIENT_BOOK_LIMIT,
  MAX_RENDER_CHARACTERS,
  prepareBook,
  sliceExcerpt,
  slicePage,
} from "./reader.ts";

const keyword: SearchOptions = {
  query: "命中",
  mode: "keyword",
  window: 1,
  topK: 5,
  offset: 0,
};

async function fixture(bodies: string[]) {
  const directory = Deno.makeTempDirSync({ prefix: "lsearch-gui-test-" });
  const database = join(directory, "library.db");
  const files: string[] = [];
  try {
    for (const [number, body] of bodies.entries()) {
      const path = join(directory, `book-${number}.txt`);
      files.push(path);
      Deno.writeTextFileSync(path, body);
      const index = await openIndex(path, database);
      index.db.close();
    }
    return { directory, database, files };
  } catch (error) {
    Deno.removeSync(directory, { recursive: true });
    throw error;
  }
}

Deno.test("bookmark lookup finds literal multiline quotes across books after source changes", async () => {
  const quote = "😀原文 A|B\r\n下一段";
  const data = await fixture([
    `前文${quote}后文${quote}`,
    `另一份${quote}`,
    "😀原文 A\r\n下一段",
  ]);
  try {
    Deno.renameSync(data.files[0], join(data.directory, "renamed.txt"));
    Deno.removeSync(data.files[1]);
    const api = createAPI(data.database);
    const response = await api.search({
      ...keyword,
      query: quote,
      mode: "quote",
    });
    assert.equal(response.total, 3);
    assert.equal(
      new Set(response.results.map((match) => match.contentId)).size,
      2,
    );
    for (const match of response.results) {
      assert.equal(match.end - match.start, Array.from(quote).length);
      assert.equal(
        api.getExcerpt(match.contentId, match.start, match.end - match.start)
          .text,
        quote,
      );
      assert.deepEqual(match.ranges, [{ start: match.start, end: match.end }]);
    }
    assert.equal(
      (await api.search({ ...keyword, query: "已消失的摘录", mode: "quote" }))
        .total,
      0,
    );
    assert.equal(
      (await api.search({ ...keyword, query: quote, mode: "quote", offset: 2 }))
        .results.length,
      1,
    );
  } finally {
    Deno.removeSync(data.directory, { recursive: true });
  }
});

Deno.test("GUI reads cached books and keyword hits without refreshing files or writing the DB", async () => {
  const body = "序".repeat(PAGE_SIZE - 1) + "😀命中\n" + "尾".repeat(PAGE_SIZE);
  const data = await fixture([body, body, "另一本命中"]);
  try {
    const before = Deno.readFileSync(data.database);
    Deno.writeTextFileSync(data.files[0], "源文件已经改变");
    Deno.removeSync(data.files[1]);
    const api = createAPI(data.database);
    const library = api.getLibrary();
    assert.equal(library.books.length, 2);
    const book = library.books.find((book) => book.aliases.length)!;
    assert.equal(book.aliases.length, 1);
    assert.equal(book.characters, Array.from(body).length);
    assert.equal(book.pages, 3);
    const response = await api.search({
      ...keyword,
      query: "😀命中",
      contentId: book.id,
    });
    assert.equal(response.total, 1);
    const [match] = response.results;
    assert.equal(match.start, PAGE_SIZE - 1);
    assert.equal(match.page, 1);
    assert.equal(match.column, PAGE_SIZE);
    assert.deepEqual(match.ranges, [{
      start: PAGE_SIZE - 1,
      end: PAGE_SIZE + 2,
    }]);
    const first = api.getPage(book.id, match.page);
    const second = api.getPage(book.id, match.page + 1);
    const last = api.getPage(book.id, book.pages);
    assert.equal(Array.from(first.text).length, PAGE_SIZE);
    assert.ok(first.text.endsWith("😀"));
    assert.ok(second.text.startsWith("命中\n"));
    assert.equal(first.text + second.text + last.text, body);
    assert.equal(second.start, PAGE_SIZE);
    assert.equal(pageForOffset(match.start + 1), 2);
    assert.equal((await api.search(keyword)).total, 2);
    assert.equal(api.getExcerpt(book.id, PAGE_SIZE - 1, 3).text, "😀命中");
    assert.deepEqual(Deno.readFileSync(data.database), before);
    assert.throws(() => api.getPage(book.id, 0), /positive/u);
    assert.throws(() => api.getPage(book.id, 4), /between/u);
    assert.throws(() => api.getPage(999999, 1), /missing/u);
    assert.throws(() => api.getExcerpt(999999, 0, 100), /missing/u);
    assert.throws(() => pageForOffset(-1), /non-negative/u);
  } finally {
    Deno.removeSync(data.directory, { recursive: true });
  }
});

Deno.test("GUI result pagination and empty books retain exact boundaries", async () => {
  const data = await fixture([("命中" + "。".repeat(60)).repeat(55), ""]);
  try {
    const api = createAPI(data.database);
    const first = await api.search(keyword);
    const second = await api.search({ ...keyword, offset: first.limit });
    assert.equal(first.total, 55);
    assert.equal(first.results.length, 50);
    assert.equal(second.results.length, 5);
    assert.ok(first.results.at(-1)!.start < second.results[0].start);
    const empty = api.getLibrary().books.find((book) => book.characters === 0)!;
    assert.equal(empty.pages, 1);
    assert.equal(api.getPage(empty.id, 1).text, "");
    assert.equal(api.getExcerpt(empty.id, 0, 100).text, "");
    assert.equal(
      (await api.search({ ...keyword, contentId: empty.id })).total,
      0,
    );
    await assert.rejects(
      () => api.search({ ...keyword, offset: -1 }),
      /offset/u,
    );
    await assert.rejects(
      () => api.search({ ...keyword, contentId: 999999 }),
      /missing/u,
    );
    const missing = join(data.directory, "missing.db");
    assert.throws(() => createAPI(missing));
    assert.equal(Deno.statSync(data.database).isFile, true);
    assert.throws(() => Deno.statSync(missing), Deno.errors.NotFound);
  } finally {
    Deno.removeSync(data.directory, { recursive: true });
  }
});

Deno.test("GUI result summaries retain Unicode line locations and clipped context", async () => {
  const body = "命中😀\r\n" + "文".repeat(170) + "命中\n尾😀命中";
  const data = await fixture([body]);
  try {
    const api = createAPI(data.database);
    const response = await api.search(keyword);
    const characters = Array.from(body);
    const starts = lineStarts(characters);
    assert.equal(response.total, 3);
    for (const match of response.results) {
      assert.deepEqual(
        { line: match.line, column: match.column },
        location(starts, match.start),
      );
      assert.equal(
        match.excerpt,
        characters.slice(Math.max(0, match.start - 30), match.start + 150).join(
          "",
        ),
      );
    }
    const last = await api.search({ ...keyword, offset: 2 });
    assert.deepEqual(last.results, response.results.slice(2));
  } finally {
    Deno.removeSync(data.directory, { recursive: true });
  }
});

Deno.test("GUI uses the requested viewport page size consistently for search and reading", async () => {
  const body = "前".repeat(17) + "😀命中\n第一章 初见\n这是正文。";
  const data = await fixture([body]);
  try {
    const api = createAPI(data.database);
    const book = api.getLibrary(18).books[0];
    assert.equal(book.pages, Math.ceil(Array.from(body).length / 18));
    const [match] = (await api.search({
      ...keyword,
      query: "😀命中",
      pageSize: 18,
    })).results;
    assert.equal(match.start, 17);
    assert.equal(match.page, 1);
    assert.ok(api.getPage(book.id, match.page, 18).text.endsWith("😀"));
    const resized = (await api.search({
      ...keyword,
      query: "😀命中",
      pageSize: 7,
    })).results[0];
    assert.equal(resized.page, 3);
    const page = api.getPage(book.id, resized.page, 7);
    assert.equal(page.start, 14);
    assert.ok(page.text.includes("😀命中"));
    assert.equal(page.pageSize, 7);
    const chapter = api.getPage(book.id, 4, 7);
    assert.equal(chapter.headings.length, 1);
    assert.equal(
      Array.from(body).slice(chapter.headings[0].start, chapter.headings[0].end)
        .join(""),
      "第一章 初见",
    );
    assert.throws(() => api.getLibrary(0), /Page size/u);
    assert.throws(() => api.getPage(book.id, 1, 0), /Page size/u);
    await assert.rejects(
      () => api.search({ ...keyword, pageSize: 0 }),
      /Page size/u,
    );
  } finally {
    Deno.removeSync(data.directory, { recursive: true });
  }
});

Deno.test("GUI whole-book and cached server pages agree and invalidate changed content", async () => {
  const body = "书😀名\n第一章 初见\n这是正文。\n".repeat(20);
  const data = await fixture([body]);
  try {
    const api = createAPI(data.database);
    const book = api.getLibrary().books[0];
    assert.equal(book.bytes, new TextEncoder().encode(body).byteLength);
    const loaded = api.getBook(book.id);
    assert.equal(loaded.sha256, book.sha256);
    const prepared = prepareBook(loaded.text);
    assert.deepEqual(api.getChapters(book.id), {
      chapters: prepared.chapters,
      sha256: book.sha256,
    });
    for (const start of [0, 2, 17, book.characters]) {
      assert.deepEqual(api.getExcerpt(book.id, start, 17), {
        ...sliceExcerpt(prepared, book.id, start, 17),
        sha256: book.sha256,
      });
    }
    assert.throws(
      () => api.getExcerpt(book.id, 0, MAX_RENDER_CHARACTERS + 1),
      /at most/u,
    );
    const first = slicePage(prepared, book.id, 1, 17);
    for (let page = 1; page <= first.pages; page++) {
      assert.deepEqual(
        api.getPage(book.id, page, 17),
        slicePage(prepared, book.id, page, 17),
      );
    }
    const db = openDatabase(data.database);
    try {
      db.prepare("UPDATE content SET body = ?, sha256 = ? WHERE id = ?")
        .run("新😀正文。", "changed-content", book.id);
    } finally {
      db.close();
    }
    assert.equal(api.getPage(book.id, 1, 17).text, "新😀正文。");
    assert.deepEqual(api.getExcerpt(book.id, 1, 2), {
      contentId: book.id,
      start: 1,
      end: 3,
      text: "😀正",
      headings: [],
      sha256: "changed-content",
    });
    assert.equal(api.getBook(book.id).sha256, "changed-content");
    assert.deepEqual(api.getChapters(book.id), {
      chapters: [],
      sha256: "changed-content",
    });
    assert.throws(() => api.getChapters(0), /Book ID/u);
    assert.throws(() => api.getChapters(999999), /missing/u);
    assert.throws(() => api.getBook(999999), /missing/u);
  } finally {
    Deno.removeSync(data.directory, { recursive: true });
  }
});

Deno.test("GUI whole-book transfer is bounded by UTF-8 bytes at 10 MiB", async () => {
  const data = await fixture(["seed"]);
  const api = createAPI(data.database);
  const book = api.getLibrary().books[0];
  const db = openDatabase(data.database);
  try {
    const update = db.prepare(
      "UPDATE content SET body = ?, sha256 = ? WHERE id = ?",
    );
    update.run("x".repeat(CLIENT_BOOK_LIMIT), "at-limit", book.id);
    assert.equal(api.getBook(book.id).text.length, CLIENT_BOOK_LIMIT);
    update.run("x".repeat(CLIENT_BOOK_LIMIT + 1), "over-limit", book.id);
    assert.throws(() => api.getBook(book.id), /10 MiB/u);
    const unicode = "中".repeat(Math.floor(CLIENT_BOOK_LIMIT / 3) + 1);
    update.run(
      `${unicode}\n第一章 大书目录\n正文。`,
      "unicode-over-limit",
      book.id,
    );
    assert.throws(() => api.getBook(book.id), /10 MiB/u);
    assert.equal(api.getPage(book.id, 2, 50).text, "中".repeat(50));
    assert.equal(api.getPage(book.id, 3, 50).text, "中".repeat(50));
    const excerpt = api.getExcerpt(book.id, 37, 83);
    assert.equal(excerpt.text, "中".repeat(83));
    assert.equal(excerpt.start, 37);
    assert.equal(excerpt.end, 120);
    assert.equal(excerpt.sha256, "unicode-over-limit");
    assert.deepEqual(api.getChapters(book.id), {
      chapters: [{
        title: "第一章 大书目录",
        start: unicode.length + 1,
        level: 2,
      }],
      sha256: "unicode-over-limit",
    });
  } finally {
    db.close();
    Deno.removeSync(data.directory, { recursive: true });
  }
});

Deno.test("GUI semantic search embeds only the query and reports missing or stale caches", async () => {
  const data = await fixture(["这是缓存中的书籍。"]);
  const originalFetch = globalThis.fetch;
  let digest = "gui-test-digest";
  let modelPresent = true;
  const inputs: string[][] = [];
  globalThis.fetch = (url, options) => {
    if (String(url).endsWith("/api/tags")) {
      return Promise.resolve(Response.json({
        models: modelPresent ? [{ name: MODEL, digest }] : [],
      }));
    }
    assert.ok(String(url).endsWith("/api/embed"));
    const { input } = JSON.parse(String(options?.body));
    inputs.push(input);
    return Promise.resolve(Response.json({
      embeddings: input.map(() => [1, ...new Array<number>(1023).fill(0)]),
    }));
  };
  try {
    const api = createAPI(data.database);
    const options: SearchOptions = {
      ...keyword,
      query: "故事",
      mode: "semantic",
    };
    const before = Deno.readFileSync(data.database);
    await assert.rejects(() => api.search(options), /cache is missing/u);
    assert.equal(inputs.length, 0);
    assert.deepEqual(Deno.readFileSync(data.database), before);
    const index = await openIndex(undefined, data.database);
    try {
      await semanticSearch(index, "建缓存");
    } finally {
      index.db.close();
    }
    inputs.length = 0;
    const cached = Deno.readFileSync(data.database);
    Deno.removeSync(data.files[0]);
    const response = await api.search(options);
    assert.equal(response.total, 1);
    assert.equal(response.results[0].score, 1);
    assert.deepEqual(inputs.map((input) => input.length), [1]);
    assert.ok(inputs[0][0].startsWith("Instruct:"));
    assert.ok(inputs[0][0].endsWith("Query: 故事"));
    await assert.rejects(
      () => api.search({ ...options, window: 2 }),
      /cache is missing/u,
    );
    digest = "different-model";
    await assert.rejects(() => api.search(options), /cache is missing/u);
    modelPresent = false;
    await assert.rejects(() => api.search(options), /Model .* is missing/u);
    assert.equal(inputs.length, 1);
    assert.deepEqual(Deno.readFileSync(data.database), cached);
  } finally {
    globalThis.fetch = originalFetch;
    Deno.removeSync(data.directory, { recursive: true });
  }
});
