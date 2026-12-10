import assert from "node:assert/strict";
import { join } from "node:path";
import { lineStarts, location, openDatabase, openIndex } from "../lsearch.ts";
import { MODEL } from "../ollama.ts";
import { semanticSearch } from "../semantic.ts";
import { exportSEB, indexSEB, openSEB, readSEBMetadata } from "../seb.ts";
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

function fakeOllama() {
  const originalFetch = globalThis.fetch;
  const inputs: string[][] = [];
  const state = {
    digest: "gui-test-digest",
    modelPresent: true,
    pulls: 0,
    pullFails: false,
    inputs,
  };
  globalThis.fetch = (url, options) => {
    if (String(url).endsWith("/api/tags")) {
      return Promise.resolve(Response.json({
        models: state.modelPresent
          ? [{ name: MODEL, digest: state.digest }]
          : [],
      }));
    }
    if (String(url).endsWith("/api/pull")) {
      assert.deepEqual(JSON.parse(String(options?.body)), {
        model: MODEL,
        stream: false,
      });
      state.pulls++;
      if (state.pullFails) {
        return Promise.resolve(
          new Response("download failed", { status: 503 }),
        );
      }
      state.modelPresent = true;
      return Promise.resolve(Response.json({ status: "success" }));
    }
    assert.ok(String(url).endsWith("/api/embed"));
    const { input } = JSON.parse(String(options?.body));
    state.inputs.push(input);
    return Promise.resolve(Response.json({
      embeddings: input.map(() => [1, ...new Array<number>(1023).fill(0)]),
    }));
  };
  return { state, restore: () => globalThis.fetch = originalFetch };
}

Deno.test("person alias groups travel with SEB files and survive export and rebuilt text", async () => {
  const data = await fixture(["第一章\n张三与三哥见到了李四。"]);
  const mock = fakeOllama();
  try {
    const shared = createAPI(data.database);
    const book = shared.getBookMetadata(shared.getLibrary().books[0].id);
    const names = ["张三/三哥/张公子", "李四"];
    assert.deepEqual(shared.getPersonNames(book.id).names, []);
    shared.setPersonNames(book.id, book.sha256, names);
    assert.throws(
      () => shared.setPersonNames(book.id, "0".repeat(64), names),
      /更新/u,
    );
    assert.throws(
      () => shared.setPersonNames(book.id, book.sha256, ["张三/三哥", "三哥"]),
      /人名/u,
    );
    const [path] = exportSEB(data.database, data.directory);
    const single = createAPI(path);
    const stored = single.getBookMetadata(single.getLibrary().books[0].id);
    assert.deepEqual(single.getPersonNames(stored.id).names, names);
    const updated = ["张三/三哥", "李四/老李"];
    single.setPersonNames(stored.id, stored.sha256, updated);
    const moved = join(data.directory, "moved.seb");
    Deno.copyFileSync(path, moved);
    assert.deepEqual(createAPI(moved).getPersonNames(1).names, updated);
    assert.equal(single.getBook(stored.id).sha256, stored.sha256);
    Deno.writeTextFileSync(
      data.files[0],
      "第一章\n张三与三哥见到了李四。\n第二章\n老李来了。",
    );
    await indexSEB(data.files[0]);
    const rebuilt = createAPI(path);
    assert.deepEqual(rebuilt.getPersonNames(1).names, updated);
    assert.notEqual(rebuilt.getBook(1).sha256, stored.sha256);
    rebuilt.setPersonNames(1, rebuilt.getBookMetadata(1).sha256, []);
    assert.deepEqual(createAPI(path).getPersonNames(1).names, []);
  } finally {
    mock.restore();
    Deno.removeSync(data.directory, { recursive: true });
  }
});

