import type { TextRange } from "../lsearch.ts";

export const PAGE_SIZE = 2000;
export const CLIENT_BOOK_LIMIT = 10 * 1024 * 1024;
export const MAX_RENDER_CHARACTERS = 32_768;

export type Theme = "light" | "dark" | "system";

export function validateTheme(value: unknown): Theme {
  if (value !== "light" && value !== "dark" && value !== "system") {
    throw new Error("主题无效：请选择浅色、深色或跟随系统。");
  }
  return value;
}

export function resolveTheme(theme: Theme, prefersDark: boolean) {
  return theme === "system" ? prefersDark ? "dark" : "light" : theme;
}

export const DEFAULT_READER_APPEARANCE = {
  font: "QingYuan",
  fontSize: 19,
  compact: false,
};

export function validateReaderAppearance(value: unknown) {
  if (
    typeof value !== "object" || value === null ||
    !("font" in value) || typeof value.font !== "string" ||
    !value.font.trim() ||
    !("fontSize" in value) || typeof value.fontSize !== "number" ||
    !Number.isInteger(value.fontSize) || value.fontSize < 12 ||
    value.fontSize > 40 ||
    !("compact" in value) || typeof value.compact !== "boolean"
  ) throw new Error("阅读设置无效：请选择字体、12–40 px 的字号和紧凑模式。");
  return {
    font: value.font.trim(),
    fontSize: value.fontSize,
    compact: value.compact,
  };
}

export function readingShortcut(
  event: {
    key: string;
    ctrlKey: boolean;
    altKey: boolean;
    shiftKey: boolean;
    metaKey: boolean;
    isComposing: boolean;
  },
  editing: boolean,
) {
  if (event.isComposing || event.metaKey) return;
  const key = event.key.toLowerCase();
  if (event.ctrlKey && !event.altKey && !event.shiftKey) {
    if (key === "f") return "search";
    if (key === "g") return "progress";
    if (editing) return;
    if (key === "arrowleft") return "previous-chapter";
    if (key === "arrowright") return "next-chapter";
    if (key === "home") return "book-start";
    if (key === "end") return "book-end";
  }
  if (event.altKey && !event.ctrlKey && !event.shiftKey && key === "c") {
    return "chapters";
  }
  if (event.ctrlKey || event.altKey) return;
  if (key === "f3") return event.shiftKey ? "previous-result" : "next-result";
  if (editing) return;
  if (key === "?") return "help";
  if (event.shiftKey) return;
  switch (key) {
    case " ":
      return "auto-reading";
    case "arrowup":
      return "line-up";
    case "arrowdown":
      return "line-down";
    case "arrowleft":
    case "pageup":
      return "previous-page";
    case "arrowright":
    case "pagedown":
      return "next-page";
  }
}

export function chapterFocusIndex(
  items: readonly {
    left: number;
    top: number;
    width: number;
    height: number;
  }[],
  index: number,
  key: string,
): number {
  if (!items[index]) return index;
  if (key === "Home") return 0;
  if (key === "End") return items.length - 1;
  if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(key)) {
    return index;
  }
  const current = items[index];
  const horizontal = key === "ArrowLeft" || key === "ArrowRight";
  const backwards = key === "ArrowLeft" || key === "ArrowUp";
  let target = index;
  let nearest = Infinity;
  let alignment = Infinity;
  for (const [candidate, item] of items.entries()) {
    const distance = horizontal
      ? backwards ? current.left - item.left : item.left - current.left
      : backwards
      ? current.top - item.top
      : item.top - current.top;
    const eligible = horizontal
      ? item.top < current.top + current.height &&
        item.top + item.height > current.top &&
        (backwards
          ? item.left + item.width <= current.left
          : item.left >= current.left + current.width)
      : backwards
      ? item.top + item.height <= current.top
      : item.top >= current.top + current.height;
    if (!eligible) continue;
    const crossDistance = horizontal
      ? Math.abs(item.top + item.height / 2 - current.top - current.height / 2)
      : Math.abs(item.left + item.width / 2 - current.left - current.width / 2);
    if (
      distance < nearest || (distance === nearest && crossDistance < alignment)
    ) {
      target = candidate;
      nearest = distance;
      alignment = crossDistance;
    }
  }
  return target;
}

