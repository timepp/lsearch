import { createClient } from "@timepp/dui/client";
import type {
  BackendAPI,
  Book,
  BookPage,
  Library,
  SearchOptions,
  SearchResult,
} from "./api.ts";
import {
  CLIENT_BOOK_LIMIT,
  PAGE_SIZE,
  pageForOffset,
  positiveInteger,
  prepareBook,
  type PreparedBook,
  slicePage,
  viewportPageSize,
} from "./reader.ts";

const api = createClient<BackendAPI>();

document.body.innerHTML = `
  <aside class="sidebar">
    <header class="brand">
      <div><span class="eyebrow">LOCAL LIBRARY</span><h1>lsearch <span>书库</span></h1></div>
      <button id="refresh" class="quiet" title="重新读取数据库缓存">刷新</button>
    </header>
    <p id="database" class="database">正在打开书库…</p>
    <form id="search-form" class="search-form">
      <label for="query">搜索书中内容</label>
      <textarea id="query" rows="2" required placeholder="关键词，或描述你想寻找的情节"></textarea>
      <div class="form-row">
        <select id="mode" aria-label="搜索方式">
          <option value="keyword">关键词搜索</option>
          <option value="semantic">语义搜索</option>
        </select>
        <select id="scope" aria-label="搜索范围"><option value="">全部书籍</option></select>
      </div>
      <div id="semantic-options" class="form-row" hidden>
        <label>窗口 <input id="window" type="number" min="1" step="1" value="1" required disabled></label>
        <label>Top K <input id="top-k" type="number" min="1" step="1" value="20" required disabled></label>
      </div>
      <p id="search-hint" class="hint">空格表示 AND，组内 | 表示 OR；沿用 CLI 的邻近匹配规则。</p>
      <button id="search-button" class="primary" type="submit">搜索</button>
    </form>
    <div class="tabs" role="tablist" aria-label="书库导航">
      <button id="books-tab" role="tab" aria-selected="true" aria-controls="books-panel">书籍</button>
      <button id="results-tab" role="tab" aria-selected="false" aria-controls="results-panel">搜索结果</button>
    </div>
    <section id="books-panel" class="list-panel" role="tabpanel" aria-labelledby="books-tab">
      <input id="book-filter" class="book-filter" type="search" aria-label="筛选书名或路径" placeholder="筛选书名或路径">
      <p id="book-count" class="hint"></p>
      <div id="books" class="items"></div>
    </section>
    <section id="results-panel" class="list-panel" role="tabpanel" aria-labelledby="results-tab" hidden>
      <p id="result-count" class="hint">输入内容，开始搜索。</p>
      <div id="results" class="items"></div>
      <div class="result-pager">
        <button id="results-prev" disabled>上一组</button>
        <button id="results-next" disabled>下一组</button>
      </div>
    </section>
    <div id="notice" class="notice" role="status" aria-live="polite"></div>
  </aside>
  <main id="reader" class="reader" aria-label="书籍阅读区">
    <div id="reading-area" class="reading-area">
      <article id="page-text" class="page-text" aria-label="书籍正文">
        <div class="welcome"><span>书中有你想找的答案。</span><p>关键词检索 · 语义搜索 · 本地缓存阅读</p></div>
      </article>
    </div>
    <footer class="reader-footer">
      <button id="previous" disabled>← 上一页</button>
      <form id="page-form" class="page-form">
        <label for="page-number">第</label>
        <input id="page-number" type="number" min="1" step="1" value="1" required disabled>
        <span id="page-total">/ — 页</span>
        <button id="page-go" type="submit" disabled>跳转</button>
      </form>
      <button id="next" disabled>下一页 →</button>
      <form id="page-size-form" class="page-form">
        <label for="page-size">每页字数</label>
        <input id="page-size" type="number" min="1" step="1" value="2000" required>
        <button type="submit">应用</button>
        <button id="auto-page-size" type="button" disabled>自动</button>
      </form>
      <p id="page-info" class="hint">按阅读区域调整每页字数，搜索位置直接映射到页码。</p>
    </footer>
  </main>
`;