Deno.test("SEB exports preserve text and every vector without changing the source or overwriting files", async () => {
  const data = await fixture([
    "书😀名\r\n第一章 起始\r\n命中。".repeat(90),
    "另一本命中。",
  ]);
  const mock = fakeOllama();
  try {
    const index = await openIndex(undefined, data.database);
    try {
      for (const window of [1, 2]) {
        await semanticSearch(index, "构建", { window });
      }
    } finally {
      index.db.close();
    }
    mock.state.inputs.length = 0;
    const before = Deno.readFileSync(data.database);
    const outputs = exportSEB(data.database, data.directory);
    assert.equal(outputs.length, 2);
    assert.equal(mock.state.inputs.length, 0);
    assert.deepEqual(Deno.readFileSync(data.database), before);
    const source = openDatabase(data.database, true);
    try {
      for (const path of outputs) {
        const db = openSEB(path);
        try {
          const metadata = readSEBMetadata(db);
          const original = source.prepare(
            "SELECT id, body FROM content WHERE sha256 = ?",
          )
            .get(metadata.sha256)!;
          assert.equal(
            db.prepare("SELECT body FROM content").get()?.body,
            original.body,
          );
          assert.deepEqual(
            db.prepare(
              "SELECT profile, chunk_count FROM semantic_index ORDER BY profile",
            ).all(),
            source.prepare(
              "SELECT profile, chunk_count FROM semantic_index WHERE content_id = ? ORDER BY profile",
            ).all(original.id!),
          );
          assert.deepEqual(
            db.prepare(
              "SELECT profile, start_offset, end_offset, embedding FROM semantic_chunk ORDER BY profile, start_offset",
            ).all(),
            source.prepare(
              "SELECT profile, start_offset, end_offset, embedding FROM semantic_chunk WHERE content_id = ? ORDER BY profile, start_offset",
            ).all(original.id!),
          );
          assert.equal(
            db.prepare("PRAGMA integrity_check").get()?.integrity_check,
            "ok",
          );
          assert.equal(
            db.prepare(
              "SELECT count(*) AS count FROM sqlite_schema WHERE name = 'postings'",
            ).get()?.count,
            0,
          );
          assert.equal(db.prepare("PRAGMA foreign_key_check").all().length, 0);
        } finally {
          db.close();
        }
      }
    } finally {
      source.close();
    }
    const saved = outputs.map((path) => Deno.readFileSync(path));
    assert.throws(
      () => exportSEB(data.database, data.directory),
      /already exists/u,
    );
    assert.deepEqual(outputs.map((path) => Deno.readFileSync(path)), saved);
    const directory = join(data.directory, "failed-export");
    Deno.mkdirSync(directory);
    const broken = openDatabase(data.database);
    try {
      broken.prepare(
        "DELETE FROM semantic_chunk WHERE content_id = (SELECT max(id) FROM content)",
      ).run();
    } finally {
      broken.close();
    }
    assert.throws(
      () => exportSEB(data.database, directory),
      /missing passages/u,
    );
    assert.deepEqual(Array.from(Deno.readDirSync(directory)), []);
  } finally {
    mock.restore();
    Deno.removeSync(data.directory, { recursive: true });
  }
});

