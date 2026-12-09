import assert from "node:assert/strict";
import { join } from "node:path";
import { findOccurrences, main, openIndex, parseQuery } from "./lsearch.ts";
import { semanticSearch, semanticWindows } from "./semantic.ts";
import { openSEB, readSEBMetadata } from "./seb.ts";

function fakeOllama() {
  const original = globalThis.fetch;
  const requests: string[][] = [];
  const state = {
    digest: "test-digest-1",
    failAt: 0,
    output: "valid",
  };
  globalThis.fetch = (url, options) => {
    if (String(url).endsWith("/api/tags")) {
      return Promise.resolve(Response.json({
        models: [{ name: "qwen3-embedding:0.6b", digest: state.digest }],
      }));
    }
    assert.ok(String(url).endsWith("/api/embed"));
    const body = JSON.parse(String(options?.body));
    assert.equal(body.model, "qwen3-embedding:0.6b");
    assert.equal(body.truncate, false);
    assert.equal(body.dimensions, 1024);
    const input: string[] = body.input;
    requests.push(input);
    if (requests.length === state.failAt) {
      return Promise.resolve(new Response("inference failed", { status: 503 }));
    }
    const embeddings = input.map((text) => {
      const vector = new Array<number>(state.output === "short" ? 1023 : 1024)
        .fill(0);
      if (state.output !== "zero") {
        vector[0] = Number(/score:(\d+)/u.exec(text)?.[1] ?? 1);
        vector[1] = text.startsWith("Instruct:") ? 0 : 1;
      }
      if (state.output === "nonfinite") vector[0] = NaN;
      return vector;
    });
    return Promise.resolve(Response.json({ embeddings }));
  };
  return {
    requests,
    state,
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

Deno.test("index creates adjacent SEB files and incrementally reuses or replaces semantic caches", async () => {
  const directory = Deno.makeTempDirSync({ prefix: "lsearch-index-seb-" });
  const mock = fakeOllama();
  const source = join(directory, "book.txt");
  const output = join(directory, "book.seb");
  try {
    const body = "书😀名\n" + "正文。".repeat(450);
    Deno.writeTextFileSync(source, body);
    await main(["index", source], directory);
    assert.equal(mock.requests.length, 1);
    assert.ok(
      mock.requests.flat().every((text) => !text.startsWith("Instruct:")),
    );
    const read = () => {
      const db = openSEB(output);
      try {
        return {
          text: db.prepare("SELECT body FROM content").get()?.body,
          metadata: readSEBMetadata(db),
          profiles: db.prepare("SELECT profile FROM semantic_index").all(),
          passages: db.prepare("SELECT count(*) AS count FROM semantic_chunk")
            .get()?.count,
        };
      } finally {
        db.close();
      }
    };
    assert.equal(read().text, body);
    assert.equal(read().metadata.characters, Array.from(body).length);
    assert.equal(read().passages, semanticWindows(body, 1).length);
    const unchanged = Deno.readFileSync(output);
    const oldTime = new Date("2001-01-01T00:00:00Z");
    Deno.utimeSync(output, oldTime, oldTime);
    await main(["index", source], directory);
    assert.equal(mock.requests.length, 1);
    assert.deepEqual(Deno.readFileSync(output), unchanged);
    assert.equal(Deno.statSync(output).mtime?.getTime(), oldTime.getTime());
    await main(["index", source, "--window", "2"], directory);
    assert.equal(mock.requests.length, 2);
    assert.equal(read().profiles.length, 2);
    mock.state.digest = "updated-model";
    await main(["index", source, "--window", "2"], directory);
    assert.equal(mock.requests.length, 3);
    assert.equal(read().profiles.length, 3);
    Deno.writeTextFileSync(source, "新😀正文。");
    await main(["index", source], directory);
    assert.equal(read().text, "新😀正文。");
    assert.equal(read().profiles.length, 1);
    const beforeFailure = Deno.readFileSync(output);
    Deno.writeTextFileSync(source, "另一次修改。");
    mock.state.failAt = mock.requests.length + 1;
    await assert.rejects(() => main(["index", source], directory), /503/u);
    assert.deepEqual(Deno.readFileSync(output), beforeFailure);
    assert.equal(
      Array.from(Deno.readDirSync(directory)).some((entry) =>
        entry.name.startsWith(".lsearch-")
      ),
      false,
    );
    Deno.writeFileSync(source, new Uint8Array([0xff]));
    await assert.rejects(() => main(["index", source], directory));
    assert.deepEqual(Deno.readFileSync(output), beforeFailure);
    Deno.writeTextFileSync(output, "foreign file");
    Deno.writeTextFileSync(source, body);
    await assert.rejects(() => main(["index", source], directory));
    assert.equal(Deno.readTextFileSync(output), "foreign file");
  } finally {
    mock.restore();
    Deno.removeSync(directory, { recursive: true });
  }
});

Deno.test("CLI searches SEB directories read-only with one query embedding and global JSON Top K", async () => {
  const directory = Deno.makeTempDirSync({ prefix: "lsearch-cli-library-" });
  const mock = fakeOllama();
  const log = console.log;
  const output: string[] = [];
  try {
    for (
      const [name, body] of [["a", "score:1\n今天😀出去"], [
        "b",
        "score:8\n今天😀回来",
      ], ["empty", ""]]
    ) {
      const source = join(directory, `${name}.txt`);
      Deno.writeTextFileSync(source, body);
      await main(["index", source], directory);
      Deno.removeSync(source);
    }
    const before = Deno.readFileSync(join(directory, "a.seb"));
    mock.requests.length = 0;
    console.log = (message: string) => output.push(message);
    await main([
      "search",
      "scene",
      "--in",
      directory,
      "--semantic",
      "--top-k",
      "1",
      "--json",
    ], directory);
    const response = JSON.parse(output.pop()!);
    assert.equal(response.total, 1);
    assert.equal(response.results[0].path, join(directory, "b.seb"));
    assert.equal(mock.requests.length, 1);
    assert.ok(mock.requests[0][0].endsWith("Query: scene"));
    globalThis.fetch = () =>
      Promise.reject(new Error("Keyword search or status called Ollama."));
    await main(["search", "今天", "--json"], directory);
    const keyword = JSON.parse(output.pop()!);
    assert.equal(keyword.total, 2);
    assert.equal(keyword.results[0].line, 2);
    assert.equal(keyword.results[0].column, 1);
    await main(["search", "今天", "--in", "a.seb"], directory);
    assert.equal(output.at(-1), "1 matching windows.");
    await main(["status", "--in", directory, "-v"], directory);
    assert.ok(output.some((line) => line === "Unique contents: 3"));
    assert.deepEqual(Deno.readFileSync(join(directory, "a.seb")), before);
    await assert.rejects(() => main(["今天"], directory), /Usage/u);
    await assert.rejects(() =>
      main(["search", "今天", "--db", "missing.db"], directory)
    );
    assert.throws(
      () => Deno.statSync(join(directory, "missing.db")),
      Deno.errors.NotFound,
    );
  } finally {
    console.log = log;
    mock.restore();
    Deno.removeSync(directory, { recursive: true });
  }
});

Deno.test("semantic windows preserve Unicode offsets, bounded chunks and adjacent unions", () => {
  const body = "\u{1f600}".repeat(1700);
  const chunks = semanticWindows(body, 1);
  assert.deepEqual(chunks, [
    { start: 0, end: 500 },
    { start: 400, end: 900 },
    { start: 800, end: 1300 },
    { start: 1200, end: 1700 },
  ]);
  assert.deepEqual(semanticWindows(body, 3), [
    { start: 0, end: 1300 },
    { start: 400, end: 1700 },
  ]);
  assert.deepEqual(semanticWindows("short", 3), [{ start: 0, end: 5 }]);
  assert.deepEqual(semanticWindows(" \n\t", 3), []);
  const paragraphs = "a".repeat(300) + "\n" + "b".repeat(400);
  assert.equal(semanticWindows(paragraphs, 1)[0].end, 301);
  assert.deepEqual(semanticWindows("A" + " ".repeat(3000) + "B", 3), [
    { start: 0, end: 1300 },
    { start: 2000, end: 3002 },
  ]);
});

Deno.test("semantic Top-K is global, deterministic and reuses hash-shared vectors", async () => {
  const directory = Deno.makeTempDirSync({ prefix: "lsearch-semantic-test-" });
  const mock = fakeOllama();
  try {
    for (let score = 1; score <= 8; score++) {
      const source = join(directory, `book-${score}.txt`);
      Deno.writeTextFileSync(source, `score:${score}`);
      const index = await openIndex(source, join(directory, "lsearch.index"));
      index.db.close();
    }
    const alias = join(directory, "copy.txt");
    Deno.writeTextFileSync(alias, "score:8");
    const registered = await openIndex(alias, join(directory, "lsearch.index"));
    registered.db.close();
    const index = await openIndex(undefined, join(directory, "lsearch.index"));
    try {
      const matches = await semanticSearch(index, "find the best scene");
      assert.deepEqual(
        matches.map((match) => match.source.body),
        ["score:8", "score:7", "score:6", "score:5", "score:4"],
      );
      assert.equal(matches[0].source.aliases.length, 1);
      assert.equal(mock.requests.length, 9);
      assert.ok(matches[0].score <= 1 && matches[0].score > 0.99);
      const cached = await semanticSearch(index, "another scene", { topK: 3 });
      assert.deepEqual(
        cached.map((match) => match.source.body),
        ["score:8", "score:7", "score:6"],
      );
      assert.equal(mock.requests.length, 10);
      assert.ok(mock.requests.at(-1)?.[0].includes("Query: another scene"));
      mock.state.digest = "test-digest-2";
      await semanticSearch(index, "new model", { topK: 20 });
      assert.equal(mock.requests.length, 19);
      assert.equal(
        index.db.prepare(
          "SELECT count(DISTINCT profile) AS n FROM semantic_index",
        )
          .get()?.n,
        2,
      );
    } finally {
      index.db.close();
    }
    const scoped = await openIndex(
      join(directory, "book-1.txt"),
      join(directory, "lsearch.index"),
    );
    try {
      const matches = await semanticSearch(scoped, "find the best scene");
      assert.equal(matches.length, 1);
      assert.equal(matches[0].source.body, "score:1");
    } finally {
      scoped.db.close();
    }
  } finally {
    mock.restore();
    Deno.removeSync(directory, { recursive: true });
  }
});

Deno.test("version 2 migration preserves books and vector caches follow content references", async () => {
  const directory = Deno.makeTempDirSync({ prefix: "lsearch-migration-test-" });
  const mock = fakeOllama();
  try {
    const a = join(directory, "a.txt");
    const b = join(directory, "b.txt");
    Deno.writeTextFileSync(a, "score:1");
    Deno.writeTextFileSync(b, "score:1");
    const old = await openIndex(a, join(directory, "lsearch.index"));
    const originalId = old.sources[0].id;
    old.db.exec(`
      COMMIT;
      DROP TABLE semantic_chunk;
      DROP TABLE semantic_index;
      PRAGMA user_version = 2;
    `);
    old.db.close();
    const beforeStatus = Deno.readFileSync(old.path);
    await main(["status", "--db", old.path], directory);
    assert.deepEqual(Deno.readFileSync(old.path), beforeStatus);
    const migrated = await openIndex(a, join(directory, "lsearch.index"));
    try {
      assert.equal(migrated.sources[0].id, originalId);
      assert.equal(migrated.sources[0].body, "score:1");
      assert.equal(
        migrated.db.prepare("PRAGMA user_version").get()?.user_version,
        3,
      );
      assert.equal(
        findOccurrences(migrated.db, parseQuery("score:1"), originalId).length,
        1,
      );
      await semanticSearch(migrated, "scene");
    } finally {
      migrated.db.close();
    }
    const shared = await openIndex(b, join(directory, "lsearch.index"));
    try {
      await semanticSearch(shared, "scene");
      assert.equal(mock.requests.length, 3);
    } finally {
      shared.db.close();
    }
    Deno.writeTextFileSync(a, "score:2");
    const changed = await openIndex(a, join(directory, "lsearch.index"));
    try {
      await semanticSearch(changed, "scene");
      assert.equal(
        changed.db.prepare("SELECT count(*) AS n FROM semantic_index").get()?.n,
        2,
      );
    } finally {
      changed.db.close();
    }
    Deno.writeTextFileSync(b, "score:2");
    const reunited = await openIndex(b, join(directory, "lsearch.index"));
    try {
      await semanticSearch(reunited, "scene");
      assert.equal(
        reunited.db.prepare("SELECT count(*) AS n FROM semantic_index").get()
          ?.n,
        1,
      );
      assert.equal(
        reunited.db.prepare("SELECT count(*) AS n FROM semantic_chunk").get()
          ?.n,
        1,
      );
    } finally {
      reunited.db.close();
    }
  } finally {
    mock.restore();
    Deno.removeSync(directory, { recursive: true });
  }
});

Deno.test("failed embedding batches preserve keyword search and publish no partial vectors", async () => {
  const directory = Deno.makeTempDirSync({ prefix: "lsearch-embedding-fail-" });
  const mock = fakeOllama();
  try {
    const source = join(directory, "book.txt");
    Deno.writeTextFileSync(source, "a".repeat(4000));
    const index = await openIndex(source, join(directory, "lsearch.index"));
    try {
      mock.state.failAt = 2;
      await assert.rejects(() => semanticSearch(index, "scene"), /503/u);
      assert.equal(
        index.db.prepare("SELECT count(*) AS n FROM semantic_index").get()?.n,
        0,
      );
      assert.equal(
        index.db.prepare("SELECT count(*) AS n FROM semantic_chunk").get()?.n,
        0,
      );
      assert.equal(
        findOccurrences(index.db, parseQuery("aa"), index.sources[0].id).length,
        3999,
      );
    } finally {
      index.db.close();
    }
  } finally {
    mock.restore();
    Deno.removeSync(directory, { recursive: true });
  }
});

Deno.test("invalid model vectors fail explicitly before caching", async () => {
  const directory = Deno.makeTempDirSync({ prefix: "lsearch-invalid-vector-" });
  const mock = fakeOllama();
  try {
    const source = join(directory, "book.txt");
    Deno.writeTextFileSync(source, "score:1");
    for (const output of ["zero", "short", "nonfinite"]) {
      mock.state.output = output;
      const index = await openIndex(source, join(directory, "lsearch.index"));
      try {
        await assert.rejects(
          () => semanticSearch(index, "scene"),
          /norm|dimensions|non-finite/u,
        );
        assert.equal(
          index.db.prepare("SELECT count(*) AS n FROM semantic_index").get()?.n,
          0,
        );
      } finally {
        index.db.close();
      }
    }
  } finally {
    mock.restore();
    Deno.removeSync(directory, { recursive: true });
  }
});

Deno.test("status counts unique stored text and semantic profiles with verbose details for every path", async () => {
  const directory = Deno.makeTempDirSync({ prefix: "lsearch-status-details-" });
  const mock = fakeOllama();
  const log = console.log;
  const error = console.error;
  const output: string[] = [];
  const errors: string[] = [];
  try {
    const database = join(directory, "library.db");
    const a = join(directory, "a.txt");
    const b = join(directory, "b.txt");
    const c = join(directory, "c.txt");
    const body = "今天\u{1f600}\u{20000}A，\n";
    Deno.writeTextFileSync(a, body);
    Deno.writeTextFileSync(b, body);
    Deno.writeTextFileSync(c, "出去");
    const index = await openIndex(a, database);
    try {
      await semanticSearch(index, "scene");
      await semanticSearch(index, "scene", { window: 3 });
    } finally {
      index.db.close();
    }
    for (const path of [b, c]) {
      const registered = await openIndex(path, database);
      registered.db.close();
    }
    const files = [a, b, c].map((path) => Deno.realPathSync(path));
    const before = Deno.readFileSync(database);
    Deno.writeTextFileSync(a, "changed");
    Deno.removeSync(b);
    globalThis.fetch = () => Promise.reject(new Error("Status called Ollama."));
    console.log = (message: string) => output.push(message);
    console.error = (message: string) => errors.push(message);
    await main(["status", "--db", "library.db"], directory);
    for (
      const line of [
        "Indexed files: 3",
        "Unique contents: 2",
        "Characters (unique contents): 9",
        "Han characters (unique contents): 5",
        "Semantic configurations: 2",
        "Contents with semantic index: 1",
        "Contents without semantic index: 1",
        "Semantic passages: 2",
        "Semantic vector bytes: 8192",
      ]
    ) {
      assert.ok(output.includes(line), line);
    }
    assert.ok(output.some((line) => line.includes('"window":1')));
    assert.ok(output.some((line) => line.includes('"window":3')));
    assert.ok(
      output.some((line) => line.includes('"model":"qwen3-embedding:0.6b"')),
    );
    assert.equal(output.some((line) => line.startsWith("File:")), false);
    output.length = 0;
    await main(["status", "--db", database, "-v"], directory);
    assert.deepEqual(
      output.filter((line) => line.startsWith("File:")),
      files.map((path) => `File: ${JSON.stringify(path)}`),
    );
    assert.equal(output.filter((line) => line === "  Characters: 7").length, 2);
    assert.equal(
      output.filter((line) => line === "  Han characters: 3").length,
      2,
    );
    assert.equal(
      output.filter((line) => line === "  Paths sharing content: 2").length,
      2,
    );
    assert.equal(
      output.filter((line) => line === "  Semantic passages: 2").length,
      2,
    );
    assert.ok(output.includes("  Semantic passages: 0"));
    assert.equal(
      output.filter((line) => /^ {2}SHA-256: [a-f0-9]{64}$/u.test(line)).length,
      3,
    );
    assert.deepEqual(errors, []);
    assert.deepEqual(Deno.readFileSync(database), before);
  } finally {
    console.log = log;
    console.error = error;
    mock.restore();
    Deno.removeSync(directory, { recursive: true });
  }
});

Deno.test("semantic CLI supports three-chunk windows, literal queries, scores and SQL tracing", async () => {
  const directory = Deno.makeTempDirSync({ prefix: "lsearch-semantic-cli-" });
  const mock = fakeOllama();
  const log = console.log;
  const error = console.error;
  const output: string[] = [];
  const errors: string[] = [];
  try {
    const source = join(directory, "book.txt");
    const body = "a".repeat(1700);
    Deno.writeTextFileSync(source, body);
    console.log = (message: string) => output.push(message);
    console.error = (message: string) => errors.push(message);
    await main([
      "index",
      source,
      "--db",
      "semantic library.db",
      "--semantic",
      "--window",
      "3",
      "-v",
    ], directory);
    assert.deepEqual(mock.requests, [["a".repeat(1300), "a".repeat(1300)]]);
    output.length = 0;
    await main([
      "search",
      "scene|",
      "--db",
      "semantic library.db",
      "--semantic",
      "--window",
      "3",
      "--top-k",
      "1",
      "-v",
    ], directory);
    assert.equal(
      Deno.statSync(join(directory, "semantic library.db")).isFile,
      true,
    );
    assert.throws(
      () => Deno.statSync(join(directory, "lsearch.index")),
      Deno.errors.NotFound,
    );
    assert.equal(output.at(-1), "1 semantic matches.");
    assert.ok(output.some((line) => line.includes("(similarity=")));
    assert.ok(output.some((line) =>
      line.includes(`[${"a".repeat(1300)}]`) ||
      line.includes(`\x1b[33m${"a".repeat(1300)}\x1b[39m`)
    ));
    assert.ok(output.some((line) => line.includes(":1:1 (similarity=")));
    assert.deepEqual(mock.requests[0], ["a".repeat(1300), "a".repeat(1300)]);
    assert.ok(mock.requests.at(-1)?.[0].endsWith("Query: scene|"));
    assert.ok(
      errors.some((line) =>
        line.startsWith("[SQL] INSERT INTO semantic_chunk") &&
        line.includes("[BLOB 4096 bytes]")
      ),
    );
    for (
      const args of [
        ["search", "--window", "3", "scene"],
        ["search", "--semantic", "--top-k", "0", "scene"],
        ["search", "--semantic", "--window", "1.5", "scene"],
      ]
    ) {
      await assert.rejects(() => main(args, directory), /require|positive/u);
    }
  } finally {
    console.log = log;
    console.error = error;
    mock.restore();
    Deno.removeSync(directory, { recursive: true });
  }
});
