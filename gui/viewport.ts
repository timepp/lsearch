import type { TextRange } from "../lsearch.ts";
import type { BookExcerpt } from "./api.ts";
import {
  findBoundary,
  MAX_RENDER_CHARACTERS,
  type PersonNameRange,
  readingCharacters,
  type ReadingLine,
  readingLineShift,
  ReadingScrollMotion,
  viewportPageSize,
} from "./reader.ts";

export interface ScrollReadingOptions {
  shift: number;
  hasMore: boolean;
  line?: { anchor: number; direction: -1 | 1 };
}

interface ScrollReadingUpdate {
  page: TextRange;
  refill?: { start: number; shift: number };
  done: boolean;
}

export class ViewportReader {
  compact = false;
  readingLength = 0;
  private readSelection?: (range: Range) => string | undefined;
  private advanceScroll?: (
    characters: number,
    elapsed: number,
  ) => ScrollReadingUpdate;
  private readonly scrollMotion = new ReadingScrollMotion();

  constructor(private readonly viewport: HTMLElement) {}

  selection(): { text: string; rect: DOMRect } | undefined {
    const selection = document.getSelection();
    if (!selection || selection.isCollapsed || !selection.rangeCount) return;
    const range = selection.getRangeAt(0);
    if (
      !this.viewport.contains(range.startContainer) ||
      !this.viewport.contains(range.endContainer)
    ) return;
    const text = this.readSelection?.(range);
    if (text) return { text, rect: range.getBoundingClientRect() };
  }

  capacity(): number {
    const style = getComputedStyle(this.viewport);
    return Math.min(
      MAX_RENDER_CHARACTERS,
      Math.max(
        512,
        2 * viewportPageSize(
          this.viewport.clientWidth,
          this.viewport.clientHeight,
          parseFloat(style.fontSize) / 2,
          parseFloat(style.lineHeight),
        ),
      ),
    );
  }

  scroll(characters: number, elapsed: number): ScrollReadingUpdate {
    if (!this.advanceScroll) {
      throw new Error("请先启动滚动阅读。");
    }
    return this.advanceScroll(characters, elapsed);
  }

  get scrolling(): boolean {
    return this.advanceScroll !== undefined;
  }