Deno.test("SEB file and directory readers retain keyword, bookmark, chapter and refresh behavior", async () => {
  const body = "书😀名\r\n第一章 起始\r\n😀命中 A|B\r\n下一段 aaa。\n尾部命中";
  const data = await fixture([body, "另一本😀命中，今天出去。\n回来今天", ""]);
  try {
    const shared = createAPI(data.database);
    const outputs = exportSEB(data.database, data.directory);
    const api = createAPI(data.directory);
    const library = api.getLibrary(7);
    assert.equal(library.books.length, 3);
    const book = library.books.map((book) => api.getBookMetadata(book.id)).find(
      (book) => book.sha256 === shared.getLibrary().books[0].sha256,
    )!;
    assert.equal(api.getBook(book.id).text, body);
    assert.equal(
      api.getPage(book.id, 2, 7).text,
      Array.from(body).slice(7, 14).join(""),
    );
    assert.deepEqual(
      api.getChapters(book.id).chapters,
      prepareBook(body).chapters,
    );
    const normalize = (
      reader: ReturnType<typeof createAPI>,
      matches: Awaited<ReturnType<typeof api.search>>,
    ) => {
      return matches.results.map((match) => ({
        sha256: reader.getBookMetadata(match.contentId).sha256,
        start: match.start,
        end: match.end,
        ranges: match.ranges,
        excerpt: match.excerpt,
        line: match.line,
        column: match.column,
      }));
    };
    for (const query of ["😀命中", "今天 出去|回来", "aa", "尾部命中"]) {
      assert.deepEqual(
        normalize(api, await api.search({ ...keyword, query })),
        normalize(shared, await shared.search({ ...keyword, query })),
      );
    }
    const quote = "😀命中 A|B\r\n下一段";
    assert.equal(
      (await api.search({ ...keyword, query: quote, mode: "quote" })).total,
      1,
    );
    assert.equal(
      (await api.search({ ...keyword, contentId: book.id })).total,
      2,
    );
    const single = createAPI(book.path);
    assert.equal(single.getLibrary().books.length, 1);
    assert.equal(single.getBook(single.getLibrary().books[0].id).text, body);
    const alias = join(data.directory, "copy.seb");
    Deno.copyFileSync(book.path, alias);
    const duplicate = api.getLibrary().books.find((value) =>
      value.id === book.id
    )!;
    assert.equal(api.getLibrary().books.length, 4);
    assert.equal(duplicate.aliases.length, 0);
    assert.equal(
      (await api.search(keyword)).total,
      (await shared.search(keyword)).total,
    );
    Deno.removeSync(alias);
    const moved = join(data.directory, "renamed.seb");
    Deno.renameSync(book.path, moved);
    const renamed = api.getLibrary().books.find((value) =>
      value.path === moved
    )!;
    assert.notEqual(renamed.id, book.id);
    assert.equal(api.getBookMetadata(renamed.id).sha256, book.sha256);
    assert.equal(api.getBook(renamed.id).text, body);
    Deno.removeSync(moved);
    api.getLibrary();
    assert.throws(() => api.getBook(book.id), /missing/u);
    for (const path of outputs.filter((path) => path !== book.path)) {
      Deno.removeSync(path);
    }
    assert.equal(api.getLibrary().books.length, 0);
    const invalid = join(data.directory, "invalid.seb");
    Deno.copyFileSync(data.database, invalid);
    assert.throws(
      () => createAPI(invalid),
      /Unsupported semantic ebook format/u,
    );
    const pending = api.getLibrary().books[0];
    assert.equal(pending.path, invalid);
    assert.throws(
      () => api.getBookMetadata(pending.id),
      /Unsupported semantic ebook format/u,
    );
  } finally {
    Deno.removeSync(data.directory, { recursive: true });
  }
});

Deno.test("directory listing and scoped search leave unreadable SEB files unopened", async () => {
  const data = await fixture(["第一章\n命中。"]);
  try {
    const [local] = exportSEB(data.database, data.directory);
    const online = join(data.directory, "online.seb");
    Deno.copyFileSync(local, online);
    const script = join(data.directory, "check.ts");
    Deno.writeTextFileSync(
      script,
      `
import assert from "node:assert/strict";
import { createAPI } from ${
        JSON.stringify(new URL("./api.ts", import.meta.url).href)
      };
const api = createAPI(${JSON.stringify(data.directory)});
for (let refresh = 0; refresh < 2; refresh++) {
  const library = api.getLibrary();
  assert.equal(library.lazyDirectory, true);
  assert.equal(library.books.length, 2);
  assert.ok(library.books.every(book => book.sha256 === undefined));
}
const books = api.getLibrary().books;
const online = books.find(book => book.path === ${JSON.stringify(online)});
assert.throws(() => api.getBookMetadata(online.id), /Requires read access/);
const local = books.find(book => book.path === ${JSON.stringify(local)});
assert.equal(api.getBookMetadata(local.id).characters, 7);
assert.equal(api.getBook(local.id).text, "第一章\\n命中。");
const options = ${JSON.stringify(keyword)};
const matches = await api.search({ ...options, contentId: local.id });
assert.equal(matches.total, 1);
await assert.rejects(() => api.search(options), /Requires read access/);
`,
    );
    const result = await new Deno.Command(Deno.execPath(), {
      args: [
        "run",
        "--no-prompt",
        "--allow-read",
        `--deny-read=${online}`,
        script,
      ],
      stdout: "piped",
      stderr: "piped",
    }).output();
    assert.equal(result.code, 0, new TextDecoder().decode(result.stderr));
  } finally {
    Deno.removeSync(data.directory, { recursive: true });
  }
});

