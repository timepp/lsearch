import assert from "node:assert/strict";
import { join } from "node:path";
import { findOccurrences, main, openIndex, parseQuery } from "./lsearch.ts";
import {
  parseSemanticQuery,
  rankSemanticCandidates,
  type SemanticCandidate,
  semanticSearch,
  semanticWindows,
} from "./semantic.ts";
import {
  openSEB,
  readBookNames,
  readSEBMetadata,
  writeBookNames,
} from "./seb.ts";

function fakeOllama(
  onEmbed?: () => void,
  vectorFor?: (text: string) => number[],
) {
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
    onEmbed?.();
    if (requests.length === state.failAt) {
      return Promise.resolve(new Response("inference failed", { status: 503 }));
    }
    const embeddings = input.map((text) => {
      if (vectorFor) return vectorFor(text);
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

Deno.test("semantic query operators parse ordered stages and reject empty clauses", () => {
  assert.deepEqual(
    parseSemanticQuery(" A 使用强招 && B 迎战 -> A 落败 && B 获胜 "),
    [
      ["A 使用强招", "B 迎战"],
      ["A 落败", "B 获胜"],
    ],
  );
  assert.deepEqual(parseSemanticQuery("scene| with spaces"), [
    ["scene| with spaces"],
  ]);
  assert.deepEqual(parseSemanticQuery("A->B->C"), [["A"], ["B"], ["C"]]);
  for (const query of ["", " ", "&& A", "A ->", "A && -> B", "A && && B"]) {
    assert.throws(() => parseSemanticQuery(query), /must contain text/u);
  }
});

function candidate(
  sourceId: number,
  chunk: number,
  score = 1,
): SemanticCandidate {
  return {
    source: {
      id: sourceId,
      path: `book-${sourceId}`,
      aliases: [],
      sha256: String(sourceId),
      body: "",
      reused: true,
    },
    chunk,
    start: chunk * 400,
    end: chunk * 400 + 500,
    score,
  };
}

Deno.test("compound semantic matches enforce same-book coverage, overall proximity and stage order", () => {
  const search = (query: string, ...chunks: number[]) =>
    rankSemanticCandidates(
      chunks.map((chunk) => [candidate(1, chunk)]),
      parseSemanticQuery(query),
      10,
    );
  assert.deepEqual(
    search("A && B", 2, 0).map(({ start, end }) => ({ start, end })),
    [{ start: 0, end: 1300 }],
  );
  assert.equal(search("A && B", 0, 3).length, 0);
  assert.equal(search("A -> B", 2, 0).length, 0);
  assert.equal(search("A -> B", 0, 2).length, 1);
  assert.equal(search("A -> B", 1, 1).length, 1);
  assert.equal(search("A && B && C", 0, 2, 4).length, 0);
  assert.equal(search("A && B -> C", 2, 0, 1).length, 0);
  assert.equal(search("A && B -> C", 1, 0, 2).length, 1);
  assert.equal(search("A -> B && C", 1, 2, 0).length, 0);
  assert.equal(search("A -> B -> C", 0, 2, 1).length, 0);
  assert.equal(search("A -> B -> C", 0, 1, 2).length, 1);
  assert.equal(
    rankSemanticCandidates(
      [[candidate(1, 0)], [candidate(2, 0)]],
      [["A", "B"]],
      10,
    ).length,
    0,
  );
  assert.deepEqual(
    rankSemanticCandidates([[candidate(1, 0)], []], [["A", "B"]], 10),
    [],
  );
});

Deno.test("compound ranking balances global clause ranks and distance and collapses overlaps", () => {
  const candidates = [
    [candidate(1, 0, 0.99), candidate(1, 1, 0.5), candidate(2, 0, 0.9)],
    [candidate(1, 2, 0.99), candidate(1, 1, 0.5), candidate(2, 0, 0.9)],
  ];
  const matches = rankSemanticCandidates(candidates, [["A", "B"]], 10);
  assert.equal(matches.length, 2);
  assert.equal(matches[0].source.id, 1);
  assert.equal(matches[0].score, 1 / 1.2);
  assert.deepEqual(
    matches.map(({ start, end }) => ({ start, end })),
    [{ start: 0, end: 1300 }, { start: 0, end: 500 }],
  );
  assert.equal(
    rankSemanticCandidates(candidates, [["A", "B"]], 1).length,
    1,
  );
  const compact = rankSemanticCandidates(
    [
      [candidate(1, 0, 0.99), candidate(2, 0, 0.8)],
      [candidate(2, 0, 0.99), candidate(1, 2, 0.8)],
    ],
    [["A", "B"]],
    10,
  );
  assert.equal(compact[0].source.id, 2);
  assert.equal(compact[0].score, 2 / 3);
  assert.deepEqual(
    rankSemanticCandidates([[candidate(1, 2, 0.8)]], [["A"]], 5),
    [{
      source: candidate(1, 2).source,
      start: 800,
      end: 1300,
      score: 0.8,
    }],
  );
});

Deno.test("compound candidate pools exceed final Top K but enforce the global per-clause limit", () => {
  const first = Array.from(
    { length: 100 },
    (_, index) => candidate(index + 1, 0, 1 - index / 200),
  );
  const second = Array.from(
    { length: 99 },
    (_, index) => candidate(index + 101, 0, 1 - index / 200),
  );
  const shared = candidate(200, 0, 0.1);
  assert.equal(
    rankSemanticCandidates(
      [[...first.slice(0, 99), shared], [...second, shared]],
      [["A", "B"]],
      1,
    )[0].source.id,
    200,
  );
  assert.deepEqual(
    rankSemanticCandidates(
      [[...first, shared], [...second, shared]],
      [["A", "B"]],
      1,
    ),
    [],
  );
});

Deno.test("CLI compound queries batch clause embeddings, reuse caches and return combined Unicode ranges", async () => {
  const directory = Deno.makeTempDirSync({ prefix: "lsearch-compound-cli-" });
  const mock = fakeOllama(undefined, (text) => {
    const vector = new Array<number>(1024).fill(0);
    const content = text.startsWith("Instruct:")
      ? text.split("\nQuery: ")[1]
      : text;
    vector[
      content.startsWith("strike") ? 0 : content.startsWith("defeat") ? 1 : 2
    ] = 1;
    return vector;
  });
  const log = console.log;
  const output: string[] = [];
  try {
    console.log = (message: string) => output.push(message);
    for (
      const [name, labels] of [
        ["a", ["strike", "other", "defeat"]],
        ["b", ["defeat", "other", "strike"]],
      ] as const
    ) {
      const source = join(directory, `${name}.txt`);
      Deno.writeTextFileSync(
        source,
        labels.map((label, index) =>
          label + "\u{1f600}".repeat((index === 2 ? 500 : 400) - label.length)
        ).join(""),
      );
      await main(["index", source], directory);
      await main([
        "index",
        source,
        "--db",
        "library.db",
        "--semantic",
      ], directory);
    }
    const books = ["a.seb", "b.seb", "library.db"].map((name) =>
      join(directory, name)
    );
    const saved = books.map((path) => Deno.readFileSync(path));
    for (const scope of [["--in", directory], ["--db", "library.db"]]) {
      mock.requests.length = 0;
      await main([
        "search",
        "strike -> defeat",
        ...scope,
        "--semantic",
        "--top-k",
        "1",
        "--json",
      ], directory);
      const response = JSON.parse(output.pop()!);
      assert.equal(response.total, 1);
      assert.ok(
        response.results[0].path.endsWith(
          scope[0] === "--in" ? "a.seb" : "a.txt",
        ),
      );
      assert.equal(response.results[0].start, 0);
      assert.equal(response.results[0].end, 1300);
      assert.deepEqual(response.results[0].ranges, [{ start: 0, end: 1300 }]);
      assert.equal(mock.requests.length, 1);
      assert.deepEqual(
        mock.requests[0].map((text) => text.split("\nQuery: ")[1]),
        ["strike", "defeat"],
      );
      await main([
        "search",
        "strike && defeat",
        ...scope,
        "--semantic",
        "--top-k",
        "2",
        "--json",
      ], directory);
      const unordered = JSON.parse(output.pop()!);
      assert.equal(unordered.total, 2);
      assert.deepEqual(
        unordered.results.map(({ end }: { end: number }) => end),
        [1300, 1300],
      );
      await assert.rejects(() =>
        main([
          "search",
          "strike && -> defeat",
          ...scope,
          "--semantic",
        ], directory), /between operators/u);
    }
    assert.deepEqual(books.map((path) => Deno.readFileSync(path)), saved);
  } finally {
    console.log = log;
    mock.restore();
    Deno.removeSync(directory, { recursive: true });
  }
});

Deno.test("index creates adjacent SEB files and incrementally reuses or replaces semantic caches", async () => {
  const directory = Deno.makeTempDirSync({ prefix: "lsearch-index-seb-" });
  const source = join(directory, "book.txt");
  const output = join(directory, "book.seb");
  let saved: Uint8Array | undefined;
  const mock = fakeOllama(() => {
    assert.deepEqual(
      Array.from(Deno.readDirSync(directory), (entry) => entry.name).sort(),
      saved ? ["book.seb", "book.txt"] : ["book.txt"],
    );
    if (saved) assert.deepEqual(Deno.readFileSync(output), saved);
  });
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
          names: readBookNames(db, 1),
          fullText: db.prepare(
            "SELECT name FROM sqlite_schema WHERE name = 'postings'",
          ).get(),
        };
      } finally {
        db.close();
      }
    };
    assert.equal(read().text, body);
    assert.equal(read().metadata.characters, Array.from(body).length);
    assert.equal(read().passages, semanticWindows(body, 1).length);
    assert.equal(read().fullText, undefined);
    const annotated = openSEB(output, false);
    try {
      writeBookNames(annotated, 1, "Alice\nBob");
    } finally {
      annotated.close();
    }
    const unchanged = Deno.readFileSync(output);
    saved = unchanged;
    const oldTime = new Date("2001-01-01T00:00:00Z");
    Deno.utimeSync(output, oldTime, oldTime);
    await main(["index", source], directory);
    assert.equal(mock.requests.length, 1);
    assert.deepEqual(Deno.readFileSync(output), unchanged);
    assert.equal(Deno.statSync(output).mtime?.getTime(), oldTime.getTime());
    await main(["index", source, "--window", "2"], directory);
    assert.equal(mock.requests.length, 2);
    assert.equal(read().profiles.length, 2);
    assert.equal(read().names, "Alice\nBob");
    saved = Deno.readFileSync(output);
    mock.state.digest = "updated-model";
    await main(["index", source, "--window", "2"], directory);
    assert.equal(mock.requests.length, 3);
    assert.equal(read().profiles.length, 3);
    saved = Deno.readFileSync(output);
    Deno.writeTextFileSync(source, "新😀正文。");
    await main(["index", source], directory);
    assert.equal(read().text, "新😀正文。");
    assert.equal(read().profiles.length, 1);
    assert.equal(read().names, "Alice\nBob");
    const beforeFailure = Deno.readFileSync(output);
    saved = beforeFailure;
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

for (const shared of [false, true]) {
  Deno.test(`CLI selects and reuses chunk sizes in ${shared ? "shared databases" : "SEB files"}`, async () => {
    const directory = Deno.makeTempDirSync({ prefix: "lsearch-chunk-size-" });
    const mock = fakeOllama();
    const log = console.log;
    const output: string[] = [];
    try {
      const source = join(directory, "book.txt");
      const database = join(directory, shared ? "library.db" : "book.seb");
      const indexOptions = shared ? ["--db", database, "--semantic"] : [];
      const searchOptions = shared ? ["--db", database] : ["--in", database];
      Deno.writeTextFileSync(source, "\u{1f600}".repeat(2200));
      console.log = (message: string) => output.push(message);
      await main(["index", source, ...indexOptions], directory);
      await main([
        "index",
        source,
        ...indexOptions,
        "--chunk-size",
        "1000",
      ], directory);
      assert.deepEqual(
        mock.requests[1].map((text) => Array.from(text).length),
        [1000, 1000, 400],
      );
      const saved = Deno.readFileSync(database);
      await main([
        "index",
        source,
        ...indexOptions,
        "--chunk-size",
        "1000",
      ], directory);
      assert.equal(mock.requests.length, 2);
      assert.deepEqual(Deno.readFileSync(database), saved);
      for (const chunkSize of [500, 1000]) {
        await main([
          "search",
          "scene",
          ...searchOptions,
          "--semantic",
          "--top-k",
          "10",
          "--chunk-size",
          String(chunkSize),
          "--json",
        ], directory);
        const response = JSON.parse(output.pop()!);
        assert.deepEqual(
          response.results.map((
            { start, end }: { start: number; end: number },
          ) => ({
            start,
            end,
          })),
          semanticWindows("\u{1f600}".repeat(2200), 1, chunkSize),
        );
      }
      await assert.rejects(() =>
        main([
          "search",
          "scene",
          ...searchOptions,
          "--semantic",
          "--chunk-size",
          "750",
        ], directory), /chunk size 750/u);
      assert.deepEqual(Deno.readFileSync(database), saved);
    } finally {
      console.log = log;
      mock.restore();
      Deno.removeSync(directory, { recursive: true });
    }
  });
}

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
  assert.deepEqual(semanticWindows(body, 1, 1000), [
    { start: 0, end: 1000 },
    { start: 900, end: 1700 },
  ]);
  assert.deepEqual(semanticWindows(body, 2, 1000), [
    { start: 0, end: 1700 },
  ]);
  assert.deepEqual(semanticWindows("short", 3), [{ start: 0, end: 5 }]);
  assert.deepEqual(semanticWindows(" \n\t", 3), []);
  const paragraphs = "a".repeat(300) + "\n" + "b".repeat(400);
  assert.equal(semanticWindows(paragraphs, 1)[0].end, 301);
  const largerParagraphs = "a".repeat(700) + "\n" + "b".repeat(800);
  assert.equal(semanticWindows(largerParagraphs, 1, 1000)[0].end, 701);
  assert.equal(
    semanticWindows("a".repeat(100) + "\n" + "b".repeat(200), 1, 200)[1].start,
    1,
  );
  for (const chunkSize of [0, 100, 199, 500.5, NaN, Infinity]) {
    assert.throws(() => semanticWindows(body, 1, chunkSize), /--chunk-size/u);
  }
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