function element<T extends HTMLElement>(id: string, type: new () => T): T {
  const value = document.getElementById(id);
  if (!(value instanceof type)) throw new Error(`Missing UI element: ${id}`);
  return value;
}

const books = element("books", HTMLDivElement);
const results = element("results", HTMLDivElement);
const notice = element("notice", HTMLDivElement);
const query = element("query", HTMLTextAreaElement);
const mode = element("mode", HTMLSelectElement);
const scope = element("scope", HTMLSelectElement);
const bookFilter = element("book-filter", HTMLInputElement);
const searchButton = element("search-button", HTMLButtonElement);
const previous = element("previous", HTMLButtonElement);
const next = element("next", HTMLButtonElement);
const pageNumber = element("page-number", HTMLInputElement);
const resultsPrev = element("results-prev", HTMLButtonElement);
const resultsNext = element("results-next", HTMLButtonElement);
const readingArea = element("reading-area", HTMLDivElement);
const article = element("page-text", HTMLElement);
const pageSizeInput = element("page-size", HTMLInputElement);
const autoPageSize = element("auto-page-size", HTMLButtonElement);
let library: Library | undefined;
let readingBook: Book | undefined;
let currentPage: BookPage | undefined;
let selectedMatch: SearchResult | undefined;
let lastSearch: { options: SearchOptions; limit: number } | undefined;
let navigationRequest = 0;
let pageSize = PAGE_SIZE;
let searchResults: SearchResult[] = [];
let manualPageSize: number | undefined;
let cachedBook:
  | { id: number; sha256: string; prepared: PreparedBook }
  | undefined;

async function run(action: () => Promise<void>): Promise<void> {
  notice.textContent = "";
  notice.classList.remove("error");
  notice.setAttribute("role", "status");
  try {
    await action();
  } catch (error) {
    console.error(error);
    notice.textContent = error instanceof Error ? error.message : String(error);
    notice.classList.add("error");
    notice.setAttribute("role", "alert");
  }
}

function tab(name: "books" | "results"): void {
  for (const value of ["books", "results"]) {
    element(`${value}-panel`, HTMLElement).hidden = value !== name;
    element(`${value}-tab`, HTMLButtonElement).setAttribute(
      "aria-selected",
      String(value === name),
    );
  }
}

function item(
  title: string,
  detail: string,
  description: string,
): HTMLButtonElement {
  const button = document.createElement("button");
  button.className = "list-item";
  const heading = document.createElement("strong");
  heading.textContent = title;
  const meta = document.createElement("small");
  meta.textContent = detail;
  const text = document.createElement("span");
  text.textContent = description;
  button.append(heading, meta, text);
  return button;
}

function renderBooks(): void {
  const filter = bookFilter.value.trim().toLocaleLowerCase();
  const visible =
    library?.books.filter((book) =>
      [book.path, ...book.aliases].some((path) =>
        path.toLocaleLowerCase().includes(filter)
      )
    ) ?? [];
  element("book-count", HTMLParagraphElement).textContent =
    `${visible.length} / ${library?.books.length ?? 0} 本书 · 相同内容合并展示`;
  books.replaceChildren();
  for (const book of visible) {
    const button = item(
      book.title,
      `${book.characters.toLocaleString()} 字符 · ${
        Math.max(1, Math.ceil(book.characters / pageSize))
      } 页${book.aliases.length ? ` · ${book.aliases.length + 1} 个路径` : ""}`,
      book.path,
    );
    button.title = [book.path, ...book.aliases].join("\n");
    button.classList.toggle("selected", readingBook?.id === book.id);
    button.addEventListener("click", () => void run(() => openBook(book, 1)));
    books.append(button);
  }
  if (!visible.length) {
    books.textContent = filter
      ? "没有符合筛选条件的书籍。"
      : "数据库中尚无缓存书籍。";
  }
}

