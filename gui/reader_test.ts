import assert from "node:assert/strict";
import {
  BACKGROUND_GRADIENT_DIRECTIONS,
  backgroundGradient,
  chapterIndexAtOffset,
  DEFAULT_BACKGROUND_SETTINGS,
  findBoundary,
  formatPersonNames,
  MAX_RENDER_CHARACTERS,
  offsetForProgress,
  pageForOffset,
  parsePersonNames,
  personNameHue,
  personNameRanges,
  prepareBook,
  readingCharacters,
  readingLineShift,
  ReadingPacer,
  ReadingScrollMotion,
  searchStart,
  sliceExcerpt,
  slicePage,
  validateAutoReadingSettings,
  validateBackgroundSettings,
  validateBookmarks,
  validatePersonNames,
  viewportPageSize,
} from "./reader.ts";

Deno.test("manual line scrolling follows laid-out lines and clamps at book edges", () => {
  const lines = [
    { start: 0, top: 0 },
    { start: 12, top: 38 },
    { start: 13, top: 76 },
    { start: 30, top: 120 },
    { start: 45, top: 158 },
  ];
  assert.equal(readingLineShift(lines, 0, -1, 140), 0);
  assert.equal(readingLineShift(lines, 0, 1, 140), 38);
  assert.equal(readingLineShift(lines, 12, 1, 140), 76);
  assert.equal(readingLineShift(lines, 25, -1, 140), 38);
  assert.equal(readingLineShift(lines, 30, -1, 140), 76);
  assert.equal(readingLineShift(lines, 30, 1, 140), 140);
  assert.equal(readingLineShift(lines, 45, 1, 140), 140);
  assert.equal(readingLineShift(lines, 0, 1, 0), 0);
});

Deno.test("automatic reading accepts page and scroll modes with adjustable positive integer speeds", () => {
  for (const mode of ["page", "scroll"]) {
    for (const speed of [1, 300, 1200]) {
      assert.deepEqual(validateAutoReadingSettings({ mode, speed }), {
        mode,
        speed,
      });
    }
  }
  for (
    const invalid of [
      null,
      {},
      { mode: "other", speed: 300 },
      ...[0, -1, 3.5, NaN, Infinity, "300"].map((speed) => ({
        mode: "page",
        speed,
      })),
    ]
  ) {
    assert.throws(() => validateAutoReadingSettings(invalid), /自动阅读设置/u);
  }
});

Deno.test("automatic page pacing respects speed changes, exact page duration and paused time", () => {
  const pacer = new ReadingPacer();
  pacer.reset(10);
  assert.deepEqual(pacer.advance(0, 300), {
    characters: 0,
    elapsed: 0,
    pageFinished: false,
  });
  for (let time = 100; time < 2000; time += 100) {
    assert.equal(pacer.advance(time, 300).pageFinished, false);
  }
  assert.equal(pacer.advance(2000, 300).pageFinished, true);
  pacer.reset(2);
  assert.equal(pacer.advance(10_000, 300).characters, 0);
  assert.equal(pacer.advance(10_100, 300).characters, 0.5);
  assert.equal(pacer.advance(10_200, 600).characters, 1);
  assert.equal(pacer.advance(10_300, 300).pageFinished, true);
  pacer.reset(100);
  assert.equal(pacer.advance(1_000_000, 300).characters, 0);
  assert.equal(pacer.advance(2_000_000, 300).characters, 1.25);
  pacer.reset(0);
  pacer.advance(0, 600);
  assert.equal(pacer.advance(100, 600).pageFinished, true);
});

