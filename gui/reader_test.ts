import assert from "node:assert/strict";
import {
  findBoundary,
  MAX_RENDER_CHARACTERS,
  offsetForProgress,
  pageForOffset,
  prepareBook,
  readingCharacters,
  searchStart,
  sliceExcerpt,
  slicePage,
  viewportPageSize,
} from "./reader.ts";

Deno.test("compact text removes whitespace and maps paragraph markers to original Unicode offsets", () => {
  const text = " \t书😀 名\r\n \r\n　第一章\t起始\u2028正文\u2029末尾 \n";
  const original = Array.from(text);
  const compact = readingCharacters(text, true);
  assert.equal(
    compact.map((character) => character.value).join(""),
    "书😀名■第一章起始■正文■末尾",
  );
  assert.deepEqual(
    compact.filter((character) => character.separator).map(({ start, end }) =>
      original.slice(start, end).join("")
    ),
    ["\r\n \r\n　", "\u2028", "\u2029"],
  );
  for (const character of compact.filter((character) => !character.separator)) {
    assert.equal(
      original.slice(character.start, character.end).join(""),
      character.value,
    );
  }
  assert.equal(
    readingCharacters(text).map((character) => character.value).join(""),
    text,
  );
  assert.deepEqual(readingCharacters(" \t\r\n　", true), []);
  assert.deepEqual(readingCharacters("", true), []);
  assert.deepEqual(readingCharacters("😀", true), [{
    value: "😀",
    start: 0,
    end: 1,
    separator: false,
  }]);
});

Deno.test("compact text keeps Markdown and chapter headings on separate lines", () => {
  const text =
    "开头正文。\r\n\r\n## 第一节\r\n　段 内😀。\n\n第一章 起始\n章内 正文。\n普通续行。\n# 尾声\n结束。";
  const book = prepareBook(text);
  const compact = readingCharacters(text, true, book.headings);
  assert.equal(
    compact.map((character) => character.value).join(""),
    "开头正文。\n##第一节\n段内😀。\n第一章起始\n章内正文。■普通续行。\n#尾声\n结束。",
  );
  assert.equal(compact.filter((character) => character.separator).length, 1);
  const original = Array.from(text);
  for (
    const character of compact.filter((character) => character.value === "\n")
  ) {
    assert.equal(character.separator, false);
    assert.match(
      original.slice(character.start, character.end).join(""),
      /[\r\n]/u,
    );
  }
  const start = original.indexOf("段");
  const excerpt = sliceExcerpt(book, 1, start, original.length);
  assert.equal(
    readingCharacters(
      excerpt.text,
      true,
      excerpt.headings.map((range) => ({
        start: range.start - excerpt.start,
        end: range.end - excerpt.start,
      })),
    ).map((character) => character.value).join(""),
    "段内😀。\n第一章起始\n章内正文。■普通续行。\n#尾声\n结束。",
  );
});

Deno.test("viewport boundaries handle uneven lines and exact fitting edges", () => {
  const bottoms = [19, 19, 57, 57, 95, 133, 133];
  for (const [height, expected] of [[18, 0], [19, 2], [57, 4], [133, 7]]) {
    assert.equal(
      findBoundary(bottoms.length, (offset) => bottoms[offset] > height),
      expected,
    );
  }
  assert.equal(
    findBoundary(0, () => {
      throw new Error("Empty books should not require geometry queries.");
    }),
    0,
  );
  let queries = 0;
  assert.equal(
    findBoundary(32_768, (offset) => {
      queries++;
      return offset >= 1234;
    }),
    1234,
  );
  assert.ok(
    queries <= 16,
    `Expected logarithmic lookup, got ${queries} queries.`,
  );
  const tops = [0, 0, 38, 38, 76, 114, 114];
  assert.equal(findBoundary(tops.length, (offset) => tops[offset] >= 60), 4);
  assert.throws(() => findBoundary(-1, () => true), /Character count/u);
});