Deno.test("SEB multi-book semantic search embeds the query once and preserves global Top K", async () => {
  const data = await fixture([
    "第一本命中。".repeat(200),
    "第二本命中。".repeat(200),
  ]);
  const mock = fakeOllama();
  try {
    const index = await openIndex(undefined, data.database);
    try {
      await semanticSearch(index, "构建");
    } finally {
      index.db.close();
    }
    const paths = exportSEB(data.database, data.directory);
    const before = paths.map((path) => Deno.readFileSync(path));
    const shared = createAPI(data.database);
    const api = createAPI(data.directory);
    const options: SearchOptions = { ...keyword, mode: "semantic", topK: 3 };
    const expected = await shared.search(options);
    mock.state.inputs.length = 0;
    const actual = await api.search(options);
    assert.equal(mock.state.inputs.length, 1);
    assert.equal(mock.state.inputs[0].length, 1);
    assert.equal(actual.total, 3);
    const sharedBooks = shared.getLibrary().books;
    const books = api.getLibrary().books.map((book) =>
      api.getBookMetadata(book.id)
    );
    assert.deepEqual(
      actual.results.map((
        match,
      ) => [
        books.find((book) => book.id === match.contentId)!.sha256,
        match.start,
        match.score,
      ]),
      expected.results.map((
        match,
      ) => [
        sharedBooks.find((book) => book.id === match.contentId)!.sha256,
        match.start,
        match.score,
      ]),
    );
    const compound = { ...options, query: "交战 && 强招 -> 落败" };
    const expectedCompound = await shared.search(compound);
    mock.state.inputs.length = 0;
    const actualCompound = await api.search(compound);
    assert.equal(mock.state.inputs.length, 1);
    assert.equal(mock.state.inputs[0].length, 3);
    assert.deepEqual(
      actualCompound.results.map(({ start, end, score, ranges }) => ({
        start,
        end,
        score,
        ranges,
      })),
      expectedCompound.results.map(({ start, end, score, ranges }) => ({
        start,
        end,
        score,
        ranges,
      })),
    );
    await assert.rejects(
      () => api.search({ ...options, window: 2 }),
      /cache is missing/u,
    );
    mock.state.digest = "different-model";
    await assert.rejects(() => api.search(options), /cache is missing/u);
    assert.deepEqual(paths.map((path) => Deno.readFileSync(path)), before);
  } finally {
    mock.restore();
    Deno.removeSync(data.directory, { recursive: true });
  }
});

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
    assert.equal(first.distributions.length, 1);
    const distribution = first.distributions[0];
    assert.equal(distribution.total, 55);
    const characters = api.getBookMetadata(distribution.contentId).characters;
    for (const match of second.results) {
      const bin = Math.floor(
        match.start / characters * distribution.bins.length,
      );
      assert.ok(distribution.bins[bin] > 0);
    }
    assert.ok(distribution.bins.slice(-10).some(Boolean));
    assert.deepEqual(second.distributions, first.distributions);
    const empty = api.getLibrary().books.find((book) => book.characters === 0)!;
    assert.equal(empty.pages, 1);
    assert.equal(api.getPage(empty.id, 1).text, "");
    assert.equal(api.getExcerpt(empty.id, 0, 100).text, "");
    const noMatches = await api.search({ ...keyword, contentId: empty.id });
    assert.equal(noMatches.total, 0);
    assert.deepEqual(noMatches.distributions, []);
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