export function searchResultTarget(
  page: { offset: number; limit: number; total: number; index: number },
  direction: -1 | 1,
): { offset: number; index: number } | undefined {
  const absolute = page.index < 0
    ? direction === 1 ? 0 : page.total - 1
    : page.offset + page.index + direction;
  if (absolute < 0 || absolute >= page.total) return;
  const offset = Math.floor(absolute / page.limit) * page.limit;
  return { offset, index: absolute - offset };
}

export function searchDistribution(
  ranges: readonly TextRange[],
  characters: number,
): number[] {
  const bins = new Array<number>(512).fill(0);
  if (!characters) return bins;
  for (const range of ranges) {
    const first = Math.max(
      0,
      Math.floor(range.start / characters * bins.length),
    );
    const last = Math.min(
      bins.length - 1,
      Math.ceil(range.end / characters * bins.length) - 1,
    );
    for (let index = first; index <= last; index++) bins[index]++;
  }
  return bins;
}

export interface AutoReadingSettings {
  mode: "page" | "scroll";
  speed: number;
}

export const DEFAULT_AUTO_READING: Readonly<AutoReadingSettings> = {
  mode: "page",
  speed: 300,
};

export function validateAutoReadingSettings(
  value: unknown,
): AutoReadingSettings {
  if (
    typeof value !== "object" || value === null ||
    !("mode" in value) || (value.mode !== "page" && value.mode !== "scroll") ||
    !("speed" in value) || typeof value.speed !== "number" ||
    !Number.isSafeInteger(value.speed) || value.speed <= 0
  ) {
    throw new Error(
      "自动阅读设置无效：请选择翻页或滚动，速度须为正整数字/分钟。",
    );
  }
  return { mode: value.mode, speed: value.speed };
}

export interface ReadingLine {
  top: number;
  characters: number;
}

export function readingLineShift(
  lines: readonly { top: number; start: number }[],
  anchor: number,
  direction: -1 | 1,
  maximum: number,
): number {
  const index = Math.max(
    0,
    findBoundary(lines.length, (index) => lines[index].start > anchor) - 1,
  );
  const target = Math.max(0, Math.min(lines.length - 1, index + direction));
  return Math.max(0, Math.min(maximum, lines[target].top));
}

export class ReadingPacer {
  private timestamp: number | undefined;
  private remaining = 1;

  reset(characters = 1): void {
    this.timestamp = undefined;
    this.remaining = Math.max(1, characters);
  }

  advance(timestamp: number, speed: number) {
    const elapsed = this.timestamp === undefined
      ? 0
      : Math.min(250, Math.max(0, timestamp - this.timestamp));
    this.timestamp = timestamp;
    const characters = elapsed * speed / 60_000;
    this.remaining -= characters;
    return { characters, elapsed, pageFinished: this.remaining <= 0 };
  }
}

export class ReadingScrollMotion {
  private velocity = 0;

  reset(): void {
    this.velocity = 0;
  }

  advance(
    lines: readonly ReadingLine[],
    shift: number,
    characters: number,
    elapsed: number,
    maximum: number,
  ): number {
    if (elapsed <= 0 || characters <= 0 || shift >= maximum) {
      return Math.min(shift, maximum);
    }
    const index = Math.max(
      0,
      findBoundary(lines.length, (index) => lines[index].top > shift) - 1,
    );
    const end = Math.min(index + 5, lines.length - 1);
    let count = 0;
    for (let line = index; line < end; line++) {
      count += Math.max(1, lines[line].characters);
    }
    if (!count || lines[end].top <= lines[index].top) {
      throw new Error("滚动阅读的行布局无效，请重新打开书籍。");
    }
    const seconds = elapsed / 1000;
    const target = characters / seconds *
      (lines[end].top - lines[index].top) / count;
    const response = 1.2;
    const blend = -Math.expm1(-seconds / response);
    const distance = target * seconds +
      (this.velocity - target) * response * blend;
    this.velocity += (target - this.velocity) * blend;
    return Math.min(maximum, shift + Math.max(0, distance));
  }
}

export interface Bookmark {
  quote: string;
  note?: string;
}