function renderPage(): void {
  if (!currentPage || !readingBook) return;
  const page = currentPage;
  element("reader", HTMLElement).setAttribute(
    "aria-label",
    `${readingBook.title} 阅读区`,
  );
  article.setAttribute("aria-label", `${readingBook.title} 正文`);
  article.replaceChildren();
  const characters = Array.from(page.text);
  const ranges = selectedMatch?.contentId === readingBook.id
    ? selectedMatch.ranges.map((range) => ({
      start: Math.max(page.start, range.start),
      end: Math.min(page.end, range.end),
    })).filter((range) => range.start < range.end)
      .sort((a, b) => a.start - b.start)
    : [];
  const merged: { start: number; end: number }[] = [];
  for (const range of ranges) {
    const previous = merged.at(-1);
    if (previous && range.start <= previous.end) {
      previous.end = Math.max(previous.end, range.end);
    } else merged.push({ ...range });
  }
  let cursor = page.start;
  const text = (start: number, end: number) =>
    characters.slice(start - page.start, end - page.start).join("");
  function appendText(parent: HTMLElement, start: number, end: number): void {
    let cursor = start;
    for (const heading of page.headings) {
      const left = Math.max(start, heading.start);
      const right = Math.min(end, heading.end);
      if (left >= right) continue;
      parent.append(document.createTextNode(text(cursor, left)));
      const strong = document.createElement("strong");
      strong.textContent = text(left, right);
      parent.append(strong);
      cursor = right;
    }
    parent.append(document.createTextNode(text(cursor, end)));
  }
  for (const range of merged) {
    appendText(article, cursor, range.start);
    const mark = document.createElement("mark");
    appendText(mark, range.start, range.end);
    article.append(mark);
    cursor = range.end;
  }
  appendText(article, cursor, page.end);
  if (!page.text.length) article.textContent = "这本书的缓存内容为空。";
  pageNumber.disabled = false;
  pageNumber.value = String(page.page);
  pageNumber.max = String(page.pages);
  element("page-go", HTMLButtonElement).disabled = false;
  element("page-total", HTMLSpanElement).textContent = `/ ${page.pages} 页`;
  previous.disabled = page.page === 1;
  next.disabled = page.page === page.pages;
  element("page-info", HTMLParagraphElement).textContent = `${
    page.end ? page.start + 1 : 0
  }–${page.end} / ${readingBook.characters} 字`;
  readingArea.scrollTop = 0;
  article.querySelector("mark")?.scrollIntoView({ block: "center" });
}

async function openBook(
  book: Book,
  page: number,
  match?: SearchResult,
  anchor = (page - 1) * pageSize,
): Promise<void> {
  const request = ++navigationRequest;
  const size = pageSize;
  let response: BookPage;
  if (book.bytes <= CLIENT_BOOK_LIMIT) {
    if (cachedBook?.id !== book.id || cachedBook.sha256 !== book.sha256) {
      const loaded = await api.getBook(book.id);
      if (request !== navigationRequest) return;
      if (loaded.sha256 !== book.sha256) {
        throw new Error("书籍内容已更新，请刷新书库后重新打开。");
      }
      cachedBook = {
        id: book.id,
        sha256: book.sha256,
        prepared: prepareBook(loaded.text),
      };
    }
    response = slicePage(cachedBook.prepared, book.id, page, size);
  } else {
    cachedBook = undefined;
    response = await api.getPage(book.id, page, size);
  }
  if (request !== navigationRequest) return;
  if (size !== pageSize) {
    return await openBook(book, pageForOffset(anchor, pageSize), match, anchor);
  }
  const changedBook = readingBook?.id !== book.id;
  readingBook = book;
  currentPage = response;
  selectedMatch = match;
  if (changedBook) renderBooks();
  renderPage();
}

async function changePage(page: number): Promise<void> {
  if (readingBook) await openBook(readingBook, page, selectedMatch);
}