Deno.test("automatic scrolling eases toward the selected speed independently of frame rate", () => {
  const lines = Array.from({ length: 30 }, (_, index) => ({
    top: index * 40,
    characters: 10,
  }));
  const simulate = (elapsed: number) => {
    const motion = new ReadingScrollMotion();
    let shift = 0;
    for (let time = 0; time < 10_000; time += elapsed) {
      shift = motion.advance(
        lines,
        shift,
        elapsed * 300 / 60_000,
        elapsed,
        1000,
      );
    }
    return { motion, shift };
  };
  const fine = simulate(20);
  const coarse = simulate(100);
  assert.ok(Math.abs(fine.shift - coarse.shift) < 0.0001);
  assert.ok(fine.shift > 170 && fine.shift < 180);
  const step = fine.motion.advance(lines, fine.shift, 0.1, 20, 1000) -
    fine.shift;
  assert.ok(Math.abs(step / 0.02 - 20) < 0.03);
  const adjusted = fine.motion.advance(lines, fine.shift, 0.2, 20, 1000) -
    fine.shift;
  assert.ok(adjusted > step && adjusted < step * 1.02);
});

Deno.test("short and blank lines change scrolling velocity gradually instead of jumping", () => {
  const lines = Array.from({ length: 20 }, (_, index) => ({
    top: index * 40,
    characters: index === 0 ? 40 : 0,
  }));
  const motion = new ReadingScrollMotion();
  for (let index = 0; index < 120; index++) {
    motion.advance(lines, 39, 0.5, 100, 700);
  }
  const before = motion.advance(lines, 39, 0.08, 16, 700) - 39;
  const after = motion.advance(lines, 40, 0.08, 16, 700) - 40;
  assert.ok(before > 0);
  assert.ok(after > before && after < before * 1.1);
  assert.ok(after < 0.5);
});

Deno.test("scroll continuation preserves velocity and stops at the final viewport", () => {
  const lines = Array.from({ length: 20 }, (_, index) => ({
    top: index * 40,
    characters: index % 2 ? 20 : 10,
  }));
  const original = new ReadingScrollMotion();
  const continued = new ReadingScrollMotion();
  for (let index = 0; index < 20; index++) {
    original.advance(lines, 65, 0.5, 100, 700);
    continued.advance(lines, 65, 0.5, 100, 700);
  }
  const rebased = lines.slice(1).map((line) => ({
    ...line,
    top: line.top - 40,
  }));
  const next = original.advance(lines, 65, 0.1, 20, 700) - 40;
  assert.ok(
    Math.abs(next - continued.advance(rebased, 25, 0.1, 20, 660)) < 0.0001,
  );
  assert.equal(continued.advance(rebased, 25, 0, 0, 660), 25);
  assert.equal(continued.advance(rebased, 659.99, 10, 100, 660), 660);
  assert.equal(continued.advance(rebased, 0, 1, 100, 0), 0);
  continued.reset();
  assert.ok(continued.advance(rebased, 25, 0.1, 20, 660) < next);
});

Deno.test("bookmarks restore quotes and optional notes independently of source locations", () => {
  const bookmarks = [
    { quote: "一句话 😀" },
    { quote: "第一段\r\n第二段 | 原文", note: "我的注释\n第二行" },
  ];
  assert.deepEqual(
    validateBookmarks(JSON.parse(JSON.stringify(bookmarks))),
    bookmarks,
  );
  assert.deepEqual(
    validateBookmarks([{ quote: "摘录", path: "old.txt", start: 123 }]),
    [{ quote: "摘录" }],
  );
  for (
    const invalid of [
      null,
      {},
      [null],
      [{}],
      [{ quote: "" }],
      [{ quote: " \n " }],
      [{ quote: " 未修剪" }],
      [{ quote: "摘录", note: 123 }],
      [{ quote: "重复" }, { quote: "重复", note: "另一条注释" }],
    ]
  ) {
    assert.throws(() => validateBookmarks(invalid), /书签/u);
  }
});