export function validateBookmarks(value: unknown): Bookmark[] {
  if (!Array.isArray(value)) throw new Error("保存的书签格式无效。");
  const quotes = new Set<string>();
  return value.map((entry: unknown) => {
    if (
      typeof entry !== "object" || entry === null ||
      !("quote" in entry) || typeof entry.quote !== "string" ||
      !entry.quote.trim() || entry.quote !== entry.quote.trim() ||
      ("note" in entry && typeof entry.note !== "string") ||
      quotes.has(entry.quote)
    ) {
      throw new Error(
        "保存的书签格式无效：摘录须为非空文字且唯一，注释须为文字。",
      );
    }
    quotes.add(entry.quote);
    return {
      quote: entry.quote,
      ...("note" in entry && typeof entry.note === "string"
        ? { note: entry.note }
        : {}),
    };
  });
}

export const BACKGROUND_GRADIENT_DIRECTIONS = [
  { value: "to top", label: "下 → 上" },
  { value: "to top right", label: "左下 → 右上" },
  { value: "to right", label: "左 → 右" },
  { value: "to bottom right", label: "左上 → 右下" },
  { value: "to bottom", label: "上 → 下" },
  { value: "to bottom left", label: "右上 → 左下" },
  { value: "to left", label: "右 → 左" },
  { value: "to top left", label: "右下 → 左上" },
  { value: "center-out", label: "中心 → 四周" },
  { value: "outside-in", label: "四周 → 中心" },
] as const;

export const BACKGROUND_POSITIONS = [
  { value: "left top", label: "左上" },
  { value: "right top", label: "右上" },
  { value: "left bottom", label: "左下" },
  { value: "right bottom", label: "右下" },
  { value: "center", label: "中心" },
] as const;

export const BACKGROUND_SIZES = [
  { value: "auto", label: "原始尺寸" },
  { value: "contain", label: "完整显示" },
  { value: "cover", label: "铺满区域" },
] as const;

export interface BackgroundSettings {
  position: typeof BACKGROUND_POSITIONS[number]["value"];
  size: typeof BACKGROUND_SIZES[number]["value"];
  tile: boolean;
  blur: number;
  softness: number;
  gradient: {
    enabled: boolean;
    color: string;
    direction: typeof BACKGROUND_GRADIENT_DIRECTIONS[number]["value"];
    opacity: number;
    range: number;
  };
}

export const DEFAULT_BACKGROUND_SETTINGS: Readonly<BackgroundSettings> = {
  position: "center",
  size: "cover",
  tile: false,
  blur: 4,
  softness: 75,
  gradient: {
    enabled: false,
    color: "#f3d9b1",
    direction: "to bottom right",
    opacity: 30,
    range: 100,
  },
};

export function validateBackgroundSettings(value: unknown): BackgroundSettings {
  if (
    typeof value !== "object" || value === null ||
    !("blur" in value) || typeof value.blur !== "number" ||
    !Number.isInteger(value.blur) || value.blur < 0 || value.blur > 20 ||
    !("softness" in value) || typeof value.softness !== "number" ||
    !Number.isInteger(value.softness) || value.softness < 0 ||
    value.softness > 100
  ) {
    throw new Error(
      "背景设置无效：模糊须为 0–20 px 的整数，柔化须为 0–100% 的整数。",
    );
  }
  const position = BACKGROUND_POSITIONS.find((option) =>
    option.value ===
      ("position" in value
        ? value.position
        : DEFAULT_BACKGROUND_SETTINGS.position)
  );
  const size = BACKGROUND_SIZES.find((option) =>
    option.value ===
      ("size" in value ? value.size : DEFAULT_BACKGROUND_SETTINGS.size)
  );
  const tile = "tile" in value ? value.tile : DEFAULT_BACKGROUND_SETTINGS.tile;
  if (!position || !size || typeof tile !== "boolean") {
    throw new Error("背景设置无效：请选择列表中的对齐点、缩放策略和是否平铺。");
  }
  const gradient = "gradient" in value
    ? value.gradient
    : DEFAULT_BACKGROUND_SETTINGS.gradient;
  if (
    typeof gradient !== "object" || gradient === null ||
    !("enabled" in gradient) || typeof gradient.enabled !== "boolean" ||
    !("color" in gradient) || typeof gradient.color !== "string" ||
    !/^#[0-9a-f]{6}$/iu.test(gradient.color) ||
    !("direction" in gradient) ||
    !("opacity" in gradient) || typeof gradient.opacity !== "number" ||
    !Number.isInteger(gradient.opacity) || gradient.opacity < 0 ||
    gradient.opacity > 100
  ) {
    throw new Error(
      "渐变设置无效：请选择颜色和方向，强度须为 0–100% 的整数。",
    );
  }
  const direction = BACKGROUND_GRADIENT_DIRECTIONS.find(
    (option) => option.value === gradient.direction,
  );
  if (!direction) throw new Error("渐变设置无效：请选择列表中的方向。");
  const range = "range" in gradient
    ? gradient.range
    : DEFAULT_BACKGROUND_SETTINGS.gradient.range;
  if (
    typeof range !== "number" || !Number.isInteger(range) ||
    range < 10 || range > 100
  ) {
    throw new Error("渐变设置无效：渐变范围须为 10–100% 的整数。");
  }
  return {
    position: position.value,
    size: size.value,
    tile,
    blur: value.blur,
    softness: value.softness,
    gradient: {
      enabled: gradient.enabled,
      color: gradient.color,
      direction: direction.value,
      opacity: gradient.opacity,
      range,
    },
  };
}