function measurePageSize(): number {
  const style = getComputedStyle(article);
  const context = document.createElement("canvas").getContext("2d");
  if (!context) throw new Error("Unable to measure the reading font.");
  context.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
  const sample = "天地玄黄宇宙洪荒日月盈昃辰宿列张";
  const characterWidth = context.measureText(sample).width / sample.length;
  return viewportPageSize(
    Math.max(
      0,
      article.clientWidth - parseFloat(style.paddingLeft) -
        parseFloat(style.paddingRight),
    ),
    Math.max(
      0,
      readingArea.clientHeight - parseFloat(style.paddingTop) -
        parseFloat(style.paddingBottom),
    ),
    characterWidth,
    parseFloat(style.lineHeight),
  );
}

async function resizePages(): Promise<void> {
  const size = manualPageSize ?? measurePageSize();
  pageSizeInput.value = String(size);
  autoPageSize.disabled = manualPageSize === undefined;
  if (size === pageSize) return;
  const page = currentPage;
  const anchor = page && selectedMatch &&
      selectedMatch.start >= page.start && selectedMatch.start < page.end
    ? selectedMatch.start
    : page?.start ?? 0;
  pageSize = size;
  renderBooks();
  renderResults();
  if (readingBook) {
    await openBook(
      readingBook,
      pageForOffset(anchor, size),
      selectedMatch,
      anchor,
    );
  }
}

function renderResults(): void {
  results.replaceChildren();
  for (const match of searchResults) {
    const score = match.score === undefined
      ? ""
      : ` · 相似度 ${match.score.toFixed(4)}`;
    const button = item(
      match.title,
      `第 ${
        pageForOffset(match.start, pageSize)
      } 页 · ${match.line}:${match.column}${score}`,
      match.excerpt,
    );
    button.title = match.path;
    button.addEventListener("click", () =>
      void run(async () => {
        const book = library?.books.find((book) => book.id === match.contentId);
        if (!book) throw new Error("书籍已变化，请刷新书库后重新搜索。");
        await openBook(
          book,
          pageForOffset(match.start, pageSize),
          match,
          match.start,
        );
      }));
    results.append(button);
  }
  if (lastSearch && !searchResults.length) {
    results.textContent = "没有找到匹配内容。";
  }
}

async function search(options: SearchOptions): Promise<void> {
  searchButton.disabled = true;
  resultsPrev.disabled = true;
  resultsNext.disabled = true;
  searchButton.textContent = "搜索中…";
  tab("results");
  try {
    const response = await api.search({ ...options, pageSize });
    lastSearch = { options: { ...options }, limit: response.limit };
    searchResults = response.results;
    renderResults();
    const first = response.total ? response.offset + 1 : 0;
    element("result-count", HTMLParagraphElement).textContent =
      `共 ${response.total} 处匹配 · 显示 ${first}–${
        response.offset + response.results.length
      }`;
    resultsPrev.disabled = options.offset === 0;
    resultsNext.disabled = response.offset + response.limit >= response.total;
  } catch (error) {
    searchResults = [];
    lastSearch = undefined;
    results.replaceChildren();
    element("result-count", HTMLParagraphElement).textContent =
      "搜索失败，请查看下方提示。";
    throw error;
  } finally {
    searchButton.disabled = false;
    searchButton.textContent = "搜索";
  }
}

async function loadLibrary(): Promise<void> {
  library = await api.getLibrary(pageSize);
  cachedBook = undefined;
  const database = element("database", HTMLParagraphElement);
  database.textContent = library.path;
  database.title = library.path;
  const selected = scope.value;
  scope.replaceChildren(new Option("全部书籍", ""));
  for (const book of library.books) {
    scope.append(new Option(book.title, String(book.id)));
  }
  scope.value = library.books.some((book) => String(book.id) === selected)
    ? selected
    : "";
  lastSearch = undefined;
  searchResults = [];
  results.replaceChildren();
  resultsPrev.disabled = true;
  resultsNext.disabled = true;
  element("result-count", HTMLParagraphElement).textContent =
    "输入内容，开始搜索。";
  if (
    readingBook && !library.books.some((book) => book.id === readingBook?.id)
  ) {
    navigationRequest++;
    readingBook = undefined;
    currentPage = undefined;
    selectedMatch = undefined;
    article.textContent = "书库内容已更新，请重新选择书籍。";
    previous.disabled = next.disabled = pageNumber.disabled = true;
    element("page-go", HTMLButtonElement).disabled = true;
    element("page-total", HTMLSpanElement).textContent = "/ — 页";
  }
  renderBooks();
  notice.textContent =
    "只读缓存书库 · 语义搜索使用已有向量，查询向量由本机 Ollama 生成。";
}

