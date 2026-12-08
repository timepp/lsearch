import assert from "node:assert/strict";
import { join } from "node:path";
import {
  findOccurrences,
  lineStarts,
  location,
  main,
  MAX_GAP,
  nearbyMatches,
  openIndex,
  parseQuery,
  snippet,
} from "./lsearch.ts";
import type { Match, Occurrence } from "./lsearch.ts";

async function search(body: string, text: string): Promise<Match[]> {
  const directory = Deno.makeTempDirSync({ prefix: "lsearch-test-" });
  try {
    const source = join(directory, "小说.txt");
    Deno.writeTextFileSync(source, body);
    const index = await openIndex(source, join(directory, "lsearch.index"));
    try {
      const query = parseQuery(text);
      return nearbyMatches(
        findOccurrences(index.db, query, index.sources[0].id),
        query.length,
      );
    } finally {
      index.db.close();
    }
  } finally {
    Deno.removeSync(directory, { recursive: true });
  }
}

Deno.test("AND, per-condition OR, reversed order, and multiple positions", async () => {
  const body = "今天出去。" + "甲".repeat(60) + "回来，今天。" +
    "乙".repeat(60) + "回来";
  const matches = await search(body, "今天 出去|回来");
  assert.equal(matches.length, 2);
  assert.deepEqual(matches.map((match) => body.slice(match.start, match.end)), [
    "今天出去",
    "回来，今天",
  ]);
  assert.deepEqual(await search("只有回来", "今天 出去|回来"), []);
});