Deno.test("reading background validates blur and softness settings before persistence", () => {
  assert.deepEqual(validateBackgroundSettings({ blur: 0, softness: 100 }), {
    ...DEFAULT_BACKGROUND_SETTINGS,
    blur: 0,
    softness: 100,
    gradient: DEFAULT_BACKGROUND_SETTINGS.gradient,
  });
  assert.deepEqual(validateBackgroundSettings({ blur: 20, softness: 0 }), {
    ...DEFAULT_BACKGROUND_SETTINGS,
    blur: 20,
    softness: 0,
    gradient: DEFAULT_BACKGROUND_SETTINGS.gradient,
  });
  for (
    const value of [
      null,
      {},
      { blur: -1, softness: 75 },
      { blur: 21, softness: 75 },
      { blur: 4.5, softness: 75 },
      { blur: 4, softness: 101 },
      { blur: 4, softness: NaN },
      { blur: "4", softness: 75 },
    ]
  ) {
    assert.throws(() => validateBackgroundSettings(value), /背景设置/u);
  }
});

Deno.test("reading background validates custom gradients and preserves disabled settings", () => {
  for (const enabled of [false, true]) {
    for (const { value: direction } of BACKGROUND_GRADIENT_DIRECTIONS) {
      for (const opacity of [0, 30, 100]) {
        const settings = {
          ...DEFAULT_BACKGROUND_SETTINGS,
          blur: 4,
          softness: 75,
          gradient: {
            enabled,
            color: "#Aa0011",
            direction,
            opacity,
            range: 100,
          },
        };
        assert.deepEqual(validateBackgroundSettings(settings), settings);
      }
    }
  }
  for (
    const gradient of [
      null,
      {},
      { ...DEFAULT_BACKGROUND_SETTINGS.gradient, enabled: 1 },
      { ...DEFAULT_BACKGROUND_SETTINGS.gradient, color: "red" },
      { ...DEFAULT_BACKGROUND_SETTINGS.gradient, color: "#fff" },
      { ...DEFAULT_BACKGROUND_SETTINGS.gradient, direction: "to middle" },
      { ...DEFAULT_BACKGROUND_SETTINGS.gradient, direction: null },
      { ...DEFAULT_BACKGROUND_SETTINGS.gradient, opacity: -1 },
      { ...DEFAULT_BACKGROUND_SETTINGS.gradient, opacity: 101 },
      { ...DEFAULT_BACKGROUND_SETTINGS.gradient, opacity: NaN },
      { ...DEFAULT_BACKGROUND_SETTINGS.gradient, opacity: 0.5 },
    ]
  ) {
    assert.throws(
      () => validateBackgroundSettings({ blur: 4, softness: 75, gradient }),
      /渐变设置/u,
    );
  }
});

Deno.test("reading background validates image layout and restores missing layout defaults", () => {
  const saved = { blur: 4, softness: 75 };
  assert.deepEqual(
    validateBackgroundSettings(saved),
    DEFAULT_BACKGROUND_SETTINGS,
  );
  for (
    const position of [
      "left top",
      "right top",
      "left bottom",
      "right bottom",
      "center",
    ]
  ) {
    for (const size of ["auto", "contain", "cover"]) {
      for (const tile of [false, true]) {
        const settings = {
          ...DEFAULT_BACKGROUND_SETTINGS,
          position,
          size,
          tile,
        };
        assert.deepEqual(validateBackgroundSettings(settings), settings);
      }
    }
  }
  for (
    const layout of [
      { position: "top" },
      { position: null },
      { position: undefined },
      { size: "stretch" },
      { size: null },
      { size: undefined },
      { tile: "true" },
      { tile: 1 },
      { tile: null },
      { tile: undefined },
    ]
  ) {
    assert.throws(
      () => validateBackgroundSettings({ ...saved, ...layout }),
      /背景设置/u,
    );
  }
});

Deno.test("reading background restores saved two-color settings as a single tint", () => {
  const settings = validateBackgroundSettings({
    blur: 4,
    softness: 75,
    gradient: {
      enabled: true,
      start: "#aabbcc",
      end: "#ddeeff",
      angle: 135,
      opacity: 60,
    },
  });
  assert.deepEqual(settings.gradient, {
    enabled: true,
    color: "#aabbcc",
    direction: "to bottom right",
    opacity: 60,
    range: 100,
  });
});

