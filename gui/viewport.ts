import type { TextRange } from "../lsearch.ts";
import type { BookExcerpt } from "./api.ts";
import {
  findBoundary,
  MAX_RENDER_CHARACTERS,
  type PersonNameRange,
  readingCharacters,
  viewportPageSize,
} from "./reader.ts";

export class ViewportReader {
  compact = false;
  private readSelection?: (range: Range) => string | undefined;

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

  show(
    excerpt: BookExcerpt,
    highlights: readonly TextRange[],
    backwards = false,
    people: readonly PersonNameRange[] = [],
  ): TextRange {
    this.readSelection = undefined;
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
        name.style.color = `hsl(${person.hue} 65% 35%)`;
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
    if (!characters.length) return { start: excerpt.start, end: excerpt.end };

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
      if (text && !/[\r\n\u2028\u2029]/u.test(text)) return text;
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
    return visible;
  }
}