export function backgroundGradient(
  gradient: BackgroundSettings["gradient"],
): string {
  const transparent = `${gradient.color}00`;
  switch (gradient.direction) {
    case "center-out":
      return `radial-gradient(ellipse farthest-corner at center, ${gradient.color}, ${transparent} ${gradient.range}%)`;
    case "outside-in":
      return `radial-gradient(ellipse farthest-corner at center, ${transparent} ${
        100 - gradient.range
      }%, ${gradient.color})`;
    default:
      return `linear-gradient(${gradient.direction}, ${gradient.color}, ${transparent} ${gradient.range}%)`;
  }
}

export interface PersonNameRange extends TextRange {
  hue: number;
}

export function validatePersonNames(value: unknown): string[] {
  if (
    !Array.isArray(value) ||
    !value.every((name): name is string =>
      typeof name === "string" && name.trim().length > 0 &&
      name === name.trim() && !/[\r\n\u2028\u2029]/u.test(name) &&
      Array.from(name).length <= MAX_RENDER_CHARACTERS
    ) ||
    new Set(value).size !== value.length
  ) {
    throw new Error(
      `人名列表格式无效：每项须为非空单行文字，长度至多 ${MAX_RENDER_CHARACTERS} 字符，且各项唯一。`,
    );
  }
  const aliases = value.flatMap((group) => group.split("/"));
  if (
    aliases.some((name) => !name.trim() || name !== name.trim()) ||
    new Set(aliases).size !== aliases.length
  ) {
    throw new Error(
      "人名列表格式无效：用 / 分隔别名，每个名字须非空且只属于一个人物。",
    );
  }
  return value;
}

export function formatPersonNames(names: readonly string[]): string {
  return names.map((name) => /[\s"]/u.test(name) ? JSON.stringify(name) : name)
    .join(" ");
}

export function parsePersonNames(text: string): string[] {
  const input = text.trim();
  const tokens = /("(?:[^"\\]|\\.)*"|[^\s"]+)(?:\s+|$)/guy;
  const names: unknown[] = [];
  let position = 0;
  while (position < input.length) {
    const match = tokens.exec(input);
    if (!match) {
      throw new Error(
        "请用空格分隔人名，含空格或双引号的人名使用 JSON 双引号格式。",
      );
    }
    names.push(match[1].startsWith('"') ? JSON.parse(match[1]) : match[1]);
    position = tokens.lastIndex;
  }
  return validatePersonNames([...new Set(names)]);
}

export function personNameHue(index: number): number {
  if (!Number.isSafeInteger(index) || index < 0) {
    throw new Error("Person name index must be a non-negative safe integer.");
  }
  if (index < 6) return [0, 120, 240, 60, 180, 300][index];
  index -= 6;
  let count = 6;
  let step = 30;
  while (index >= count) {
    index -= count;
    count *= 2;
    step /= 2;
  }
  return (2 * index + 1) * step;
}