Deno.test("search distributions use every book's Unicode offsets and respect scope", async () => {
  const data = await fixture([
    "😀".repeat(999) + "命中",
    "命中" + "尾".repeat(999),
    "甲" + "。".repeat(20) + "乙",
  ]);
  try {
    const api = createAPI(data.database);
    const books = api.getLibrary().books;
    const all = await api.search(keyword);
    assert.equal(all.distributions.length, 2);
    for (const distribution of all.distributions) {
      const book = books.find((book) => book.id === distribution.contentId)!;
      assert.equal(distribution.sha256, book.sha256);
      assert.equal(distribution.total, 1);
      const atEnd = api.getBook(book.id).text.startsWith("😀");
      assert.equal(distribution.bins[0], atEnd ? 0 : 1);
      assert.equal(distribution.bins.at(-1), atEnd ? 1 : 0);
    }
    const scoped = await api.search({ ...keyword, contentId: books[0].id });
    assert.deepEqual(
      scoped.distributions,
      all.distributions.filter((entry) => entry.contentId === books[0].id),
    );
    const quote = await api.search({ ...keyword, mode: "quote" });
    assert.deepEqual(quote.distributions, all.distributions);
    const nearby = await api.search({ ...keyword, query: "甲 乙" });
    assert.equal(nearby.distributions.length, 1);
    assert.equal(nearby.distributions[0].bins[0], 1);
    assert.equal(nearby.distributions[0].bins[256], 0);
    assert.equal(nearby.distributions[0].bins.at(-1), 1);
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

Deno.test("GUI semantic setup requests browser consent and resumes search after downloading the model", async () => {
  const data = await fixture(["这是缓存中的书籍。"]);
  const mock = fakeOllama();
  try {
    const index = await openIndex(undefined, data.database);
    try {
      await semanticSearch(index, "建缓存");
    } finally {
      index.db.close();
    }
    mock.state.inputs.length = 0;
    const cached = Deno.readFileSync(data.database);
    const api = createAPI(data.database);
    const options: SearchOptions = { ...keyword, mode: "semantic" };
    const prompts: string[] = [];
    const confirm = (message: string) => {
      prompts.push(message);
      return Promise.resolve(true);
    };
    await api.search(keyword, confirm);
    await api.search(options, confirm);
    assert.equal(prompts.length, 0);
    mock.state.inputs.length = 0;
    mock.state.modelPresent = false;
    await assert.rejects(
      () => api.search(options, () => Promise.resolve(false)),
      /cancelled/u,
    );
    assert.equal(mock.state.pulls, 0);
    assert.equal(mock.state.inputs.length, 0);
    mock.state.pullFails = true;
    await assert.rejects(() => api.search(options, confirm), /503/u);
    assert.equal(mock.state.inputs.length, 0);
    mock.state.pullFails = false;
    const response = await api.search(options, confirm);
    assert.equal(response.total, 1);
    assert.equal(response.results[0].score, 1);
    assert.equal(prompts.length, 2);
    assert.ok(
      prompts.every((message) => message.includes(`Download ${MODEL}`)),
    );
    assert.equal(mock.state.pulls, 2);
    assert.deepEqual(mock.state.inputs.map((input) => input.length), [1]);
    assert.deepEqual(Deno.readFileSync(data.database), cached);
  } finally {
    mock.restore();
    Deno.removeSync(data.directory, { recursive: true });
  }
});

Deno.test("GUI semantic search embeds only the query and reports missing or stale caches", async () => {
  const data = await fixture(["这是缓存中的书籍。"]);
  const mock = fakeOllama();
  const { inputs } = mock.state;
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
    mock.state.digest = "different-model";
    await assert.rejects(() => api.search(options), /cache is missing/u);
    mock.state.modelPresent = false;
    await assert.rejects(() => api.search(options), /Model .* is missing/u);
    assert.equal(inputs.length, 1);
    assert.deepEqual(Deno.readFileSync(data.database), cached);
  } finally {
    mock.restore();
    Deno.removeSync(data.directory, { recursive: true });
  }
});