Deno.test("reading background fades one tint to transparency in all ten directions", () => {
  const gradient = {
    ...DEFAULT_BACKGROUND_SETTINGS.gradient,
    color: "#123456",
  };
  const directions = [
    "to top",
    "to top right",
    "to right",
    "to bottom right",
    "to bottom",
    "to bottom left",
    "to left",
    "to top left",
    "center-out",
    "outside-in",
  ] as const;
  const actual = directions.map((direction) =>
    backgroundGradient({ ...gradient, direction })
  );
  assert.deepEqual(actual, [
    "linear-gradient(to top, #123456, #12345600 100%)",
    "linear-gradient(to top right, #123456, #12345600 100%)",
    "linear-gradient(to right, #123456, #12345600 100%)",
    "linear-gradient(to bottom right, #123456, #12345600 100%)",
    "linear-gradient(to bottom, #123456, #12345600 100%)",
    "linear-gradient(to bottom left, #123456, #12345600 100%)",
    "linear-gradient(to left, #123456, #12345600 100%)",
    "linear-gradient(to top left, #123456, #12345600 100%)",
    "radial-gradient(ellipse farthest-corner at center, #123456, #12345600 100%)",
    "radial-gradient(ellipse farthest-corner at center, #12345600 0%, #123456)",
  ]);
});

Deno.test("reading background defaults missing range and validates its bounds", () => {
  const { range: _range, ...gradient } = DEFAULT_BACKGROUND_SETTINGS.gradient;
  assert.equal(
    validateBackgroundSettings({ blur: 4, softness: 75, gradient }).gradient
      .range,
    100,
  );
  for (const range of [10, 55, 100]) {
    assert.equal(
      validateBackgroundSettings({
        blur: 4,
        softness: 75,
        gradient: { ...gradient, range },
      }).gradient.range,
      range,
    );
  }
  for (const range of [9, 101, 10.5, NaN, Infinity, "50", null, undefined]) {
    assert.throws(
      () =>
        validateBackgroundSettings({
          blur: 4,
          softness: 75,
          gradient: { ...gradient, range },
        }),
      /渐变范围/u,
    );
  }
});

Deno.test("reading background confines the fade to the selected range from the colored side", () => {
  for (const range of [10, 55, 100]) {
    for (const { value: direction } of BACKGROUND_GRADIENT_DIRECTIONS) {
      const gradient = {
        ...DEFAULT_BACKGROUND_SETTINGS.gradient,
        direction,
        range,
      };
      const css = backgroundGradient(gradient);
      if (direction === "outside-in") {
        assert.equal(
          css,
          `radial-gradient(ellipse farthest-corner at center, #f3d9b100 ${
            100 - range
          }%, #f3d9b1)`,
        );
      } else {
        assert.ok(css.endsWith(`#f3d9b100 ${range}%)`), css);
      }
    }
  }
});

Deno.test("person editor parses space-separated names, preserves order and removes duplicates", () => {
  assert.deepEqual(parsePersonNames("  张三 李四\t小😀\n张三  "), [
    "张三",
    "李四",
    "小😀",
  ]);
  assert.deepEqual(parsePersonNames(" \t\n"), []);
  const names = ["张三", "Mark Twain", '李"四', "小😀"];
  assert.equal(formatPersonNames(["张三", "李四"]), "张三 李四");
  assert.deepEqual(parsePersonNames(formatPersonNames(names)), names);
  for (const text of ['"未结束', '"张三"李四', '""', '"跨\\n行"']) {
    assert.throws(() => parsePersonNames(text));
  }
});