Deno.test("demand excerpts preserve arbitrary Unicode anchors and bounded rendering", () => {
  const text = "\uFEFF书😀名\r\n第一章 起始\r\n正文e\u0301\u0000尾";
  const characters = Array.from(text);
  const book = prepareBook(text);
  for (let start = 0; start <= characters.length; start++) {
    const excerpt = sliceExcerpt(book, 12, start, 5);
    assert.equal(excerpt.text, characters.slice(start, start + 5).join(""));
    assert.equal(excerpt.end, Math.min(start + 5, characters.length));
    assert.ok(
      excerpt.headings.every((range) =>
        range.start >= start && range.end <= excerpt.end
      ),
    );
  }
  const large = prepareBook("😀".repeat(MAX_RENDER_CHARACTERS + 20));
  assert.equal(
    Array.from(sliceExcerpt(large, 1, 10, MAX_RENDER_CHARACTERS).text).length,
    MAX_RENDER_CHARACTERS,
  );
  assert.throws(() => sliceExcerpt(book, 1, -1, 5), /offset/u);
  assert.throws(
    () => sliceExcerpt(book, 1, characters.length + 1, 5),
    /offset/u,
  );
  assert.throws(() => sliceExcerpt(book, 1, 0, 0), /length/u);
  assert.throws(
    () => sliceExcerpt(large, 1, 0, MAX_RENDER_CHARACTERS + 1),
    /at most/u,
  );
  assert.equal(sliceExcerpt(prepareBook(""), 1, 0, 5).text, "");
  assert.equal(searchStart(3), 0);
  assert.equal(searchStart(23), 3);
  assert.equal(offsetForProgress(0, characters.length), 0);
  assert.equal(offsetForProgress(100, characters.length), characters.length);
  assert.equal(offsetForProgress(12.5, 800), 100);
  assert.equal(offsetForProgress(50, 0), 0);
  for (const percent of [-1, 101, NaN, Infinity]) {
    assert.throws(() => offsetForProgress(percent, 800), /0 到 100/u);
  }
});
Deno.test("reader page capacity uses all available font cells", () => {
  assert.equal(viewportPageSize(400, 380, 20, 38), 200);
  assert.equal(viewportPageSize(399, 380, 20, 38), 190);
  assert.equal(viewportPageSize(400, 379, 20, 38), 180);
  assert.equal(viewportPageSize(800, 760, 20, 38), 800);
  assert.equal(viewportPageSize(0, 0, 20, 38), 1);
  assert.throws(() => viewportPageSize(400, 380, 0, 38), /measurements/u);
  assert.throws(() => viewportPageSize(NaN, 380, 20, 38), /measurements/u);
  assert.equal(pageForOffset(179, 180), 1);
  assert.equal(pageForOffset(180, 180), 2);
  assert.throws(() => pageForOffset(0, 0), /Page size/u);
});

Deno.test("reader recognizes title and chapter lines with Unicode-safe cross-page ranges", () => {
  const text = Array.from(
    "\n书😀名\n\n第一章 初见\n这里是正文。\n第二章离别\nChapter 3 Return\n# 尾声\n第一天只是普通正文。\n",
  );
  const book = prepareBook(text.join(""));
  const ranges = book.headings;
  assert.deepEqual(
    ranges.map(({ start, end }) => text.slice(start, end).join("")),
    ["书😀名", "第一章 初见", "第二章离别", "Chapter 3 Return", "# 尾声"],
  );
  const titleEnd = text.indexOf("\n", 1);
  assert.deepEqual(slicePage(book, 1, titleEnd + 1, 1).headings, []);
  const start = text.indexOf("一");
  assert.deepEqual(slicePage(book, 1, start + 1, 1).headings, [{
    start,
    end: start + 1,
  }]);
  assert.deepEqual(
    prepareBook("这是正文。\n普通短行\n").headings,
    [],
  );
});

Deno.test("prepared text supports repeated local paging without splitting Unicode characters", () => {
  const text = "\uFEFF书😀名\r\n第一章 起始\r\n正文e\u0301\u0000尾";
  const book = prepareBook(text);
  for (const size of [1, 2, 7]) {
    const first = slicePage(book, 12, 1, size);
    const pages = Array.from(
      { length: first.pages },
      (_, index) => slicePage(book, 12, index + 1, size),
    );
    assert.equal(pages.map((page) => page.text).join(""), text);
    assert.ok(pages.every((page) => Array.from(page.text).length <= size));
    assert.ok(
      pages.every((page) =>
        page.headings.every((range) =>
          range.start >= page.start && range.end <= page.end
        )
      ),
    );
  }
  assert.equal(slicePage(prepareBook(""), 1, 1, 100).text, "");
  assert.throws(() => slicePage(book, 1, 0, 100), /Page/u);
  assert.throws(() => slicePage(book, 1, 2, 100), /between/u);
});