Deno.test("verbose CLI logs executed search SQL and parameters only to stderr", async () => {
  const directory = Deno.makeTempDirSync({ prefix: "lsearch-verbose-test-" });
  const filename = `${crypto.randomUUID()}.txt`;
  const source = join(directory, filename);
  const log = console.log;
  const error = console.error;
  const output: string[] = [];
  const errors: string[] = [];
  try {
    Deno.writeTextFileSync(source, "今天出去");
    console.log = (message: string) => output.push(message);
    console.error = (message: string) => errors.push(message);
    await main([source, "今天 出去"], directory);
    const normalOutput = [...output];
    assert.equal(errors.some((line) => line.startsWith("[SQL]")), false);
    for (
      const args of [
        ["-v", source, "今天 出去"],
        [source, "今天 出去", "-v"],
      ]
    ) {
      output.length = 0;
      errors.length = 0;
      await main(args, directory);
      assert.deepEqual(output, normalOutput);
      const sql = errors.filter((line) => line.startsWith("[SQL]"));
      assert.equal(sql.length, 6);
      assert.match(sql[0], /SELECT 1 FROM postings.*parameters: \[/);
      assert.match(sql[0], /c4eca c5929/);
      assert.match(sql[0], /c51fa c53bb/);
      assert.match(sql[1], /CREATE VIRTUAL TABLE.*fts5vocab/);
      assert.deepEqual(
        sql.slice(2).map((line) => {
          assert.match(line, /SELECT offset AS position/);
          return JSON.parse(line.split(" | parameters: ")[1]);
        }),
        [["c4eca", 1], ["c5929", 1], ["c51fa", 1], ["c53bb", 1]],
      );
    }
    errors.length = 0;
    await main(["-v", source, "今天 今天|出去"], directory);
    assert.equal(errors.filter((line) => line.startsWith("[SQL]")).length, 6);
    errors.length = 0;
    await main(["-v", source, "明天"], directory);
    const sql = errors.filter((line) => line.startsWith("[SQL]"));
    assert.equal(sql.length, 1);
    assert.match(sql[0], /SELECT 1 FROM postings/);
  } finally {
    console.log = log;
    console.error = error;
    Deno.removeSync(directory, { recursive: true });
  }
});

Deno.test("50/51 character boundary includes punctuation and whitespace", async () => {
  const gap = "， \r\n".repeat(12) + "！？";
  assert.equal(Array.from(gap).length, 50);
  assert.equal((await search(`今天${gap}出去`, "今天 出去")).length, 1);
  assert.equal((await search(`今天${gap}！出去`, "今天 出去")).length, 0);
});

Deno.test("emoji are one character and overlapping phrases can match", async () => {
  assert.equal(
    (await search(`今天${"😀".repeat(50)}出去`, "今天 出去")).length,
    1,
  );
  assert.equal(
    (await search(`今天${"😀".repeat(51)}出去`, "今天 出去")).length,
    0,
  );
  assert.equal((await search("今天下雨", "今天 天下")).length, 1);
});

Deno.test("three conditions use pairwise distance rather than chained distance", async () => {
  assert.equal(
    (await search(`甲${"。".repeat(30)}乙${"。".repeat(30)}丙`, "甲 乙 丙"))
      .length,
    0,
  );
  assert.equal(
    (await search(`丙${"。".repeat(20)}乙${"。".repeat(20)}甲`, "甲 乙 丙"))
      .length,
    1,
  );
});

Deno.test("literal substring phrases preserve ASCII case, punctuation and SQL-like input", async () => {
  assert.equal((await search("xA+B'y 中文", "A+B'y 中文")).length, 1);
  assert.deepEqual(await search("xA+B'y 中文", "a+b'y 中文"), []);
  assert.deepEqual(await search('今天 出去";DROP', '今天 出去";DROP'), [
    {
      start: 0,
      end: 11,
      occurrences: [
        { group: 0, term: "今天", start: 0, end: 2 },
        { group: 1, term: '出去";DROP', start: 3, end: 11 },
      ],
    },
  ]);
});

Deno.test("cache is reused, detects same-size edits, and separates identical basenames", async () => {
  const directory = Deno.makeTempDirSync({ prefix: "lsearch-cache-test-" });
  try {
    const source = join(directory, "book.txt");
    Deno.writeTextFileSync(source, "今天出去");
    const first = await openIndex(source, join(directory, "lsearch.index"));
    assert.equal(first.sources[0].reused, false);
    assert.equal(first.path, join(directory, "lsearch.index"));
    first.db.close();
    const second = await openIndex(source, join(directory, "lsearch.index"));
    assert.equal(second.sources[0].reused, true);
    second.db.close();
    Deno.writeTextFileSync(source, "明天回来");
    const third = await openIndex(source, join(directory, "lsearch.index"));
    assert.equal(third.sources[0].reused, false);
    assert.equal(third.sources[0].body, "明天回来");
    third.db.close();
    const child = join(directory, "other");
    Deno.mkdirSync(child);
    const otherSource = join(child, "book.txt");
    Deno.writeTextFileSync(otherSource, "后天回来");
    const fourth = await openIndex(
      otherSource,
      join(directory, "lsearch.index"),
    );
    assert.equal(fourth.sources[0].reused, false);
    assert.equal(fourth.path, first.path);
    assert.equal(
      fourth.db.prepare("SELECT count(*) AS count FROM source").get()?.count,
      2,
    );
    fourth.db.close();
  } finally {
    Deno.removeSync(directory, { recursive: true });
  }
});

Deno.test("identical content shares postings and editing an alias preserves other paths", async () => {
  const directory = Deno.makeTempDirSync({ prefix: "lsearch-shared-test-" });
  try {
    const a = join(directory, "a.txt");
    const b = join(directory, "b.txt");
    Deno.writeTextFileSync(a, "今天出去");
    Deno.writeTextFileSync(b, "今天出去");
    const first = await openIndex(a, join(directory, "lsearch.index"));
    const originalId = first.sources[0].id;
    first.db.close();
    const shared = await openIndex(b, join(directory, "lsearch.index"));
    try {
      assert.equal(shared.sources[0].id, originalId);
      assert.equal(shared.sources[0].path, Deno.realPathSync(b));
      assert.deepEqual(shared.sources[0].aliases, [Deno.realPathSync(a)]);
      assert.equal(shared.sources[0].reused, true);
      assert.equal(
        shared.db.prepare("SELECT count(*) AS count FROM postings").get()
          ?.count,
        1,
      );
    } finally {
      shared.db.close();
    }
    Deno.writeTextFileSync(a, "明天回来");
    const changed = await openIndex(a, join(directory, "lsearch.index"));
    try {
      assert.notEqual(changed.sources[0].id, originalId);
      assert.deepEqual(changed.sources[0].aliases, []);
      assert.equal(
        changed.db.prepare("SELECT count(*) AS count FROM content").get()
          ?.count,
        2,
      );
    } finally {
      changed.db.close();
    }
    const remaining = await openIndex(b, join(directory, "lsearch.index"));
    try {
      assert.equal(remaining.sources[0].id, originalId);
      assert.equal(
        findOccurrences(remaining.db, parseQuery("今天 出去"), originalId)
          .length,
        2,
      );
    } finally {
      remaining.db.close();
    }
    Deno.writeTextFileSync(b, "明天回来");
    const reunited = await openIndex(b, join(directory, "lsearch.index"));
    try {
      assert.equal(reunited.sources[0].reused, true);
      assert.deepEqual(reunited.sources[0].aliases, [Deno.realPathSync(a)]);
      assert.equal(
        reunited.db.prepare("SELECT count(*) AS count FROM content").get()
          ?.count,
        1,
      );
      assert.equal(
        reunited.db.prepare("SELECT count(*) AS count FROM postings").get()
          ?.count,
        1,
      );
      assert.deepEqual(
        findOccurrences(
          reunited.db,
          parseQuery("今天"),
          reunited.sources[0].id,
        ),
        [],
      );
    } finally {
      reunited.db.close();
    }
  } finally {
    Deno.removeSync(directory, { recursive: true });
  }
});

Deno.test("all-source searches refresh changed files and retain missing-file caches", async () => {
  const directory = Deno.makeTempDirSync({ prefix: "lsearch-refresh-test-" });
  const error = console.error;
  const warnings: string[] = [];
  try {
    const a = join(directory, "a.txt");
    const b = join(directory, "b.txt");
    Deno.writeTextFileSync(a, "今天");
    Deno.writeTextFileSync(b, "出去");
    for (const path of [a, b]) {
      const index = await openIndex(path, join(directory, "lsearch.index"));
      index.db.close();
    }
    Deno.writeTextFileSync(a, "明天");
    const registeredB = Deno.realPathSync(b);
    Deno.removeSync(b);
    console.error = (message: string) => warnings.push(message);
    const refreshed = await openIndex(
      undefined,
      join(directory, "lsearch.index"),
    );
    try {
      assert.deepEqual(
        refreshed.sources.map((source) => source.body),
        ["明天", "出去"],
      );
      assert.equal(warnings.length, 1);
      assert.match(warnings[0], /Source missing; searching cached content:/);
      assert.ok(warnings[0].includes(registeredB));
      for (const source of refreshed.sources) {
        assert.deepEqual(
          findOccurrences(refreshed.db, parseQuery("明天 出去"), source.id),
          [],
        );
      }
    } finally {
      refreshed.db.close();
    }
    Deno.writeTextFileSync(b, "回来");
    const restored = await openIndex(
      undefined,
      join(directory, "lsearch.index"),
    );
    try {
      assert.deepEqual(
        restored.sources.map((source) => source.body),
        ["明天", "回来"],
      );
    } finally {
      restored.db.close();
    }
  } finally {
    console.error = error;
    Deno.removeSync(directory, { recursive: true });
  }
});

Deno.test("CLI searches one file or all indexed content and identifies shared paths", async () => {
  const directory = Deno.makeTempDirSync({ prefix: "lsearch-cli-test-" });
  const log = console.log;
  const error = console.error;
  const output: string[] = [];
  try {
    const a = join(directory, "a.txt");
    const b = join(directory, "b.txt");
    const c = join(directory, "c.txt");
    Deno.writeTextFileSync(a, "今天出去");
    Deno.writeTextFileSync(b, "今天出去");
    Deno.writeTextFileSync(c, "明天回来");
    console.log = (message: string) => output.push(message);
    const status: string[] = [];
    console.error = (message: string) => status.push(message);
    await main([a, "今天 出去"], directory);
    output.length = 0;
    await main([b, "今天 出去"], directory);
    assert.ok(output.some((line) => line === `${Deno.realPathSync(b)}:1:1`));
    assert.ok(
      output.some((line) =>
        line.startsWith("Shared content index with:") &&
        line.includes(JSON.stringify(Deno.realPathSync(a)))
      ),
    );
    await main([c, "明天 回来"], directory);
    output.length = 0;
    await main(["今天 出去"], directory);
    assert.equal(output.at(-1), "1 matching windows.");
    output.length = 0;
    Deno.writeTextFileSync(c, "今天出去玩");
    await main(["今天 出去"], directory);
    assert.equal(output.at(-1), "2 matching windows.");
    output.length = 0;
    await main([a, "玩"], directory);
    assert.deepEqual(output, ["No matches."]);
  } finally {
    console.log = log;
    console.error = error;
    Deno.removeSync(directory, { recursive: true });
  }
});

Deno.test("--db selects isolated databases using relative or absolute file paths", async () => {
  const directory = Deno.makeTempDirSync({ prefix: "lsearch-db-test-" });
  const log = console.log;
  const error = console.error;
  const output: string[] = [];
  const status: string[] = [];
  try {
    const source = join(directory, "book.txt");
    const database = join(directory, "my library.db");
    const otherDatabase = join(directory, "other.db");
    Deno.writeTextFileSync(source, "今天出去");
    console.log = (message: string) => output.push(message);
    console.error = (message: string) => status.push(message);
    await main(["--db", "my library.db", source, "今天 出去"], directory);
    assert.equal(output.at(-1), "1 matching windows.");
    assert.ok(status.includes(`Index: ${database}`));
    assert.equal(Deno.statSync(database).isFile, true);
    assert.throws(
      () => Deno.statSync(join(directory, "lsearch.index")),
      Deno.errors.NotFound,
    );
    output.length = 0;
    await main(["--db", otherDatabase, "今天 出去"], directory);
    assert.deepEqual(output, ["No matches."]);
    output.length = 0;
    await main(["今天 出去", "--db=my library.db"], directory);
    assert.equal(output.at(-1), "1 matching windows.");
    output.length = 0;
    Deno.writeTextFileSync(source, "明天回来");
    await main(["--db", database, "明天 回来"], directory);
    assert.equal(output.at(-1), "1 matching windows.");
    output.length = 0;
    await main(["今天 出去"], directory);
    assert.deepEqual(output, ["No matches."]);
    await assert.rejects(
      () => main(["--db", "", "今天"], directory),
      /--db must contain/u,
    );
  } finally {
    console.log = log;
    console.error = error;
    Deno.removeSync(directory, { recursive: true });
  }
});

Deno.test("status reports an empty database and preserves missing or invalid database files", async () => {
  const directory = Deno.makeTempDirSync({ prefix: "lsearch-status-test-" });
  const log = console.log;
  const output: string[] = [];
  try {
    const database = join(directory, "lsearch.index");
    await assert.rejects(() => main([], directory));
    assert.throws(() => Deno.statSync(database), Deno.errors.NotFound);
    Deno.writeTextFileSync(database, "unrelated file");
    await assert.rejects(() => main([], directory));
    assert.equal(Deno.readTextFileSync(database), "unrelated file");
    Deno.removeSync(database);
    const index = await openIndex(undefined, database);
    index.db.close();
    console.log = (message: string) => output.push(message);
    await main([], directory);
    for (
      const line of [
        "Indexed files: 0",
        "Unique contents: 0",
        "Characters (unique contents): 0",
        "Han characters (unique contents): 0",
        "Semantic configurations: 0",
        "Semantic passages: 0",
      ]
    ) {
      assert.ok(output.includes(line), line);
    }
  } finally {
    console.log = log;
    Deno.removeSync(directory, { recursive: true });
  }
});

Deno.test("invalid UTF-8 preserves the old cache and foreign index files are retained", async () => {
  const directory = Deno.makeTempDirSync({ prefix: "lsearch-invalid-test-" });
  try {
    const source = join(directory, "book.txt");
    Deno.writeTextFileSync(source, "今天");
    const first = await openIndex(source, join(directory, "lsearch.index"));
    first.db.close();
    const oldIndex = Deno.readFileSync(first.path);
    Deno.writeFileSync(source, new Uint8Array([0xff]));
    await assert.rejects(() =>
      openIndex(source, join(directory, "lsearch.index"))
    );
    assert.deepEqual(Deno.readFileSync(first.path), oldIndex);
    Deno.writeTextFileSync(source, "今天");
    Deno.writeTextFileSync(first.path, "unrelated file");
    await assert.rejects(() =>
      openIndex(source, join(directory, "lsearch.index"))
    );
    assert.equal(Deno.readTextFileSync(first.path), "unrelated file");
  } finally {
    Deno.removeSync(directory, { recursive: true });
  }
});

Deno.test("single-condition hits, empty source, and malformed OR expressions", async () => {
  assert.equal((await search("哈哈哈", "哈哈")).length, 2);
  assert.deepEqual(await search("", "今天"), []);
  assert.deepEqual(parseQuery(" 今天   出去|回来|出去 "), [["今天"], [
    "出去",
    "回来",
  ]]);
  for (const text of ["", " ", "今天 |回来", "今天 出去|", "今天 出去||回来"]) {
    assert.throws(() => parseQuery(text));
  }
});

Deno.test("overlapping multi-condition windows merge and highlight every hit", async () => {
  const body = "你好，你好，啊啊啊";
  const matches = await search(body, "你好 啊");
  assert.equal(matches.length, 1);
  assert.equal(matches[0].start, 0);
  assert.equal(matches[0].end, 9);
  assert.deepEqual(
    [...matches[0].occurrences].sort((a, b) => a.start - b.start),
    [
      { group: 0, term: "你好", start: 0, end: 2 },
      { group: 0, term: "你好", start: 3, end: 5 },
      { group: 1, term: "啊", start: 6, end: 7 },
      { group: 1, term: "啊", start: 7, end: 8 },
      { group: 1, term: "啊", start: 8, end: 9 },
    ],
  );
  assert.equal(
    snippet(Array.from(body), matches[0]),
    '"[你好]，[你好]，[啊啊啊]"',
  );
});

Deno.test("merging is transitive while distant match windows stay separate", async () => {
  const body = `甲${"。".repeat(39)}乙${"。".repeat(39)}甲${"。".repeat(39)}乙${
    "。".repeat(60)
  }甲乙`;
  const matches = await search(body, "甲 乙");
  assert.deepEqual(
    matches.map(({ start, end }) => [start, end]),
    [[0, 121], [181, 183]],
  );
  assert.equal(matches[0].occurrences.length, 4);
  assert.equal(matches[1].occurrences.length, 2);
});

Deno.test("line numbers, Unicode columns and highlighting preserve original text", () => {
  const characters = Array.from("😀\r\n今天，出去");
  const starts = lineStarts(characters);
  assert.deepEqual(location(starts, 3), { line: 2, column: 1 });
  const match: Match = {
    start: 3,
    end: 8,
    occurrences: [
      { group: 0, term: "今天", start: 3, end: 5 },
      { group: 1, term: "出去", start: 6, end: 8 },
    ],
  };
  assert.equal(snippet(characters, match), '"😀\\r\\n[今天]，[出去]"');
  assert.equal(
    snippet(characters, match, true),
    '"😀\\r\\n\x1b[33m今天\x1b[39m，\x1b[33m出去\x1b[39m"',
  );
});

Deno.test("yellow snippets escape source control characters and merge overlapping highlights", () => {
  const characters = Array.from('"\t\x1b[31m哈哈哈\n');
  const match: Match = {
    start: 7,
    end: 10,
    occurrences: [
      { group: 0, term: "哈哈", start: 7, end: 9 },
      { group: 0, term: "哈哈", start: 8, end: 10 },
    ],
  };
  assert.equal(
    snippet(characters, match, true),
    '"\\"\\t\\u001b[31m\x1b[33m哈哈哈\x1b[39m\\n"',
  );
  assert.equal(
    snippet(characters, match),
    JSON.stringify('"\t\x1b[31m[哈哈哈]\n'),
  );
});

Deno.test("sweep preserves every participating occurrence without enumerating all combinations", () => {
  const occurrences: Occurrence[] = [
    { group: 0, term: "A", start: 0, end: 2 },
    { group: 0, term: "AA", start: 1, end: 80 },
    { group: 0, term: "A", start: 10, end: 12 },
    { group: 1, term: "B", start: 40, end: 42 },
    { group: 1, term: "B", start: 90, end: 92 },
    { group: 2, term: "C", start: 60, end: 62 },
    { group: 2, term: "C", start: 120, end: 122 },
  ];
  const expected = new Set<Occurrence>();
  for (const a of occurrences.filter((value) => value.group === 0)) {
    for (const b of occurrences.filter((value) => value.group === 1)) {
      for (const c of occurrences.filter((value) => value.group === 2)) {
        const chosen = [a, b, c];
        if (
          Math.max(...chosen.map((value) => value.start)) -
              Math.min(...chosen.map((value) => value.end)) <= MAX_GAP
        ) {
          chosen.forEach((value) => expected.add(value));
        }
      }
    }
  }
  const matches = nearbyMatches(occurrences, 3);
  const actual = new Set(matches.flatMap((match) => match.occurrences));
  assert.deepEqual(actual, expected);
  assert.equal(matches.length, 1);
  assert.equal(
    matches[0].occurrences.length,
    new Set(matches[0].occurrences).size,
  );
  const sameSpan = [
    { group: 0, term: "A", start: 0, end: 1 },
    { group: 1, term: "B", start: 10, end: 11 },
    { group: 1, term: "B", start: 20, end: 21 },
    { group: 2, term: "C", start: 30, end: 31 },
  ];
  const windows = nearbyMatches(sameSpan, 3);
  assert.equal(windows.length, 1);
  assert.deepEqual(
    new Set(windows.flatMap((match) => match.occurrences)),
    new Set(sameSpan),
  );
});