Deno.test("person storage rejects invalid names and duplicate palette entries", () => {
  assert.deepEqual(validatePersonNames(["张三", "小😀"]), ["张三", "小😀"]);
  for (
    const value of [null, {}, [1], [""], [" 张三"], ["跨\n行"], [
      "张三",
      "张三",
    ]]
  ) {
    assert.throws(() => validatePersonNames(value), /人名列表/u);
  }
});

Deno.test("person colors fill successive hue gaps without repeating earlier colors", () => {
  assert.deepEqual(
    Array.from({ length: 25 }, (_, index) => personNameHue(index)),
    [
      0,
      120,
      240,
      60,
      180,
      300,
      30,
      90,
      150,
      210,
      270,
      330,
      15,
      45,
      75,
      105,
      135,
      165,
      195,
      225,
      255,
      285,
      315,
      345,
      7.5,
    ],
  );
  assert.equal(
    new Set(Array.from({ length: 1000 }, (_, index) => personNameHue(index)))
      .size,
    1000,
  );
  assert.throws(() => personNameHue(-1), /index/u);
});

Deno.test("person names match literal text with stable colors and Unicode source offsets", () => {
  const text = "😀张三丰遇见张三和小😀，张三又找A+B。小😀在等。";
  const characters = Array.from(text);
  const matches = personNameRanges(text, ["张三", "小😀", "张三丰", "A+B"]);
  assert.deepEqual(
    matches.map(({ start, end, hue }) => ({
      text: characters.slice(start, end).join(""),
      hue,
    })),
    [
      { text: "张三丰", hue: 240 },
      { text: "张三", hue: 0 },
      { text: "小😀", hue: 120 },
      { text: "张三", hue: 0 },
      { text: "A+B", hue: 60 },
      { text: "小😀", hue: 120 },
    ],
  );
  assert.deepEqual(personNameRanges(text, []), []);
  assert.deepEqual(personNameRanges(text, ["不存在"]), []);
  assert.throws(() => personNameRanges(text, [""]), /contain text/u);
});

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

Deno.test("chapter directory preserves hierarchy and Unicode positions while excluding plain book titles", () => {
  const lines = [
    "\uFEFF书😀名",
    "书名：示例",
    "第一卷 起始",
    "第一章 初见",
    "第一节 相逢",
    "这是正文。",
    "Part II Return",
    "Chapter IV Home",
    "# 尾声 #",
    "### 回望",
  ];
  const text = lines.join("\r\n");
  const book = prepareBook(text);
  assert.deepEqual(
    book.chapters,
    [
      { title: "第一卷 起始", level: 1 },
      { title: "第一章 初见", level: 2 },
      { title: "第一节 相逢", level: 3 },
      { title: "Part II Return", level: 1 },
      { title: "Chapter IV Home", level: 2 },
      { title: "尾声", level: 1 },
      { title: "回望", level: 3 },
    ].map((chapter, index) => {
      const line = lines[[2, 3, 4, 6, 7, 8, 9][index]];
      return {
        ...chapter,
        start: Array.from(text.slice(0, text.indexOf(line))).length,
      };
    }),
  );
  for (const chapter of book.chapters) {
    assert.ok(
      book.headings.some((heading) => heading.start === chapter.start),
    );
  }
  assert.deepEqual(prepareBook("普通书名\n这是正文。\n普通短行").chapters, []);
  assert.deepEqual(prepareBook("").chapters, []);
});

Deno.test("current chapter follows the page start across chapter boundaries and navigation directions", () => {
  const book = prepareBook("书😀名\n第一章 起始\n内容。\n第二章 后续\n结尾。");
  const [first, second] = book.chapters;
  for (
    const [offset, expected] of [
      [0, -1],
      [first.start, 0],
      [second.start - 1, 0],
      [second.start, 1],
      [Array.from(book.text).length, 1],
      [first.start + 1, 0],
    ]
  ) {
    assert.equal(chapterIndexAtOffset(book.chapters, offset), expected);
  }
  assert.equal(chapterIndexAtOffset([], 0), -1);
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