element("books-tab", HTMLButtonElement).onclick = () => tab("books");
element("results-tab", HTMLButtonElement).onclick = () => tab("results");
bookFilter.oninput = renderBooks;
element("refresh", HTMLButtonElement).onclick = () => void run(loadLibrary);
mode.onchange = () => {
  const semantic = mode.value === "semantic";
  element("semantic-options", HTMLDivElement).hidden = !semantic;
  element("window", HTMLInputElement).disabled = !semantic;
  element("top-k", HTMLInputElement).disabled = !semantic;
  element("search-hint", HTMLParagraphElement).textContent = semantic
    ? "使用当前模型与所选窗口的已有向量；缺失缓存时请先通过 CLI 建立索引。"
    : "空格表示 AND，组内 | 表示 OR；沿用 CLI 的邻近匹配规则。";
};
element("search-form", HTMLFormElement).onsubmit = (event) => {
  event.preventDefault();
  void run(() =>
    search({
      query: query.value,
      mode: mode.value === "semantic" ? "semantic" : "keyword",
      contentId: scope.value ? Number(scope.value) : undefined,
      window: Number(element("window", HTMLInputElement).value),
      topK: Number(element("top-k", HTMLInputElement).value),
      offset: 0,
    })
  );
};
resultsPrev.onclick = () => {
  const last = lastSearch;
  if (last) {
    void run(() =>
      search({
        ...last.options,
        offset: Math.max(0, last.options.offset - last.limit),
      })
    );
  }
};
resultsNext.onclick = () => {
  const last = lastSearch;
  if (last) {
    void run(() =>
      search({
        ...last.options,
        offset: last.options.offset + last.limit,
      })
    );
  }
};
previous.onclick = () => {
  const page = currentPage;
  if (page) void run(() => changePage(page.page - 1));
};
next.onclick = () => {
  const page = currentPage;
  if (page) void run(() => changePage(page.page + 1));
};
element("page-form", HTMLFormElement).onsubmit = (event) => {
  event.preventDefault();
  void run(() => changePage(Number(pageNumber.value)));
};
element("page-size-form", HTMLFormElement).onsubmit = (event) => {
  event.preventDefault();
  void run(async () => {
    const size = Number(pageSizeInput.value);
    positiveInteger(size, "每页字数");
    manualPageSize = size;
    await resizePages();
  });
};
autoPageSize.onclick = () => {
  manualPageSize = undefined;
  void run(resizePages);
};
document.addEventListener("keydown", (event) => {
  if (
    event.ctrlKey || event.altKey || event.metaKey || event.shiftKey ||
    (event.target instanceof HTMLElement &&
      event.target.closest(
        "input, textarea, select, [contenteditable]",
      ))
  ) return;
  if (["PageDown", "ArrowRight"].includes(event.key) && !next.disabled) {
    event.preventDefault();
    next.click();
  } else if (
    ["PageUp", "ArrowLeft"].includes(event.key) && !previous.disabled
  ) {
    event.preventDefault();
    previous.click();
  }
});

await run(async () => {
  await document.fonts.ready;
  pageSize = measurePageSize();
  pageSizeInput.value = String(pageSize);
  await loadLibrary();
});
let resizeTimer: ReturnType<typeof setTimeout>;
function scheduleResize(): void {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => void run(resizePages), 120);
}
new ResizeObserver(scheduleResize).observe(readingArea);
document.fonts.addEventListener("loadingdone", scheduleResize);
