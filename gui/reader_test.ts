import assert from "node:assert/strict";
import {
  pageForOffset,
  prepareBook,
  slicePage,
  viewportPageSize,
} from "./reader.ts";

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