export function personNameRanges(
  text: string,
  names: readonly string[],
): PersonNameRange[] {
  if (!names.length) return [];
  validatePersonNames([...names]);
  const groups = names.map((name) => name.split("/"));
  const aliases = groups.flat();
  const pattern = aliases.sort((a, b) => b.length - a.length)
    .map((name) => name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")).join("|");
  const result: PersonNameRange[] = [];
  let unit = 0;
  let offset = 0;
  for (const match of text.matchAll(new RegExp(pattern, "gu"))) {
    offset += Array.from(text.slice(unit, match.index)).length;
    const end = offset + Array.from(match[0]).length;
    result.push({
      start: offset,
      end,
      hue: personNameHue(groups.findIndex((group) => group.includes(match[0]))),
    });
    offset = end;
    unit = match.index + match[0].length;
  }
  return result;
}

export function readingCharacters(
  text: string,
  compact = false,
  headings: readonly TextRange[] = [],
) {
  const characters = Array.from(text);
  const result: {
    value: string;
    start: number;
    end: number;
    separator: boolean;
  }[] = [];
  for (let start = 0; start < characters.length;) {
    let end = start + 1;
    if (compact && /\s/u.test(characters[start])) {
      let paragraph = /[\r\n\u2028\u2029]/u.test(characters[start]);
      while (end < characters.length && /\s/u.test(characters[end])) {
        paragraph ||= /[\r\n\u2028\u2029]/u.test(characters[end]);
        end++;
      }
      if (paragraph && result.length && end < characters.length) {
        const headingBoundary = headings.some((range) =>
          (range.start >= start && range.start <= end) ||
          (range.end >= start && range.end <= end)
        );
        result.push({
          value: headingBoundary ? "\n" : "■",
          start,
          end,
          separator: !headingBoundary,
        });
      }
    } else {
      result.push({ value: characters[start], start, end, separator: false });
    }
    start = end;
  }
  return result;
}

export function positiveInteger(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive safe integer.`);
  }
}

export function pageForOffset(offset: number, pageSize = PAGE_SIZE): number {
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new Error("Character offset must be a non-negative safe integer.");
  }
  positiveInteger(pageSize, "Page size");
  return Math.floor(offset / pageSize) + 1;
}

export function findBoundary(
  characters: number,
  after: (offset: number) => boolean,
): number {
  if (!Number.isSafeInteger(characters) || characters < 0) {
    throw new Error("Character count must be a non-negative safe integer.");
  }
  let low = 0;
  let high = characters;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (after(middle)) high = middle;
    else low = middle + 1;
  }
  return low;
}

export function offsetForProgress(percent: number, characters: number): number {
  if (!Number.isFinite(percent) || percent < 0 || percent > 100) {
    throw new Error("阅读进度必须在 0 到 100 之间。");
  }
  return Math.floor(characters * percent / 100);
}

export function searchStart(offset: number): number {
  return Math.max(0, offset - 20);
}

export function viewportPageSize(
  width: number,
  height: number,
  characterWidth: number,
  lineHeight: number,
): number {
  if (
    ![width, height, characterWidth, lineHeight].every(Number.isFinite) ||
    width < 0 || height < 0 || characterWidth <= 0 || lineHeight <= 0
  ) {
    throw new Error("Invalid reader viewport or font measurements.");
  }
  const columns = Math.max(1, Math.floor(width / characterWidth));
  const lines = Math.max(1, Math.floor(height / lineHeight));
  return columns * lines;
}

const chapterHeading =
  /^(?:(?:正文\s+)?第[0-9０-９一二三四五六七八九十百千万零〇两壹贰叁肆伍陆柒捌玖拾佰仟]+[章节回卷部篇集].*|(?:序章|序言|前言|引子|楔子|序幕|终章|尾声|后记|番外)(?:[\s：:、].*)?|(?:chapter|book|part)\s+[0-9ivxlcdm]+\b.*|(?:书名|标题)[：:].+)$/iu;

export interface Chapter {
  title: string;
  start: number;
  level: number;
}

export function groupChapters(chapters: readonly Chapter[]): Chapter[][] {
  const levels = [...new Set(chapters.map((chapter) => chapter.level))]
    .sort((a, b) => a - b);
  let visibleLevel = levels[0];
  for (const level of levels) {
    visibleLevel = level;
    if (chapters.filter((chapter) => chapter.level === level).length > 1) break;
  }
  const groups: Chapter[][] = [];
  let group: Chapter[] | undefined;
  for (const chapter of chapters) {
    if (chapter.level < visibleLevel) continue;
    if (!group || chapter.level <= group[0].level) {
      group = [];
      groups.push(group);
    }
    group.push(chapter);
  }
  return groups;
}

export function chapterIndexAtOffset(
  chapters: readonly Chapter[],
  offset: number,
): number {
  return findBoundary(
    chapters.length,
    (index) => chapters[index].start > offset,
  ) -
    1;
}

export function prepareBook(text: string) {
  const offsets = new Uint32Array(text.length + 1);
  const headings: TextRange[] = [];
  const chapters: Chapter[] = [];
  let count = 0;
  let offset = 0;
  let firstText = -1;
  let lineStart = 0;
  let markdownOnly = false;
  function addHeading(lineEnd: number): void {
    const line = text.slice(offsets[lineStart], offsets[lineEnd]).trim();
    const markdown = /^(#{1,6})[ \t]+(.+?)(?:[ \t]+#+)?$/u.exec(line);
    if (markdown) {
      if (!markdownOnly) {
        headings.length = 0;
        chapters.length = 0;
        markdownOnly = true;
      }
      headings.push({ start: lineStart, end: lineEnd });
      chapters.push({
        title: markdown[2],
        start: lineStart,
        level: markdown[1].length,
      });
    } else if (!markdownOnly && lineEnd - lineStart <= 80) {
      const title = firstText >= lineStart && firstText < lineEnd &&
        !/[。！？!?；;，,]/u.test(line);
      const chapter = chapterHeading.test(line);
      if (line && (title || chapter)) {
        headings.push({ start: lineStart, end: lineEnd });
      }
      if (chapter && !/^(?:书名|标题)[：:]/u.test(line)) {
        const level =
          /^(?:(?:正文\s+)?第[^章节回卷部篇集]+[卷部篇]|(?:book|part)\s)/iu
              .test(line)
            ? 1
            : /^(?:正文\s+)?第[^章节回卷部篇集]+节/u.test(line)
            ? 3
            : 2;
        chapters.push({
          title: line,
          start: lineStart,
          level,
        });
      }
    }
  }
  for (const character of text) {
    offsets[count] = offset;
    if (firstText < 0 && character.trim()) firstText = count;
    if (character === "\n") {
      addHeading(count);
      lineStart = count + 1;
    }
    count++;
    offset += character.length;
  }
  offsets[count] = offset;
  addHeading(count);
  return { text, offsets: offsets.subarray(0, count + 1), headings, chapters };
}

export type PreparedBook = ReturnType<typeof prepareBook>;

export function sliceExcerpt(
  book: PreparedBook,
  contentId: number,
  start: number,
  length: number,
) {
  const characters = book.offsets.length - 1;
  if (!Number.isSafeInteger(start) || start < 0 || start > characters) {
    throw new Error("Character offset is outside the book.");
  }
  positiveInteger(length, "Excerpt length");
  if (length > MAX_RENDER_CHARACTERS) {
    throw new Error(`Excerpt length must be at most ${MAX_RENDER_CHARACTERS}.`);
  }
  const end = Math.min(characters, start + length);
  return {
    contentId,
    start,
    end,
    text: book.text.slice(book.offsets[start], book.offsets[end]),
    headings: book.headings.filter((range) =>
      range.start < end && range.end > start
    ).map((range) => ({
      start: Math.max(start, range.start),
      end: Math.min(end, range.end),
    })),
  };
}

export function slicePage(
  book: PreparedBook,
  contentId: number,
  page: number,
  pageSize = PAGE_SIZE,
) {
  positiveInteger(page, "Page");
  positiveInteger(pageSize, "Page size");
  const characters = book.offsets.length - 1;
  const pages = Math.max(1, Math.ceil(characters / pageSize));
  if (page > pages) throw new Error(`Page must be between 1 and ${pages}.`);
  const start = (page - 1) * pageSize;
  const end = Math.min(start + pageSize, characters);
  return {
    contentId,
    page,
    pages,
    pageSize,
    start,
    end,
    text: book.text.slice(book.offsets[start], book.offsets[end]),
    headings: book.headings.filter((range) =>
      range.start < end && range.end > start
    )
      .map((range) => ({
        start: Math.max(start, range.start),
        end: Math.min(end, range.end),
      })),
  };
}