  show(
    excerpt: BookExcerpt,
    highlights: readonly TextRange[],
    backwards = false,
    people: readonly PersonNameRange[] = [],
    scroll?: ScrollReadingOptions,
  ): TextRange {
    this.readSelection = undefined;
    if (!scroll || !this.advanceScroll) this.scrollMotion.reset();
    this.advanceScroll = undefined;
    this.readingLength = 0;
    if (excerpt.end - excerpt.start > MAX_RENDER_CHARACTERS) {
      throw new Error("Reading excerpt exceeds the DOM rendering limit.");
    }
    const characters = readingCharacters(
      excerpt.text,
      this.compact,
      excerpt.headings.map((range) => ({
        start: range.start - excerpt.start,
        end: range.end - excerpt.start,
      })),
    );
    const offsets = new Uint32Array(characters.length + 1);
    for (let index = 0; index < characters.length; index++) {
      offsets[index + 1] = offsets[index] + characters[index].value.length;
    }
    const project = (range: TextRange): TextRange => ({
      start: findBoundary(
        characters.length,
        (index) => excerpt.start + characters[index].end > range.start,
      ),
      end: findBoundary(
        characters.length,
        (index) => excerpt.start + characters[index].start >= range.end,
      ),
    });
    const headings = excerpt.headings.map(project);
    const matches = highlights.map(project);
    const names = people.map((range) => ({
      ...project(range),
      hue: range.hue,
    }));
    const flow = document.createElement("div");
    const spans: { node: Text; start: number; end: number }[] = [];
    const boundaries = new Set([0, characters.length]);
    const ranges = [...headings, ...matches, ...names];
    for (const range of ranges) {
      boundaries.add(range.start);
      boundaries.add(range.end);
    }
    for (let index = 0; index < characters.length; index++) {
      if (characters[index].separator) {
        boundaries.add(index);
        boundaries.add(index + 1);
      }
    }
    const sorted = [...boundaries].sort((a, b) => a - b);
    for (let index = 0; index < sorted.length - 1; index++) {
      const start = sorted[index];
      const end = sorted[index + 1];
      const node = document.createTextNode(
        characters.slice(start, end).map((character) => character.value).join(
          "",
        ),
      );
      spans.push({ node, start, end });
      let child: Node = node;
      if (characters[start].separator) {
        const separator = document.createElement("span");
        separator.className = "paragraph-separator";
        separator.append(child);
        child = separator;
      }
      const person = names.find((range) =>
        range.start <= start && range.end >= end
      );
      if (person) {
        const name = document.createElement("span");
        name.className = "person-name";
        name.style.setProperty("--person-hue", String(person.hue));
        name.append(child);
        child = name;
      }
      if (
        headings.some((range) => range.start <= start && range.end >= end)
      ) {
        const strong = document.createElement("strong");
        strong.append(child);
        child = strong;
      }
      if (
        matches.some((range) => range.start <= start && range.end >= end)
      ) {
        const mark = document.createElement("mark");
        mark.append(child);
        child = mark;
      }
      flow.append(child);
    }
    if (!excerpt.text.length) flow.textContent = "这本书的缓存内容为空。";
    this.viewport.replaceChildren(flow);
    this.viewport.scrollTop = 0;
    this.viewport.scrollLeft = 0;
    if (!characters.length) {
      const page = { start: excerpt.start, end: excerpt.end };
      if (scroll) {
        this.advanceScroll = () => ({
          page,
          refill: scroll.hasMore ? { start: excerpt.end, shift: 0 } : undefined,
          done: !scroll.hasMore,
        });
      }
      return page;
    }

    let visible: TextRange = { start: excerpt.start, end: excerpt.end };
    this.readSelection = (selection) => {
      const prefix = document.createRange();
      prefix.selectNodeContents(flow);
      prefix.setEnd(selection.startContainer, selection.startOffset);
      const startUnit = prefix.toString().length;
      prefix.setEnd(selection.endContainer, selection.endOffset);
      const endUnit = prefix.toString().length;
      const start = findBoundary(
        characters.length,
        (index) => offsets[index] >= startUnit,
      );
      const end = findBoundary(
        characters.length,
        (index) => offsets[index] >= endUnit,
      );
      if (start >= end) return;
      const sourceStart = characters[start].start;
      const sourceEnd = characters[end - 1].end;
      if (
        excerpt.start + sourceStart < visible.start ||
        excerpt.start + sourceEnd > visible.end
      ) return;
      const text = Array.from(excerpt.text).slice(sourceStart, sourceEnd).join(
        "",
      ).trim();
      if (text) return text;
    };

    const point = (offset: number, end = false) => {
      const span =
        spans.find((span) => end ? span.end >= offset : span.end > offset) ??
          spans[spans.length - 1];
      return {
        node: span.node,
        offset: offsets[offset] - offsets[span.start],
      };
    };
    const range = (start: number, end: number) => {
      const first = point(start);
      const last = point(end, true);
      const selection = document.createRange();
      selection.setStart(first.node, first.offset);
      selection.setEnd(last.node, last.offset);
      return selection;
    };
    const bounds = this.viewport.getBoundingClientRect();
    if (this.viewport.clientHeight < 1 || this.viewport.clientWidth < 1) {
      throw new Error("阅读区域太小，请调整窗口大小。");
    }
    const readingLength = (start: number, end: number) =>
      characters.slice(start, end).filter((character) =>
        !character.separator && character.value.trim().length > 0
      ).length;
    if (scroll) {
      const box = flow.getBoundingClientRect();
      const lineHeight = parseFloat(getComputedStyle(this.viewport).lineHeight);
      const lines: (ReadingLine & { start: number })[] = [];
      for (let start = 0; start < characters.length;) {
        const first = range(start, start + 1).getBoundingClientRect();
        const end = start + 1 + findBoundary(
          characters.length - start - 1,
          (index) =>
            range(start + index + 1, start + index + 2)
              .getBoundingClientRect().top >= first.bottom - 0.5,
        );
        lines.push({
          top: Math.round((first.top - box.top) / lineHeight) * lineHeight,
          start,
          characters: readingLength(start, end),
        });
        start = end;
      }
      const height = Math.max(box.height, flow.scrollHeight);
      lines.push({ top: height, start: characters.length, characters: 0 });
      const maximum = Math.max(0, height - this.viewport.clientHeight);
      const step = scroll.line;
      let shift = step
        ? readingLineShift(
          lines,
          findBoundary(
            characters.length,
            (index) => excerpt.start + characters[index].end > step.anchor,
          ),
          step.direction,
          maximum,
        )
        : Math.min(scroll.shift, maximum);
      this.advanceScroll = (amount, elapsed) => {
        shift = this.scrollMotion.advance(
          lines,
          shift,
          amount,
          elapsed,
          maximum,
        );
        flow.style.transform = `translateY(-${shift}px)`;
        const lineIndex = Math.max(
          0,
          findBoundary(lines.length, (index) => lines[index].top > shift) - 1,
        );
        const line = lines[lineIndex];
        const end = Math.max(
          line.start + 1,
          findBoundary(
            characters.length,
            (index) =>
              range(0, index + 1).getBoundingClientRect().bottom >
                bounds.top + this.viewport.clientHeight + 0.5,
          ),
        );
        visible = {
          start: excerpt.start + characters[line.start].start,
          end: end < characters.length
            ? excerpt.start + characters[end].start
            : excerpt.end,
        };
        let anchor = lineIndex;
        while (
          anchor > 0 &&
          (characters[lines[anchor].start].separator ||
            !characters[lines[anchor].start].value.trim())
        ) anchor--;
        const anchorStart = excerpt.start +
          characters[lines[anchor].start].start;
        const refill = scroll.hasMore && anchorStart > excerpt.start &&
            maximum - shift <= this.viewport.clientHeight / 2
          ? { start: anchorStart, shift: shift - lines[anchor].top }
          : undefined;
        return {
          page: visible,
          refill,
          done: !scroll.hasMore && shift >= maximum,
        };
      };
      return this.advanceScroll(0, 0).page;
    }
    if (backwards) {
      const box = flow.getBoundingClientRect();
      const top = box.bottom - this.viewport.clientHeight;
      const start = Math.min(
        characters.length - 1,
        findBoundary(
          characters.length,
          (offset) =>
            range(offset, characters.length).getBoundingClientRect().top >=
              top - 0.5,
        ),
      );
      const shift = Math.max(
        0,
        range(start, characters.length).getBoundingClientRect().top - box.top,
      );
      flow.style.transform = `translateY(-${shift}px)`;
      visible = {
        start: excerpt.start + (start ? characters[start].start : 0),
        end: excerpt.end,
      };
      this.readingLength = readingLength(start, characters.length);
      return visible;
    }
    const end = Math.max(
      1,
      findBoundary(
        characters.length,
        (offset) =>
          range(0, offset + 1).getBoundingClientRect().bottom > bounds.top +
              this.viewport.clientHeight + 0.5,
      ),
    );
    if (end < characters.length) range(end, characters.length).deleteContents();
    visible = {
      start: excerpt.start,
      end: end < characters.length
        ? excerpt.start + characters[end].start
        : excerpt.end,
    };
    this.readingLength = readingLength(0, end);
    return visible;
  }
}
