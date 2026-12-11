import { createClient } from "@timepp/dui/client";
import { ViewportReader } from "./viewport.ts";
import { ReadingBackground, validateBackgroundImage } from "./background.ts";
import type {
  BackendAPI,
  Book,
  BookExcerpt,
  Library,
  LibraryBook,
  ReadingPosition,
  SearchDistribution,
  SearchOptions,
  SearchResult,
} from "./api.ts";
import {
  type AutoReadingSettings,
  BACKGROUND_GRADIENT_DIRECTIONS,
  BACKGROUND_POSITIONS,
  BACKGROUND_SIZES,
  type Chapter,
  chapterFocusIndex,
  chapterIndexAtOffset,
  CLIENT_BOOK_LIMIT,
  DEFAULT_AUTO_READING,
  DEFAULT_BACKGROUND_SETTINGS,
  formatPersonNames,
  groupChapters,
  offsetForProgress,
  parsePersonNames,
  personNameRanges,
  prepareBook,
  type PreparedBook,
  ReadingPacer,
  readingShortcut,
  resolveTheme,
  searchResultTarget,
  searchStart,
  sliceExcerpt,
  type Theme,
  validateAutoReadingSettings,
  validateTheme,
} from "./reader.ts";

const api = createClient<BackendAPI>();

document.body.innerHTML = `
  <aside class="sidebar">
    <header class="brand">
      <h1>lsearch <span>书库</span></h1>
      <button id="refresh" class="quiet" title="重新读取书库">刷新</button>
    </header>
    <p id="database" class="database">正在打开书库…</p>
    <form id="search-form" class="search-form" autocomplete="off">
      <div class="query-row">
        <input id="query" type="search" autocomplete="off" aria-label="搜索书中内容" required placeholder="关键词，或描述想寻找的情节">
        <button id="history-button" type="button" aria-haspopup="dialog" aria-controls="search-history">历史</button>
        <button id="search-button" class="primary" type="submit">搜索</button>
      </div>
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
      <p id="search-hint" class="hint" title="空格表示 AND，组内 | 表示 OR；沿用 CLI 的邻近匹配规则。">空格 AND · | OR · 邻近匹配</p>
    </form>
    <div class="tabs" role="tablist" aria-label="书库导航">
      <button id="books-tab" role="tab" aria-selected="true" aria-controls="books-panel">书籍</button>
      <button id="chapters-tab" role="tab" aria-selected="false" aria-controls="chapters-panel">章节</button>
      <button id="bookmarks-tab" role="tab" aria-selected="false" aria-controls="bookmarks-panel">书签</button>
      <button id="results-tab" role="tab" aria-selected="false" aria-controls="results-panel">搜索结果</button>
    </div>
    <section id="books-panel" class="list-panel" role="tabpanel" aria-labelledby="books-tab">
      <input id="book-filter" class="book-filter" type="search" aria-label="筛选书名或路径" placeholder="筛选书名或路径">
      <p id="book-count" class="hint"></p>
      <div id="books" class="items"></div>
    </section>
    <section id="chapters-panel" class="list-panel" role="tabpanel" aria-labelledby="chapters-tab" hidden>
      <p id="chapter-count" class="hint">当前书籍目录</p>
      <div id="chapters" class="items">请先打开一本书。</div>
    </section>
    <section id="results-panel" class="list-panel" role="tabpanel" aria-labelledby="results-tab" hidden>
      <p id="result-count" class="hint">输入内容，开始搜索。</p>
      <div id="results" class="items"></div>
      <div class="result-pager">
        <button id="result-previous" type="button" title="Shift+F3" disabled>上一处</button>
        <button id="result-next" type="button" title="F3" disabled>下一处</button>
      </div>
      <div class="result-pager">
        <button id="results-prev" disabled>上一组</button>
        <button id="results-next" disabled>下一组</button>
      </div>
    </section>
    <section id="bookmarks-panel" class="list-panel" role="tabpanel" aria-labelledby="bookmarks-tab" hidden>
      <p id="bookmark-count" class="hint"></p>
      <div id="bookmarks" class="items"></div>
    </section>
    <div id="notice" class="notice" role="status" aria-live="polite"></div>
  </aside>
  <main id="reader" class="reader" aria-label="书籍阅读区">
    <div class="reader-toolbar" role="group" aria-label="阅读工具栏">
      <button id="chapter-picker-button" type="button" title="选择章节（Alt+C）" aria-haspopup="dialog" aria-controls="chapter-picker" disabled>章节</button>
      <button id="auto-reading-toggle" type="button" title="Space" aria-pressed="false" disabled>开始自动阅读</button>
      <button id="edit-person-names" type="button" aria-haspopup="dialog" aria-controls="person-editor" disabled>编辑人名</button>
      <button id="reader-settings-button" type="button" aria-haspopup="dialog" aria-controls="reader-settings-dialog">阅读设置</button>
      <button id="theme-toggle" type="button" aria-pressed="false" disabled>夜间模式</button>
      <button id="shortcuts-button" type="button" title="?" aria-haspopup="dialog" aria-controls="shortcuts-dialog">快捷键</button>
    </div>
    <div id="reading-area" class="reading-area">
      <div id="reading-background" class="reading-background" aria-hidden="true">
        <div id="reading-background-image" class="reading-background-image" hidden></div>
      </div>
      <article id="page-text" class="page-text" aria-label="书籍正文" tabindex="-1">
        <div class="welcome"><span>书中有你想找的答案。</span><p>关键词检索 · 语义搜索 · 本地缓存阅读</p></div>
      </article>
    </div>
    <footer class="reader-footer">
      <button id="previous" disabled>← 上一页</button>
      <div class="progress-control">
        <label for="progress">进度</label>
        <div id="progress-track" class="progress-track">
          <canvas id="search-minimap" class="search-minimap" aria-hidden="true"></canvas>
          <input id="progress" type="range" min="0" max="100" step="0.1" value="0" disabled>
        </div>
        <form id="progress-form" class="progress-entry">
          <input id="progress-value" type="text" inputmode="decimal" pattern="(?:[0-9]+(?:[.][0-9]+)?|[.][0-9]+)" value="0.0" required aria-label="阅读百分比" title="输入 0–100 的百分比后按回车跳转（Ctrl+G）" disabled><span>%</span>
        </form>
      </div>
      <button id="next" disabled>下一页 →</button>
    </footer>
  </main>
  <dialog id="reader-settings-dialog" class="reader-dialog" aria-labelledby="reader-settings-title">
    <header>
      <h2 id="reader-settings-title">阅读设置</h2>
      <button id="reader-settings-close" type="button">关闭</button>
    </header>
    <div class="reader-settings-content">
      <label class="theme-setting">主题
        <select id="theme" disabled>
          <option value="light">浅色</option>
          <option value="dark">深色</option>
          <option value="system">跟随系统</option>
        </select>
      </label>
      <form id="reader-settings" class="dialog-form reader-settings" aria-label="阅读排版">
        <label>字体 <input id="reader-font" list="reader-fonts" value="QingYuan" required aria-label="正文字体"></label>
        <datalist id="reader-fonts">
          <option value="QingYuan"></option>
          <option value="Microsoft YaHei"></option>
          <option value="SimSun"></option>
          <option value="KaiTi"></option>
          <option value="FangSong"></option>
          <option value="Noto Serif SC"></option>
          <option value="Source Han Serif SC"></option>
        </datalist>
        <label>字号 <input id="reader-font-size" type="number" min="12" max="40" step="1" value="19" required aria-label="正文字号">px</label>
        <label><input id="reader-compact" type="checkbox">紧凑模式</label>
        <button type="submit">应用排版</button>
        <button id="background-button" type="button" aria-haspopup="dialog" aria-controls="background-dialog">阅读背景</button>
      </form>
      <form id="auto-reading-settings" class="dialog-form reader-settings auto-reading-settings" aria-label="自动阅读设置">
        <label>自动阅读
          <select id="auto-reading-mode" aria-label="自动阅读模式">
            <option value="page">翻页</option>
            <option value="scroll">滚动</option>
          </select>
        </label>
        <label>速度 <input id="auto-reading-speed" type="number" min="1" step="1" value="${DEFAULT_AUTO_READING.speed}" required aria-label="自动阅读速度">字/分钟</label>
        <button type="submit">应用并开始自动阅读</button>
      </form>
    </div>
  </dialog>
  <dialog id="chapter-picker" class="reader-dialog chapter-picker" aria-labelledby="chapter-picker-title" aria-describedby="chapter-picker-hint">
    <header>
      <h2 id="chapter-picker-title">选择章节</h2>
      <button id="chapter-picker-close" type="button">关闭</button>
    </header>
    <p id="chapter-picker-hint" class="hint">方向键移动焦点，Home / End 到首尾章节，Enter / Space 选择，Esc 取消。</p>
    <div id="chapter-choices" class="chapter-choices" role="group" aria-label="全部章节"></div>
    <div id="chapter-picker-error" class="notice" role="status" aria-live="polite"></div>
  </dialog>
  <dialog id="shortcuts-dialog" class="reader-dialog" aria-labelledby="shortcuts-title">
    <header>
      <h2 id="shortcuts-title">阅读快捷键</h2>
      <button id="shortcuts-close" type="button">关闭</button>
    </header>
    <dl class="shortcut-list">
      <dt>Ctrl+F</dt><dd>定位搜索框并选中搜索词</dd>
      <dt>Alt+C</dt><dd>选择章节</dd>
      <dt>Ctrl+G</dt><dd>输入百分比，回车跳转</dd>
      <dt>F3 / Shift+F3</dt><dd>下一个 / 上一个搜索结果</dd>
      <dt>Ctrl+← / Ctrl+→</dt><dd>上一章 / 下一章</dd>
      <dt>← / →、PageUp / PageDown</dt><dd>上一页 / 下一页</dd>
      <dt>↑ / ↓</dt><dd>上滚 / 下滚一行</dd>
      <dt>Space</dt><dd>开始 / 暂停自动阅读</dd>
      <dt>Ctrl+Home / Ctrl+End</dt><dd>书籍开头 / 末尾</dd>
      <dt>?</dt><dd>显示快捷键帮助</dd>
      <dt>Esc</dt><dd>关闭对话框；从搜索框或百分比输入框返回正文</dd>
    </dl>
    <p class="hint">输入控件保留编辑按键；Ctrl+F、Ctrl+G、Alt+C 和 F3 可直接使用。对话框打开时使用对话框内的按键。</p>
  </dialog>
  <dialog id="search-history" class="reader-dialog" aria-labelledby="history-title">
    <header>
      <h2 id="history-title">搜索历史</h2>
      <button id="history-close" type="button">关闭</button>
    </header>
    <div id="history-items" class="history-items"></div>
  </dialog>
  <dialog id="person-editor" class="reader-dialog" aria-labelledby="person-editor-title">
    <form id="person-names-form" class="dialog-form" autocomplete="off">
      <header>
        <h2 id="person-editor-title">编辑人名</h2>
        <button id="person-names-cancel" type="button">取消</button>
      </header>
      <label for="person-names">人物（空格分隔，同一人物的别名用 / 分隔）</label>
      <textarea id="person-names" rows="6" autocomplete="off" spellcheck="false" aria-describedby="person-names-hint" autofocus></textarea>
      <p id="person-names-hint" class="hint">例如：张三/三哥/张公子 李四。别名共用颜色；含空格的整组用双引号包裹。资料保存在书籍中，清空可取消全部标记。</p>
      <div id="person-names-error" class="notice" role="status" aria-live="polite"></div>
      <button class="primary" type="submit">保存</button>
    </form>
  </dialog>
  <dialog id="bookmark-editor" class="reader-dialog" aria-labelledby="bookmark-title">
    <form id="bookmark-form" class="dialog-form">
      <header>
        <h2 id="bookmark-title">保存书签</h2>
        <button id="bookmark-cancel" type="button">取消</button>
      </header>
      <blockquote id="bookmark-quote" class="bookmark-quote"></blockquote>
      <label for="bookmark-note">注释（可选）</label>
      <textarea id="bookmark-note" rows="4" autofocus></textarea>
      <div id="bookmark-error" class="notice" role="status" aria-live="polite"></div>
      <button class="primary" type="submit">保存</button>
    </form>
  </dialog>
  <dialog id="background-dialog" class="reader-dialog" aria-labelledby="background-title">
    <form id="background-form" class="dialog-form">
      <header>
        <h2 id="background-title">阅读背景</h2>
        <button id="background-close" type="button">关闭</button>
      </header>
      <label for="background-file">选择本地图片</label>
      <input id="background-file" type="file" accept="image/*">
      <label for="background-saved">已保存的背景</label>
      <div class="saved-background-controls">
        <button id="background-previous" type="button" aria-label="上一张背景">←</button>
        <select id="background-saved" aria-label="已保存的背景"><option value="">无图片</option></select>
        <button id="background-next" type="button" aria-label="下一张背景">→</button>
      </div>
      <img id="background-preview" class="background-preview" alt="当前背景预览" hidden>
      <label class="background-option">对齐点
        <select id="background-position">
          ${
  BACKGROUND_POSITIONS.map(({ value, label }) =>
    `<option value="${value}"${
      value === DEFAULT_BACKGROUND_SETTINGS.position ? " selected" : ""
    }>${label}</option>`
  ).join("")
}
        </select>
      </label>
      <label class="background-option">缩放策略
        <select id="background-size">
          ${
  BACKGROUND_SIZES.map(({ value, label }) =>
    `<option value="${value}"${
      value === DEFAULT_BACKGROUND_SETTINGS.size ? " selected" : ""
    }>${label}</option>`
  ).join("")
}
        </select>
      </label>
      <label><input id="background-tile" type="checkbox">平铺</label>
      <label class="background-option">模糊
        <input id="background-blur" type="range" min="0" max="20" step="1" value="${DEFAULT_BACKGROUND_SETTINGS.blur}">
        <output id="background-blur-value" for="background-blur">${DEFAULT_BACKGROUND_SETTINGS.blur} px</output>
      </label>
      <label class="background-option">柔化
        <input id="background-softness" type="range" min="0" max="100" step="1" value="${DEFAULT_BACKGROUND_SETTINGS.softness}">
        <output id="background-softness-value" for="background-softness">${DEFAULT_BACKGROUND_SETTINGS.softness}%</output>
      </label>
      <label><input id="background-gradient-enabled" type="checkbox">渐变色调</label>
      <label class="background-option">颜色
        <input id="background-gradient-color" type="color" value="${DEFAULT_BACKGROUND_SETTINGS.gradient.color}">
      </label>
      <label class="background-option">方向
        <select id="background-gradient-direction">
          ${
  BACKGROUND_GRADIENT_DIRECTIONS.map(({ value, label }) =>
    `<option value="${value}"${
      value === DEFAULT_BACKGROUND_SETTINGS.gradient.direction
        ? " selected"
        : ""
    }>${label}</option>`
  ).join("")
}
        </select>
      </label>
      <label class="background-option">强度
        <input id="background-gradient-opacity" type="range" min="0" max="100" step="1" value="${DEFAULT_BACKGROUND_SETTINGS.gradient.opacity}">
        <output id="background-gradient-opacity-value" for="background-gradient-opacity">${DEFAULT_BACKGROUND_SETTINGS.gradient.opacity}%</output>
      </label>
      <label class="background-option">渐变范围
        <input id="background-gradient-range" type="range" min="10" max="100" step="1" value="${DEFAULT_BACKGROUND_SETTINGS.gradient.range}">
        <output id="background-gradient-range-value" for="background-gradient-range">${DEFAULT_BACKGROUND_SETTINGS.gradient.range}%</output>
      </label>
      <p class="hint">图片复制到程序的 data/backgrounds，设置保存在 data/settings.json，重新打开后自动恢复。可从已保存的背景中切换，清除图片保留背景库。原始尺寸保持图片大小；完整显示等比缩放到整张图可见；铺满区域等比缩放到覆盖阅读区，超出部分裁剪。平铺从对齐点重复图片。柔化降低图片对比度；渐变范围越小，着色越集中。</p>
      <div id="background-error" class="notice" role="status" aria-live="polite"></div>
      <button id="background-clear" type="button">清除图片</button>
    </form>
  </dialog>
  <div id="selection-toolbar" class="selection-toolbar" role="toolbar" aria-label="选中文字操作" hidden>
    <button id="mark-person" type="button">标记人名</button>
    <button id="add-bookmark" type="button" aria-haspopup="dialog" aria-controls="bookmark-editor">加入书签</button>
  </div>
`;

function element<T extends HTMLElement>(id: string, type: new () => T): T {
  const value = document.getElementById(id);
  if (!(value instanceof type)) throw new Error(`Missing UI element: ${id}`);
  return value;
}

const books = element("books", HTMLDivElement);
const chapters = element("chapters", HTMLDivElement);
const chapterPicker = element("chapter-picker", HTMLDialogElement);
const chapterPickerButton = element("chapter-picker-button", HTMLButtonElement);
const chapterChoices = element("chapter-choices", HTMLDivElement);
const chapterPickerError = element("chapter-picker-error", HTMLDivElement);
const shortcutsDialog = element("shortcuts-dialog", HTMLDialogElement);
const readerSettingsDialog = element(
  "reader-settings-dialog",
  HTMLDialogElement,
);
const themeSelect = element("theme", HTMLSelectElement);
const themeToggle = element("theme-toggle", HTMLButtonElement);
const systemTheme = matchMedia("(prefers-color-scheme: dark)");
let theme: Theme = "light";
let readingChapters: readonly Chapter[] = [];
let activeChapter: HTMLButtonElement | undefined;
const results = element("results", HTMLDivElement);
const notice = element("notice", HTMLDivElement);
const query = element("query", HTMLInputElement);
const mode = element("mode", HTMLSelectElement);
const scope = element("scope", HTMLSelectElement);
const bookFilter = element("book-filter", HTMLInputElement);
const searchButton = element("search-button", HTMLButtonElement);
const historyDialog = element("search-history", HTMLDialogElement);
const historyItems = element("history-items", HTMLDivElement);
const personEditor = element("person-editor", HTMLDialogElement);
const personNamesInput = element("person-names", HTMLTextAreaElement);
const personNamesError = element("person-names-error", HTMLDivElement);
const editPersonNames = element("edit-person-names", HTMLButtonElement);
const bookmarkEditor = element("bookmark-editor", HTMLDialogElement);
const bookmarkNote = element("bookmark-note", HTMLTextAreaElement);
const bookmarkError = element("bookmark-error", HTMLDivElement);
let editingQuote: string | undefined;
const backgroundDialog = element("background-dialog", HTMLDialogElement);
const backgroundFile = element("background-file", HTMLInputElement);
const backgroundPosition = element("background-position", HTMLSelectElement);
const backgroundSize = element("background-size", HTMLSelectElement);
const backgroundTile = element("background-tile", HTMLInputElement);
const backgroundBlur = element("background-blur", HTMLInputElement);
const backgroundSoftness = element("background-softness", HTMLInputElement);
const backgroundGradientEnabled = element(
  "background-gradient-enabled",
  HTMLInputElement,
);
const backgroundGradientColor = element(
  "background-gradient-color",
  HTMLInputElement,
);
const backgroundGradientDirection = element(
  "background-gradient-direction",
  HTMLSelectElement,
);
const backgroundGradientOpacity = element(
  "background-gradient-opacity",
  HTMLInputElement,
);
const backgroundGradientRange = element(
  "background-gradient-range",
  HTMLInputElement,
);
const backgroundError = element("background-error", HTMLDivElement);
const backgroundClear = element("background-clear", HTMLButtonElement);
const backgroundSaved = element("background-saved", HTMLSelectElement);
const backgroundPrevious = element("background-previous", HTMLButtonElement);
const backgroundNext = element("background-next", HTMLButtonElement);
const backgroundPreview = element("background-preview", HTMLImageElement);
let savedBackgrounds: { id: string; name: string }[] = [];
let currentBackground: string | null = null;
const personNamesCache = new Map<number, { sha256: string; names: string[] }>();
let readerStateWrite: Promise<unknown> = Promise.resolve();
function saveReaderState<T>(action: () => Promise<T>): Promise<T> {
  const pending = readerStateWrite.then(action, action);
  readerStateWrite = pending;
  return pending;
}
const background = new ReadingBackground(
  element("reading-background", HTMLDivElement),
  element("reading-background-image", HTMLDivElement),
);
let editingBook: Book | undefined;
const previous = element("previous", HTMLButtonElement);
const next = element("next", HTMLButtonElement);
const progress = element("progress", HTMLInputElement);
const progressTrack = element("progress-track", HTMLDivElement);
const searchMinimap = element("search-minimap", HTMLCanvasElement);
const progressValue = element("progress-value", HTMLInputElement);
const progressForm = element("progress-form", HTMLFormElement);
const resultPrevious = element("result-previous", HTMLButtonElement);
const resultNext = element("result-next", HTMLButtonElement);
const resultsPrev = element("results-prev", HTMLButtonElement);
const resultsNext = element("results-next", HTMLButtonElement);
const article = element("page-text", HTMLElement);
const reader = new ViewportReader(article);
const autoReadingForm = element("auto-reading-settings", HTMLFormElement);
const autoReadingMode = element("auto-reading-mode", HTMLSelectElement);
const autoReadingSpeed = element("auto-reading-speed", HTMLInputElement);
const autoReadingToggle = element("auto-reading-toggle", HTMLButtonElement);
let autoReadingSettings: AutoReadingSettings = { ...DEFAULT_AUTO_READING };
let autoReadingRunning = false;
let autoReadingFrame: number | undefined;
let autoReadingGeneration = 0;
const autoReadingPacer = new ReadingPacer();
const selectionToolbar = element("selection-toolbar", HTMLDivElement);
let selectedText: { book: Book; text: string } | undefined;
let library: Library | undefined;
let readingBook: Book | undefined;
let currentPage: Pick<BookExcerpt, "start" | "end"> | undefined;
let previousStarts: number[] = [];
let selectedMatch: SearchResult | undefined;
let lastSearch:
  | { options: SearchOptions; limit: number; total: number }
  | undefined;
let selectedResultIndex = -1;
let resultNavigationRunning = false;
let navigationRequest = 0;
let progressTimer: ReturnType<typeof setTimeout>;
let searchResults: SearchResult[] = [];
let searchDistributions: SearchDistribution[] = [];
const readingPositions = new Map<string, number>();
let lastPositionBook: string | null = null;
let pendingReadingPosition: ReadingPosition | undefined;
let positionTimer: ReturnType<typeof setTimeout> | undefined;
let cachedBook:
  | { id: number; sha256: string; prepared: PreparedBook }
  | undefined;

async function run(
  action: () => void | Promise<void>,
  feedback: HTMLElement = notice,
): Promise<void> {
  feedback.textContent = "";
  feedback.classList.remove("error");
  feedback.setAttribute("role", "status");
  try {
    await action();
  } catch (error) {
    console.error(error);
    feedback.textContent = error instanceof Error
      ? error.message
      : String(error);
    feedback.classList.add("error");
    feedback.setAttribute("role", "alert");
  }
}

function flushReadingPosition(): void {
  clearTimeout(positionTimer);
  positionTimer = undefined;
  const position = pendingReadingPosition;
  pendingReadingPosition = undefined;
  if (!position) return;
  void saveReaderState(() => api.setReadingPosition(position)).catch(
    (error) => {
      if (
        !pendingReadingPosition && lastPositionBook === position.sha256 &&
        readingPositions.get(position.sha256) === position.offset
      ) pendingReadingPosition = position;
      return run(() => {
        throw error;
      });
    },
  );
}

function rememberReadingPosition(): void {
  if (!readingBook || !currentPage) return;
  const sha256 = readingBook.sha256;
  const offset = currentPage.start;
  if (readingPositions.get(sha256) === offset && lastPositionBook === sha256) {
    return;
  }
  if (pendingReadingPosition?.sha256 !== sha256) flushReadingPosition();
  readingPositions.set(sha256, offset);
  lastPositionBook = sha256;
  pendingReadingPosition = { sha256, offset };
  if (!autoReadingRunning) flushReadingPosition();
  else positionTimer ??= setTimeout(flushReadingPosition, 1000);
}

function renderSearchMinimap(): void {
  const distribution = searchDistributions.find((entry) =>
    entry.contentId === readingBook?.id && entry.sha256 === readingBook.sha256
  );
  const width = searchMinimap.clientWidth;
  const height = searchMinimap.clientHeight;
  searchMinimap.width = Math.round(width * devicePixelRatio);
  searchMinimap.height = Math.round(height * devicePixelRatio);
  progressTrack.title = distribution
    ? `本书 ${distribution.total} 处匹配 · 颜色越深，匹配越密集 · 拖动定位`
    : "按全文字符比例跳转";
  const context = searchMinimap.getContext("2d");
  if (!context) throw new Error("无法绘制搜索结果分布。");
  if (!distribution || !width || !height) return;
  context.scale(devicePixelRatio, devicePixelRatio);
  const color = getComputedStyle(document.documentElement).getPropertyValue(
    "--search-density",
  ).trim();
  const maximum = Math.max(...distribution.bins);
  for (const [index, count] of distribution.bins.entries()) {
    if (!count) continue;
    const density = Math.log1p(count) / Math.log1p(maximum);
    context.fillStyle = `rgba(${color}, ${0.35 + density * 0.6})`;
    context.fillRect(
      index / distribution.bins.length * width,
      0,
      Math.max(1, width / distribution.bins.length),
      height,
    );
  }
}

async function readPersonNames(book: Book, refresh = false): Promise<string[]> {
  const cached = personNamesCache.get(book.id);
  if (!refresh && cached?.sha256 === book.sha256) return cached.names;
  const stored = await api.getPersonNames(book.id);
  if (stored.sha256 !== book.sha256) {
    throw new Error("书籍内容已更新，请刷新书库。");
  }
  personNamesCache.set(book.id, stored);
  return stored.names;
}

async function editBookmark(quote: string): Promise<void> {
  const existing = (await api.getBookmarks()).find((bookmark) =>
    bookmark.quote === quote
  );
  editingQuote = quote;
  element("bookmark-quote", HTMLElement).textContent = quote;
  bookmarkNote.value = existing?.note ?? "";
  bookmarkError.textContent = "";
  bookmarkError.classList.remove("error");
  bookmarkError.setAttribute("role", "status");
  hideSelectionToolbar();
  bookmarkEditor.showModal();
  bookmarkNote.focus();
}

async function renderBookmarks(): Promise<void> {
  const bookmarks = await api.getBookmarks();
  const container = element("bookmarks", HTMLDivElement);
  element("bookmark-count", HTMLParagraphElement).textContent =
    `${bookmarks.length} 个书签 · 点击摘录在当前书库查找原文`;
  container.replaceChildren();
  for (const bookmark of bookmarks) {
    const card = document.createElement("div");
    card.className = "bookmark-card";
    const open = item(bookmark.quote, "查找原文", bookmark.note ?? "");
    open.onclick = () =>
      void run(() =>
        search({
          query: bookmark.quote,
          mode: "quote",
          window: 1,
          topK: 20,
          offset: 0,
        })
      );
    const actions = document.createElement("div");
    actions.className = "bookmark-actions";
    const edit = document.createElement("button");
    edit.textContent = "编辑注释";
    edit.onclick = () => void run(() => editBookmark(bookmark.quote));
    const remove = document.createElement("button");
    remove.textContent = "删除";
    remove.onclick = () =>
      void run(async () => {
        await api.deleteBookmark(bookmark.quote);
        await renderBookmarks();
      });
    actions.append(edit, remove);
    card.append(open, actions);
    container.append(card);
  }
  if (!bookmarks.length) {
    container.textContent = "在正文中选中文字，点击“加入书签”保存摘录。";
  }
}

function hideSelectionToolbar(): void {
  selectionToolbar.hidden = true;
  selectedText = undefined;
}

async function namesForExcerpt(book: Book, excerpt: BookExcerpt) {
  const names = await readPersonNames(book);
  if (!names.length) return [];
  const padding = names.flatMap((group) => group.split("/")).reduce(
    (length, name) => Math.max(length, Array.from(name).length),
    1,
  ) - 1;
  const start = Math.max(0, excerpt.start - padding);
  const end = Math.min(book.characters, excerpt.end + padding);
  let text: string;
  if (cachedBook?.id === book.id && cachedBook.sha256 === book.sha256) {
    const prepared = cachedBook.prepared;
    text = prepared.text.slice(prepared.offsets[start], prepared.offsets[end]);
  } else {
    const [before, after] = await Promise.all([
      start < excerpt.start
        ? api.getExcerpt(book.id, start, excerpt.start - start)
        : undefined,
      end > excerpt.end
        ? api.getExcerpt(book.id, excerpt.end, end - excerpt.end)
        : undefined,
    ]);
    if ([before, after].some((part) => part && part.sha256 !== book.sha256)) {
      throw new Error("书籍内容已更新，请刷新书库后重新打开。");
    }
    text = (before?.text ?? "") + excerpt.text + (after?.text ?? "");
  }
  return personNameRanges(text, names).map((range) => ({
    start: range.start + start,
    end: range.end + start,
    hue: range.hue,
  })).filter((range) => range.start < excerpt.end && range.end > excerpt.start);
}

function tab(name: "books" | "chapters" | "bookmarks" | "results"): void {
  for (const value of ["books", "chapters", "bookmarks", "results"]) {
    element(`${value}-panel`, HTMLElement).hidden = value !== name;
    element(`${value}-tab`, HTMLButtonElement).setAttribute(
      "aria-selected",
      String(value === name),
    );
  }
  if (name === "chapters") syncCurrentChapter(true);
}

function syncCurrentChapter(reveal = false): void {
  const index = currentPage
    ? chapterIndexAtOffset(readingChapters, currentPage.start)
    : -1;
  const child = index >= 0 ? chapters.children.item(index) : null;
  const selected = child instanceof HTMLButtonElement ? child : undefined;
  if (activeChapter !== selected) {
    activeChapter?.classList.remove("selected");
    activeChapter?.removeAttribute("aria-current");
    activeChapter = selected;
    activeChapter?.classList.add("selected");
    activeChapter?.setAttribute("aria-current", "location");
    reveal = true;
  }
  if (
    reveal && !element("chapters-panel", HTMLElement).hidden
  ) activeChapter?.scrollIntoView({ block: "nearest" });
}

function renderChapters(): void {
  chapterPickerButton.disabled = !readingChapters.length;
  chapters.replaceChildren();
  activeChapter = undefined;
  element("chapter-count", HTMLParagraphElement).textContent = readingBook
    ? `${readingBook.title} · ${readingChapters.length} 个章节`
    : "当前书籍目录";
  if (!readingBook || !readingChapters.length) {
    chapters.textContent = readingBook
      ? "当前书籍未识别到章节。"
      : "请先打开一本书。";
    return;
  }
  const book = readingBook;
  const baseLevel = readingChapters.reduce(
    (level, chapter) => Math.min(level, chapter.level),
    6,
  );
  const fragment = document.createDocumentFragment();
  for (const chapter of readingChapters) {
    const button = document.createElement("button");
    button.className = "list-item chapter-item";
    button.textContent = chapter.title;
    button.style.paddingInlineStart = `${
      12 + (chapter.level - baseLevel) * 16
    }px`;
    button.onclick = () => void run(() => openBook(book, chapter.start));
    fragment.append(button);
  }
  chapters.append(fragment);
}

function modalOpen(): boolean {
  return document.querySelector("dialog[open]") !== null;
}

function focusReading(): void {
  article.focus({ preventScroll: true });
}

function openChapterPicker(): void {
  if (!readingBook) throw new Error("请先打开一本书。");
  if (!readingChapters.length) throw new Error("当前书籍未识别到章节。");
  pauseAutoReading();
  hideSelectionToolbar();
  const book = readingBook;
  const groups = groupChapters(readingChapters);
  const visibleChapters = groups.flat();
  const current = chapterIndexAtOffset(
    visibleChapters,
    currentPage?.start ?? 0,
  );
  chapterChoices.replaceChildren();
  chapterPickerError.textContent = "";
  element("chapter-picker-title", HTMLHeadingElement).textContent =
    `${book.title} · 选择章节`;
  let index = 0;
  for (const [groupIndex, group] of groups.entries()) {
    const region = document.createElement("section");
    region.className = "chapter-group";
    region.setAttribute("aria-label", group[0].title);
    region.style.setProperty(
      "--chapter-group-hue",
      String(groupIndex * 137.508 % 360),
    );
    const children = document.createElement("div");
    children.className = "chapter-group-items";
    for (const [position, chapter] of group.entries()) {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = chapter.title;
      button.tabIndex = index === Math.max(0, current) ? 0 : -1;
      if (index === current) {
        button.classList.add("selected");
        button.setAttribute("aria-current", "location");
      }
      if (position === 0) {
        button.classList.add("chapter-group-title");
        region.append(button);
      } else {
        button.style.paddingInlineStart = `${
          10 + Math.max(0, chapter.level - group[0].level - 1) * 14
        }px`;
        if (group[position + 1]?.level > chapter.level) {
          button.classList.add("chapter-parent");
        }
        children.append(button);
      }
      button.onclick = () =>
        void run(async () => {
          await openBook(book, chapter.start);
          if (readingBook?.id === book.id) {
            chapterPicker.close();
            focusReading();
          }
        }, chapterPickerError);
      index++;
    }
    if (children.childElementCount) {
      region.classList.add("has-children");
      region.append(children);
    }
    chapterChoices.append(region);
  }
  chapterPicker.showModal();
  const focused = chapterChoices.querySelector<HTMLButtonElement>(
    '[tabindex="0"]',
  );
  focused?.focus();
  focused?.scrollIntoView({ block: "nearest" });
}

chapterChoices.onkeydown = (event) => {
  if (
    event.isComposing || event.altKey || event.ctrlKey || event.metaKey ||
    event.shiftKey ||
    !["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"]
      .includes(event.key)
  ) return;
  const buttons = Array.from(chapterChoices.querySelectorAll("button"));
  const index = buttons.findIndex((button) => button === event.target);
  if (index < 0) return;
  event.preventDefault();
  const target = chapterFocusIndex(
    buttons.map((button) => button.getBoundingClientRect()),
    index,
    event.key,
  );
  buttons[index].tabIndex = -1;
  buttons[target].tabIndex = 0;
  buttons[target].focus();
  buttons[target].scrollIntoView({ block: "nearest" });
};
chapterPickerButton.onclick = () => void run(openChapterPicker);
element("chapter-picker-close", HTMLButtonElement).onclick = () =>
  chapterPicker.close();
element("shortcuts-button", HTMLButtonElement).onclick = () => {
  pauseAutoReading();
  hideSelectionToolbar();
  shortcutsDialog.showModal();
};
element("shortcuts-close", HTMLButtonElement).onclick = () =>
  shortcutsDialog.close();
function openReaderSettings(): void {
  pauseAutoReading();
  hideSelectionToolbar();
  readerSettingsDialog.showModal();
}
element("reader-settings-button", HTMLButtonElement).onclick =
  openReaderSettings;
element("reader-settings-close", HTMLButtonElement).onclick = () =>
  readerSettingsDialog.close();

async function changeChapter(direction: -1 | 1): Promise<void> {
  if (!readingBook || !currentPage) throw new Error("请先打开一本书。");
  if (!readingChapters.length) throw new Error("当前书籍未识别到章节。");
  const index = chapterIndexAtOffset(readingChapters, currentPage.start) +
    direction;
  const chapter = readingChapters[index];
  if (!chapter) {
    notice.textContent = direction === -1 ? "已到第一章。" : "已到最后一章。";
    return;
  }
  await openBook(readingBook, chapter.start);
  focusReading();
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
    `${visible.length} / ${library?.books.length ?? 0} 本书 · ${
      library?.lazyDirectory ? "按需读取" : "相同内容合并展示"
    }`;
  books.replaceChildren();
  for (const book of visible) {
    const button = item(
      book.title,
      `${
        book.characters === undefined
          ? "点击加载"
          : `${book.characters.toLocaleString()} 字符`
      }${book.aliases.length ? ` · ${book.aliases.length + 1} 个路径` : ""}`,
      book.path,
    );
    button.title = [book.path, ...book.aliases].join("\n");
    button.classList.toggle("selected", readingBook?.id === book.id);
    button.addEventListener("click", () => void run(() => openBook(book)));
    books.append(button);
  }
  if (!visible.length) {
    books.textContent = filter
      ? "没有符合筛选条件的书籍。"
      : "书库中尚无可阅读书籍。";
  }
}

function renderPageControls(): void {
  if (!currentPage || !readingBook) return;
  editPersonNames.disabled = false;
  autoReadingToggle.disabled = readingBook.characters === 0;
  const page = currentPage;
  progress.disabled = false;
  progressValue.disabled = false;
  progress.value =
    (readingBook.characters
      ? page.end === readingBook.characters
        ? 100
        : page.start / readingBook.characters * 100
      : 0).toFixed(1);
  if (document.activeElement !== progressValue) {
    progressValue.value = progress.value;
  }
  progress.setAttribute("aria-valuetext", `${progress.value}%`);
  progressTrack.style.setProperty("--reader-progress", `${progress.value}%`);
  previous.disabled = page.start === 0;
  next.disabled = page.end === readingBook.characters;
  rememberReadingPosition();
}

async function navigate(
  book: Book,
  offset: number,
  match?: SearchResult,
  backwards = false,
  scrollShift?: number,
  lineDirection?: -1 | 1,
): Promise<boolean> {
  clearTimeout(progressTimer);
  hideSelectionToolbar();
  const request = ++navigationRequest;
  const changedBook = readingBook?.id !== book.id ||
    readingBook.sha256 !== book.sha256;
  const capacity = reader.capacity();
  backwards = backwards ||
    (lineDirection === undefined && offset === book.characters && offset > 0);
  const start = lineDirection === -1
    ? Math.max(0, offset - Math.floor(capacity / 2))
    : backwards
    ? Math.max(0, offset - capacity)
    : offset;
  const length = backwards ? Math.max(1, offset - start) : capacity;
  let response: BookExcerpt;
  let bookChapters = readingChapters;
  if (book.bytes <= CLIENT_BOOK_LIMIT) {
    if (cachedBook?.id !== book.id || cachedBook.sha256 !== book.sha256) {
      const loaded = await api.getBook(book.id);
      if (request !== navigationRequest) return false;
      if (loaded.sha256 !== book.sha256) {
        throw new Error("书籍内容已更新，请刷新书库后重新打开。");
      }
      cachedBook = {
        id: book.id,
        sha256: book.sha256,
        prepared: prepareBook(loaded.text),
      };
    }
    response = {
      ...sliceExcerpt(cachedBook.prepared, book.id, start, length),
      sha256: cachedBook.sha256,
    };
    bookChapters = cachedBook.prepared.chapters;
  } else {
    cachedBook = undefined;
    const [excerpt, contents] = await Promise.all([
      api.getExcerpt(book.id, start, length),
      changedBook ? api.getChapters(book.id) : undefined,
    ]);
    response = excerpt;
    if (request !== navigationRequest) return false;
    if (contents) {
      if (contents.sha256 !== book.sha256) {
        throw new Error("书籍内容已更新，请刷新书库后重新打开。");
      }
      bookChapters = contents.chapters;
    }
  }
  if (request !== navigationRequest) return false;
  if (response.sha256 !== book.sha256) {
    throw new Error("书籍内容已更新，请刷新书库后重新打开。");
  }
  const people = await namesForExcerpt(book, response);
  if (request !== navigationRequest) return false;
  currentPage = reader.show(
    response,
    match?.ranges ?? [],
    backwards,
    people,
    scrollShift === undefined && lineDirection === undefined ? undefined : {
      shift: scrollShift ?? 0,
      hasMore: response.end < book.characters,
      line: lineDirection === undefined ? undefined : {
        anchor: offset,
        direction: lineDirection,
      },
    },
  );
  readingBook = book;
  readingChapters = bookChapters;
  selectedMatch = match;
  element("reader", HTMLElement).setAttribute(
    "aria-label",
    `${book.title} 阅读区`,
  );
  article.setAttribute("aria-label", `${book.title} 正文`);
  renderPageControls();
  if (changedBook) {
    renderBooks();
    renderChapters();
    renderSearchMinimap();
  }
  syncCurrentChapter();
  return true;
}

async function openBook(
  entry: LibraryBook,
  offset?: number,
  match?: SearchResult,
): Promise<void> {
  pauseAutoReading();
  const request = ++navigationRequest;
  const book = await api.getBookMetadata(entry.id);
  if (request !== navigationRequest) return;
  Object.assign(entry, book);
  if (
    await navigate(
      book,
      offset ?? readingPositions.get(book.sha256) ?? 0,
      match,
    )
  ) previousStarts = [];
}

async function changePage(
  backwards: boolean,
  automatic = false,
): Promise<void> {
  if (!automatic) pauseAutoReading();
  const page = currentPage;
  const book = readingBook;
  if (!page || !book) return;
  if (backwards) {
    const previous = previousStarts.at(-1);
    if (
      await navigate(
        book,
        previous ?? page.start,
        selectedMatch,
        previous === undefined,
      )
    ) {
      previousStarts.pop();
    }
  } else if (await navigate(book, page.end, selectedMatch)) {
    previousStarts.push(page.start);
  }
}

async function resizePages(): Promise<void> {
  pauseAutoReading();
  if (readingBook && currentPage) {
    if (await navigate(readingBook, currentPage.start, selectedMatch)) {
      previousStarts = [];
    }
  }
}

async function scrollLine(direction: -1 | 1): Promise<void> {
  pauseAutoReading();
  const page = currentPage;
  const book = readingBook;
  if (!page || !book || !book.characters) return;
  if (
    await navigate(book, page.start, selectedMatch, false, undefined, direction)
  ) previousStarts = [];
}

function pauseAutoReading(): void {
  if (autoReadingRunning) ++navigationRequest;
  autoReadingRunning = false;
  ++autoReadingGeneration;
  if (autoReadingFrame !== undefined) cancelAnimationFrame(autoReadingFrame);
  autoReadingFrame = undefined;
  autoReadingPacer.reset();
  autoReadingToggle.textContent = "开始自动阅读";
  autoReadingToggle.setAttribute("aria-pressed", "false");
  flushReadingPosition();
}

function scheduleAutoReading(generation: number): void {
  autoReadingFrame = requestAnimationFrame((timestamp) => {
    autoReadingFrame = undefined;
    void advanceAutoReading(timestamp, generation).catch((error) => {
      if (generation === autoReadingGeneration) pauseAutoReading();
      void run(() => {
        throw error;
      });
    });
  });
}

async function advanceAutoReading(
  timestamp: number,
  generation: number,
): Promise<void> {
  if (!autoReadingRunning || generation !== autoReadingGeneration) return;
  const book = readingBook;
  const page = currentPage;
  if (!book || !page) {
    pauseAutoReading();
    return;
  }
  const { characters, elapsed, pageFinished } = autoReadingPacer.advance(
    timestamp,
    autoReadingSettings.speed,
  );
  let done = false;
  if (autoReadingSettings.mode === "page") {
    if (pageFinished) {
      done = page.end === book.characters;
      if (!done) {
        await changePage(false, true);
        if (!autoReadingRunning || generation !== autoReadingGeneration) return;
        autoReadingPacer.reset(reader.readingLength);
      }
    }
  } else {
    const update = reader.scroll(characters, elapsed);
    if (update.page.start !== page.start || update.page.end !== page.end) {
      currentPage = update.page;
      previousStarts = [];
      renderPageControls();
      syncCurrentChapter();
    }
    done = update.done;
    if (update.refill) {
      await navigate(
        book,
        update.refill.start,
        selectedMatch,
        false,
        update.refill.shift,
      );
      if (!autoReadingRunning || generation !== autoReadingGeneration) return;
      autoReadingPacer.reset();
    }
  }
  if (!autoReadingRunning || generation !== autoReadingGeneration) return;
  if (done) {
    pauseAutoReading();
    notice.textContent = "已阅读到末尾。";
  } else {
    scheduleAutoReading(generation);
  }
}

async function startAutoReading(): Promise<void> {
  const book = readingBook;
  const page = currentPage;
  if (!book || !page || !book.characters) {
    throw new Error("请先打开一本有正文的书籍。");
  }
  pauseAutoReading();
  hideSelectionToolbar();
  document.getSelection()?.removeAllRanges();
  autoReadingRunning = true;
  const generation = autoReadingGeneration;
  autoReadingToggle.textContent = "暂停自动阅读";
  autoReadingToggle.setAttribute("aria-pressed", "true");
  try {
    const needsRender = autoReadingSettings.mode !== "scroll" ||
      !reader.scrolling;
    if (
      needsRender &&
      !await navigate(
        book,
        page.start,
        selectedMatch,
        false,
        autoReadingSettings.mode === "scroll" ? 0 : undefined,
      )
    ) return;
    if (generation !== autoReadingGeneration) return;
    previousStarts = [];
    autoReadingPacer.reset(reader.readingLength);
    scheduleAutoReading(generation);
  } catch (error) {
    if (generation === autoReadingGeneration) pauseAutoReading();
    throw error;
  }
}

async function applyAutoReadingSettings(): Promise<void> {
  if (!autoReadingForm.checkValidity()) {
    openReaderSettings();
    autoReadingForm.reportValidity();
    return;
  }
  const settings = validateAutoReadingSettings({
    mode: autoReadingMode.value,
    speed: autoReadingSpeed.valueAsNumber,
  });
  await saveReaderState(() => api.setAutoReading(settings));
  const modeChanged = autoReadingSettings.mode !== settings.mode;
  autoReadingSettings = settings;
  if (modeChanged) await resizePages();
}

autoReadingForm.onchange = () => void run(applyAutoReadingSettings);
autoReadingToggle.onclick = () => {
  void run(async () => {
    if (autoReadingRunning) {
      pauseAutoReading();
    } else {
      if (!autoReadingForm.reportValidity()) return;
      await applyAutoReadingSettings();
      await startAutoReading();
    }
  });
};
autoReadingForm.onsubmit = (event) => {
  event.preventDefault();
  readerSettingsDialog.close();
  autoReadingToggle.click();
};
function pauseOnInteraction(event: Event): void {
  if (
    autoReadingRunning && event.target instanceof Node &&
    !autoReadingForm.contains(event.target) &&
    !autoReadingToggle.contains(event.target)
  ) pauseAutoReading();
}
document.addEventListener("pointerdown", pauseOnInteraction, true);
document.addEventListener("click", pauseOnInteraction, true);
document.addEventListener("wheel", () => {
  if (autoReadingRunning) pauseAutoReading();
}, { passive: true });
document.addEventListener("visibilitychange", () => {
  if (document.hidden) pauseAutoReading();
});
globalThis.addEventListener("pagehide", flushReadingPosition);

async function openSearchResult(match: SearchResult): Promise<void> {
  const book = library?.books.find((book) => book.id === match.contentId);
  if (!book) throw new Error("书籍已变化，请刷新书库后重新搜索。");
  await openBook(book, searchStart(match.start), match);
  if (selectedMatch === match) {
    selectedResultIndex = searchResults.indexOf(match);
    syncSearchResultControls();
  }
}

function syncSearchResultControls(): void {
  const busy = searchButton.disabled || resultNavigationRunning;
  resultPrevious.disabled = busy || !lastSearch?.total;
  resultNext.disabled = busy || !lastSearch?.total;
  for (const [index, child] of Array.from(results.children).entries()) {
    child.classList.toggle("selected", index === selectedResultIndex);
    if (index === selectedResultIndex) {
      child.setAttribute("aria-current", "location");
    } else child.removeAttribute("aria-current");
  }
}

async function changeSearchResult(direction: -1 | 1): Promise<void> {
  if (resultNavigationRunning || searchButton.disabled) return;
  const last = lastSearch;
  if (!last?.total) {
    notice.textContent = "请先搜索并获得匹配结果。";
    return;
  }
  const target = searchResultTarget({
    offset: last.options.offset,
    limit: last.limit,
    total: last.total,
    index: selectedResultIndex,
  }, direction);
  if (!target) {
    notice.textContent = direction === -1
      ? "已到第一个搜索结果。"
      : "已到最后一个搜索结果。";
    return;
  }
  resultNavigationRunning = true;
  syncSearchResultControls();
  try {
    if (target.offset !== last.options.offset) {
      await search({ ...last.options, offset: target.offset });
    }
    const match = searchResults[target.index];
    if (!match) throw new Error("搜索结果已变化，请重新搜索。");
    await openSearchResult(match);
    tab("results");
    results.children.item(target.index)?.scrollIntoView({ block: "nearest" });
    notice.textContent = `第 ${
      target.offset + target.index + 1
    } / ${last.total} 个搜索结果。`;
    focusReading();
  } finally {
    resultNavigationRunning = false;
    syncSearchResultControls();
  }
}

function renderResults(): void {
  const fragment = document.createDocumentFragment();
  for (const match of searchResults) {
    const book = library?.books.find((book) => book.id === match.contentId);
    const progressLabel = book?.characters
      ? `${(match.start / book.characters * 100).toFixed(1)}% · `
      : "";
    const score = match.score === undefined
      ? ""
      : ` · 得分 ${match.score.toFixed(4)}`;
    const button = item(
      match.title,
      `${progressLabel}${match.line}:${match.column}${score}`,
      match.excerpt,
    );
    button.title = match.path;
    button.addEventListener(
      "click",
      () => void run(() => openSearchResult(match)),
    );
    fragment.append(button);
  }
  results.replaceChildren(fragment);
  if (lastSearch && !searchResults.length) {
    results.textContent = "没有找到匹配内容。";
  }
}

async function search(options: SearchOptions): Promise<void> {
  const started = performance.now();
  searchButton.disabled = true;
  syncSearchResultControls();
  if (options.mode !== "quote") {
    resultsPrev.disabled = true;
    resultsNext.disabled = true;
    tab("results");
  }
  searchButton.textContent = "搜索中…";
  searchDistributions = [];
  renderSearchMinimap();
  try {
    if (!options.query.trim()) throw new Error("请输入搜索内容。");
    await api.addSearchHistory(options.query);
    const response = await api.search(options, (message) => {
      const accepted = globalThis.confirm(`语义搜索环境准备\n\n${message}`);
      if (accepted) {
        searchButton.textContent = "准备环境中…";
        element("result-count", HTMLParagraphElement).textContent =
          "正在准备 Ollama 和 Qwen，首次安装或下载可能需要数分钟，请留意系统安装提示。";
      }
      return Promise.resolve(accepted);
    });
    const received = performance.now();
    const openSingleQuote = options.mode === "quote" &&
      options.offset === 0 && response.total === 1;
    if (!openSingleQuote) tab("results");
    lastSearch = {
      options: { ...options, offset: response.offset },
      limit: response.limit,
      total: response.total,
    };
    selectedResultIndex = -1;
    searchResults = response.results;
    searchDistributions = response.distributions;
    renderSearchMinimap();
    renderResults();
    const first = response.total ? response.offset + 1 : 0;
    const count = element("result-count", HTMLParagraphElement);
    count.textContent = `共 ${response.total} 处匹配 · 显示 ${first}–${
      response.offset + response.results.length
    } · ${((performance.now() - started) / 1000).toFixed(2)} 秒`;
    const { indexMs, searchMs, summaryMs } = response.timings;
    const transportMs = Math.max(
      0,
      received - started - indexMs - searchMs - summaryMs,
    );
    const renderMs = performance.now() - received;
    count.title = `开库 ${indexMs.toFixed(0)} ms · 检索 ${
      searchMs.toFixed(0)
    } ms · 摘要 ${summaryMs.toFixed(0)} ms · 通信及调度 ${
      transportMs.toFixed(0)
    } ms · 结果 DOM 构建 ${renderMs.toFixed(0)} ms`;
    console.info("搜索耗时（毫秒）", {
      ...response.timings,
      transportMs,
      renderMs,
    });
    resultsPrev.disabled = options.offset === 0;
    resultsNext.disabled = response.offset + response.limit >= response.total;
    if (openSingleQuote) await openSearchResult(response.results[0]);
  } catch (error) {
    searchResults = [];
    searchDistributions = [];
    renderSearchMinimap();
    lastSearch = undefined;
    resultsPrev.disabled = true;
    resultsNext.disabled = true;
    results.replaceChildren();
    element("result-count", HTMLParagraphElement).textContent =
      "搜索失败，请查看下方提示。";
    element("result-count", HTMLParagraphElement).title = "";
    throw error;
  } finally {
    searchButton.disabled = false;
    searchButton.textContent = "搜索";
    syncSearchResultControls();
  }
}

async function loadLibrary(): Promise<void> {
  pauseAutoReading();
  personNamesCache.clear();
  library = await api.getLibrary();
  if (
    cachedBook &&
    !library.books.some((book) =>
      book.id === cachedBook?.id &&
      (book.sha256 === undefined || book.sha256 === cachedBook.sha256)
    )
  ) cachedBook = undefined;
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
  selectedResultIndex = -1;
  searchResults = [];
  searchDistributions = [];
  renderSearchMinimap();
  results.replaceChildren();
  resultsPrev.disabled = true;
  resultsNext.disabled = true;
  syncSearchResultControls();
  element("result-count", HTMLParagraphElement).textContent =
    "输入内容，开始搜索。";
  element("result-count", HTMLParagraphElement).title = "";
  if (
    readingBook &&
    !library.books.some((book) =>
      book.id === readingBook?.id &&
      (book.sha256 === undefined || book.sha256 === readingBook.sha256)
    )
  ) {
    hideSelectionToolbar();
    navigationRequest++;
    readingBook = undefined;
    readingChapters = [];
    renderChapters();
    currentPage = undefined;
    selectedMatch = undefined;
    previousStarts = [];
    article.textContent = "书库内容已更新，请重新选择书籍。";
    previous.disabled =
      next.disabled =
      progress.disabled =
      progressValue.disabled =
      editPersonNames.disabled =
      autoReadingToggle.disabled =
        true;
    personEditor.close();
    chapterPicker.close();
    progress.value = "0";
    progressValue.value = "0.0";
    progress.setAttribute("aria-valuetext", "0.0%");
    progressTrack.style.setProperty("--reader-progress", "0%");
  }
  renderBooks();
  notice.textContent =
    "本地书库 · 人物资料随书保存，阅读设置保存在程序 data 目录。";
}

element("books-tab", HTMLButtonElement).onclick = () => tab("books");
element("chapters-tab", HTMLButtonElement).onclick = () => tab("chapters");
element("results-tab", HTMLButtonElement).onclick = () => tab("results");
element("bookmarks-tab", HTMLButtonElement).onclick = () =>
  void run(async () => {
    tab("bookmarks");
    await renderBookmarks();
  });
bookFilter.oninput = renderBooks;
element("refresh", HTMLButtonElement).onclick = () => void run(loadLibrary);
document.addEventListener("selectionchange", () => {
  const selection = reader.selection();
  if (selection && autoReadingRunning) pauseAutoReading();
  if (
    !readingBook || !selection || modalOpen()
  ) {
    hideSelectionToolbar();
    return;
  }
  selectedText = { book: readingBook, text: selection.text };
  element("mark-person", HTMLButtonElement).hidden = /[\r\n\u2028\u2029]/u.test(
    selection.text,
  );
  selectionToolbar.hidden = false;
  const rect = selection.rect;
  const width = selectionToolbar.offsetWidth;
  const height = selectionToolbar.offsetHeight;
  selectionToolbar.style.left = `${
    Math.max(
      8,
      Math.min(rect.left + rect.width / 2 - width / 2, innerWidth - width - 8),
    )
  }px`;
  const top = rect.top - height - 8;
  selectionToolbar.style.top = `${
    Math.max(
      8,
      Math.min(top >= 8 ? top : rect.bottom + 8, innerHeight - height - 8),
    )
  }px`;
});
document.addEventListener("pointerdown", (event) => {
  if (
    event.target instanceof Node &&
    !article.contains(event.target) && !selectionToolbar.contains(event.target)
  ) hideSelectionToolbar();
});
selectionToolbar.onpointerdown = (event) => event.preventDefault();
element("mark-person", HTMLButtonElement).onclick = () =>
  void run(async () => {
    const selected = selectedText;
    if (!selected || selected.book.sha256 !== readingBook?.sha256) {
      throw new Error("请先在当前书籍正文中选择人名。");
    }
    const names = await readPersonNames(selected.book, true);
    if (!names.some((group) => group.split("/").includes(selected.text))) {
      const saved = await api.setPersonNames(
        selected.book.id,
        selected.book.sha256,
        [...names, selected.text],
      );
      personNamesCache.set(selected.book.id, {
        sha256: selected.book.sha256,
        names: saved,
      });
    }
    hideSelectionToolbar();
    document.getSelection()?.removeAllRanges();
    await resizePages();
  });
globalThis.addEventListener("resize", hideSelectionToolbar);
document.addEventListener("scroll", hideSelectionToolbar, true);
element("add-bookmark", HTMLButtonElement).onclick = () =>
  void run(async () => {
    if (!selectedText) throw new Error("请先在正文中选择书签摘录。");
    await editBookmark(selectedText.text);
  });
element("bookmark-cancel", HTMLButtonElement).onclick = () =>
  bookmarkEditor.close();
bookmarkEditor.onclose = () => editingQuote = undefined;
element("bookmark-form", HTMLFormElement).onsubmit = (event) => {
  event.preventDefault();
  void run(async () => {
    if (!editingQuote) throw new Error("请重新选择书签摘录。");
    const note = bookmarkNote.value.trim();
    await api.putBookmark({ quote: editingQuote, ...(note ? { note } : {}) });
    await renderBookmarks();
    bookmarkEditor.close();
    document.getSelection()?.removeAllRanges();
    tab("bookmarks");
    notice.textContent = "书签已保存。";
  }, bookmarkError);
};
editPersonNames.onclick = () =>
  void run(async () => {
    pauseAutoReading();
    if (!readingBook) throw new Error("请先打开一本书。");
    const book = readingBook;
    const names = await readPersonNames(book, true);
    if (readingBook?.id !== book.id) {
      throw new Error("书籍已切换，请重新编辑人名。");
    }
    editingBook = readingBook;
    personNamesInput.value = formatPersonNames(names);
    personNamesError.textContent = "";
    personNamesError.classList.remove("error");
    personNamesError.setAttribute("role", "status");
    hideSelectionToolbar();
    personEditor.showModal();
    personNamesInput.focus();
  });
element("person-names-cancel", HTMLButtonElement).onclick = () =>
  personEditor.close();
personEditor.onclose = () => editingBook = undefined;
element("person-names-form", HTMLFormElement).onsubmit = (event) => {
  event.preventDefault();
  void run(async () => {
    if (!editingBook || editingBook.sha256 !== readingBook?.sha256) {
      throw new Error("书籍已变化，请重新打开人名编辑窗口。");
    }
    const names = parsePersonNames(personNamesInput.value);
    const saved = await api.setPersonNames(
      editingBook.id,
      editingBook.sha256,
      names,
    );
    personNamesCache.set(editingBook.id, {
      sha256: editingBook.sha256,
      names: saved,
    });
    await resizePages();
    personEditor.close();
  }, personNamesError);
};
function syncBackgroundControls(): void {
  backgroundPosition.value = background.settings.position;
  backgroundSize.value = background.settings.size;
  backgroundTile.checked = background.settings.tile;
  backgroundBlur.value = String(background.settings.blur);
  backgroundSoftness.value = String(background.settings.softness);
  element("background-blur-value", HTMLOutputElement).value =
    `${background.settings.blur} px`;
  element("background-softness-value", HTMLOutputElement).value =
    `${background.settings.softness}%`;
  const gradient = background.settings.gradient;
  backgroundGradientEnabled.checked = gradient.enabled;
  backgroundGradientColor.value = gradient.color;
  backgroundGradientDirection.value = gradient.direction;
  backgroundGradientOpacity.value = String(gradient.opacity);
  backgroundGradientRange.value = String(gradient.range);
  element("background-gradient-opacity-value", HTMLOutputElement).value =
    `${gradient.opacity}%`;
  element("background-gradient-range-value", HTMLOutputElement).value =
    `${gradient.range}%`;
  for (
    const input of [
      backgroundGradientColor,
      backgroundGradientDirection,
      backgroundGradientOpacity,
      backgroundGradientRange,
    ]
  ) {
    input.disabled = !gradient.enabled;
  }
}
function syncSavedBackgrounds(): void {
  backgroundSaved.replaceChildren(new Option("无图片", ""));
  for (const image of savedBackgrounds) {
    backgroundSaved.add(new Option(image.name, image.id));
  }
  backgroundSaved.value = currentBackground ?? "";
  const index = savedBackgrounds.findIndex((image) =>
    image.id === currentBackground
  );
  backgroundPrevious.disabled = index <= 0;
  backgroundNext.disabled = index >= savedBackgrounds.length - 1;
}

async function showBackground(
  image: { id: string; dataURL: string } | null,
): Promise<void> {
  if (image) {
    await background.show(image.dataURL);
    backgroundPreview.src = image.dataURL;
  } else {
    background.clear();
    backgroundPreview.removeAttribute("src");
  }
  backgroundPreview.hidden = image === null;
  currentBackground = image?.id ?? null;
  syncSavedBackgrounds();
}

element("background-button", HTMLButtonElement).onclick = () =>
  void run(async () => {
    hideSelectionToolbar();
    savedBackgrounds = await api.listBackgrounds();
    syncSavedBackgrounds();
    syncBackgroundControls();
    backgroundDialog.showModal();
  });
element("background-close", HTMLButtonElement).onclick = () =>
  backgroundDialog.close();
element("background-form", HTMLFormElement).onsubmit = (event) =>
  event.preventDefault();
async function updateBackgroundImage(
  action: () => Promise<void>,
): Promise<void> {
  backgroundFile.disabled =
    backgroundClear.disabled =
    backgroundSaved.disabled =
    backgroundPrevious.disabled =
    backgroundNext.disabled =
      true;
  try {
    await action();
  } finally {
    backgroundFile.disabled =
      backgroundClear.disabled =
      backgroundSaved
        .disabled =
        false;
    syncSavedBackgrounds();
    backgroundFile.value = "";
  }
}
backgroundFile.onchange = () => {
  const file = backgroundFile.files?.[0];
  if (!file) return;
  void run(
    () =>
      updateBackgroundImage(async () => {
        const dataURL = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onerror = () =>
            reject(reader.error ?? new Error("无法读取背景图片。"));
          reader.onload = () =>
            typeof reader.result === "string"
              ? resolve(reader.result)
              : reject(new Error("背景图片格式无效。"));
          reader.readAsDataURL(file);
        });
        await validateBackgroundImage(dataURL);
        const image = await api.importBackground(file.name, dataURL);
        savedBackgrounds = await api.listBackgrounds();
        await showBackground(
          await saveReaderState(() => api.selectBackground(image.id)),
        );
      }),
    backgroundError,
  );
};
backgroundClear.onclick = () =>
  void run(
    () =>
      updateBackgroundImage(async () => {
        await showBackground(
          await saveReaderState(() => api.selectBackground(null)),
        );
      }),
    backgroundError,
  );
function selectSavedBackground(id: string | null): void {
  void run(() =>
    updateBackgroundImage(async () => {
      await showBackground(
        await saveReaderState(() => api.selectBackground(id)),
      );
    }), backgroundError);
}
backgroundSaved.onchange = () =>
  selectSavedBackground(backgroundSaved.value || null);
backgroundPrevious.onclick = () => {
  const index = savedBackgrounds.findIndex((image) =>
    image.id === currentBackground
  );
  if (index > 0) selectSavedBackground(savedBackgrounds[index - 1].id);
};
backgroundNext.onclick = () => {
  const index = savedBackgrounds.findIndex((image) =>
    image.id === currentBackground
  );
  if (index + 1 < savedBackgrounds.length) {
    selectSavedBackground(savedBackgrounds[index + 1].id);
  }
};
async function applyBackgroundSettings(): Promise<void> {
  try {
    const settings = {
      position: backgroundPosition.value,
      size: backgroundSize.value,
      tile: backgroundTile.checked,
      blur: backgroundBlur.valueAsNumber,
      softness: backgroundSoftness.valueAsNumber,
      gradient: {
        enabled: backgroundGradientEnabled.checked,
        color: backgroundGradientColor.value,
        direction: backgroundGradientDirection.value,
        opacity: backgroundGradientOpacity.valueAsNumber,
        range: backgroundGradientRange.valueAsNumber,
      },
    };
    background.setSettings(
      await saveReaderState(() => api.setBackgroundSettings(settings)),
    );
  } finally {
    syncBackgroundControls();
  }
}
for (
  const input of [
    backgroundPosition,
    backgroundSize,
    backgroundTile,
    backgroundBlur,
    backgroundSoftness,
    backgroundGradientEnabled,
    backgroundGradientColor,
    backgroundGradientDirection,
    backgroundGradientOpacity,
    backgroundGradientRange,
  ]
) {
  input.oninput = () => void run(applyBackgroundSettings, backgroundError);
}
element("history-button", HTMLButtonElement).onclick = () =>
  void run(async () => {
    const history = await api.getSearchHistory();
    historyItems.replaceChildren();
    for (const entry of history) {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = entry;
      button.onclick = () => {
        query.value = entry;
        historyDialog.close();
        query.focus();
      };
      historyItems.append(button);
    }
    if (!history.length) historyItems.textContent = "暂无搜索历史。";
    historyDialog.showModal();
  });
element("history-close", HTMLButtonElement).onclick = () =>
  historyDialog.close();
mode.onchange = () => {
  const semantic = mode.value === "semantic";
  element("semantic-options", HTMLDivElement).hidden = !semantic;
  element("window", HTMLInputElement).disabled = !semantic;
  element("top-k", HTMLInputElement).disabled = !semantic;
  const hint = element("search-hint", HTMLParagraphElement);
  hint.textContent = semantic
    ? "&& 临近 · -> 顺序 · 本机 Ollama"
    : "空格 AND · | OR · 邻近匹配";
  hint.title = semantic
    ? "&& 连接同一阶段的无序条件，-> 连接有序阶段（允许同一分片）；同书全部命中的分片序号差小于 3。使用当前模型与所选窗口的已有向量；缺失缓存时请先通过 CLI 建立索引。"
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
resultPrevious.onclick = () => void run(() => changeSearchResult(-1));
resultNext.onclick = () => void run(() => changeSearchResult(1));
previous.onclick = () => {
  void run(() => changePage(true));
};
next.onclick = () => {
  void run(() => changePage(false));
};
function seekProgress(): void {
  clearTimeout(progressTimer);
  const percent = progress.valueAsNumber;
  void run(async () => {
    if (readingBook) {
      await openBook(
        readingBook,
        offsetForProgress(percent, readingBook.characters),
        selectedMatch,
      );
    }
  });
}
progress.oninput = () => {
  pauseAutoReading();
  ++navigationRequest;
  progressValue.value = progress.value;
  progress.setAttribute("aria-valuetext", `${progress.value}%`);
  progressTrack.style.setProperty("--reader-progress", `${progress.value}%`);
  clearTimeout(progressTimer);
  progressTimer = setTimeout(seekProgress, 80);
};
progress.onchange = seekProgress;
progress.onpointerup = () => progress.blur();
progressValue.onfocus = () => {
  pauseAutoReading();
  progressValue.select();
};
progressForm.onsubmit = (event) => {
  event.preventDefault();
  if (!progressForm.reportValidity()) return;
  const percent = Number(progressValue.value);
  void run(async () => {
    if (!readingBook) throw new Error("请先打开一本书。");
    await openBook(
      readingBook,
      offsetForProgress(percent, readingBook.characters),
      selectedMatch,
    );
    focusReading();
    renderPageControls();
  });
};
document.addEventListener("keydown", (event) => {
  if (event.defaultPrevented || event.isComposing || modalOpen()) return;
  if (
    event.key === "Escape" &&
    (event.target === query || event.target === progressValue)
  ) {
    event.preventDefault();
    focusReading();
    renderPageControls();
    return;
  }
  const editing = event.target instanceof HTMLElement &&
    event.target.closest("input, textarea, select, [contenteditable]") !== null;
  const action = readingShortcut(event, editing);
  if (!action) return;
  if (
    action === "auto-reading" && event.target instanceof HTMLElement &&
    event.target.closest("button, a[href], [role=button]")
  ) return;
  event.preventDefault();
  if (
    event.repeat &&
    ["auto-reading", "chapters", "help"].includes(action)
  ) return;
  void run(async () => {
    switch (action) {
      case "search":
        pauseAutoReading();
        query.focus();
        query.select();
        break;
      case "progress":
        if (progressValue.disabled) throw new Error("请先打开一本书。");
        progressValue.focus();
        progressValue.select();
        break;
      case "chapters":
        openChapterPicker();
        break;
      case "help":
        element("shortcuts-button", HTMLButtonElement).click();
        break;
      case "previous-chapter":
        await changeChapter(-1);
        break;
      case "next-chapter":
        await changeChapter(1);
        break;
      case "previous-result":
        await changeSearchResult(-1);
        break;
      case "next-result":
        await changeSearchResult(1);
        break;
      case "auto-reading":
        if (autoReadingToggle.disabled) {
          throw new Error("请先打开一本有正文的书籍。");
        }
        autoReadingToggle.click();
        break;
      case "book-start":
      case "book-end":
        if (!readingBook) throw new Error("请先打开一本书。");
        await openBook(
          readingBook,
          action === "book-start" ? 0 : readingBook.characters,
        );
        focusReading();
        break;
      case "line-up":
        await scrollLine(-1);
        break;
      case "line-down":
        await scrollLine(1);
        break;
      case "previous-page":
        if (!previous.disabled) previous.click();
        break;
      case "next-page":
        if (!next.disabled) next.click();
        break;
    }
  });
});

let resizeTimer: ReturnType<typeof setTimeout>;
function scheduleResize(): void {
  clearTimeout(resizeTimer);
  if (!readingBook || !currentPage) return;
  pauseAutoReading();
  resizeTimer = setTimeout(() => void run(resizePages), 120);
}
const readerSettings = element("reader-settings", HTMLFormElement);
async function applyReaderSettings(persist = true): Promise<void> {
  if (!readerSettings.reportValidity()) return;
  const font = element("reader-font", HTMLInputElement).value.trim();
  if (!font) throw new Error("请输入正文字体名称。");
  const fontSize = element("reader-font-size", HTMLInputElement).valueAsNumber;
  const compact = element("reader-compact", HTMLInputElement).checked;
  if (persist) {
    await saveReaderState(() =>
      api.setReaderAppearance({ font, fontSize, compact })
    );
  }
  article.style.fontFamily = `${
    JSON.stringify(font)
  }, "Noto Serif SC", "Source Han Serif SC", SimSun, serif`;
  article.style.fontSize = `${fontSize}px`;
  reader.compact = compact;
  clearTimeout(resizeTimer);
  await resizePages();
}
readerSettings.onchange = () => void run(() => applyReaderSettings());
readerSettings.onsubmit = (event) => {
  event.preventDefault();
  void run(() => applyReaderSettings());
};

function applyTheme(): void {
  const resolved = resolveTheme(theme, systemTheme.matches);
  document.documentElement.dataset.theme = resolved;
  themeSelect.value = theme;
  themeToggle.setAttribute("aria-pressed", String(resolved === "dark"));
  themeToggle.title = resolved === "dark" ? "切换至浅色模式" : "切换至深色模式";
  renderSearchMinimap();
}

async function changeTheme(value: unknown): Promise<void> {
  const selected = validateTheme(value);
  themeSelect.disabled = themeToggle.disabled = true;
  try {
    theme = await saveReaderState(() => api.setTheme(selected));
    applyTheme();
  } finally {
    themeSelect.value = theme;
    themeSelect.disabled = themeToggle.disabled = false;
  }
}

themeSelect.onchange = () => void run(() => changeTheme(themeSelect.value));
themeToggle.onclick = () =>
  void run(() =>
    changeTheme(
      resolveTheme(theme, systemTheme.matches) === "dark" ? "light" : "dark",
    )
  );
systemTheme.addEventListener("change", () => {
  if (theme === "system") void run(applyTheme);
});

new ResizeObserver(scheduleResize).observe(article);
new ResizeObserver(() => void run(renderSearchMinimap)).observe(progressTrack);
document.fonts.addEventListener("loadingdone", scheduleResize);

await run(renderBookmarks);
await run(async () => {
  const preferences = await api.getPreferences();
  theme = preferences.theme;
  applyTheme();
  themeSelect.disabled = themeToggle.disabled = false;
  await loadLibrary();
  autoReadingSettings = preferences.auto;
  autoReadingMode.value = autoReadingSettings.mode;
  autoReadingSpeed.value = String(autoReadingSettings.speed);
  element("reader-font", HTMLInputElement).value = preferences.reader.font;
  element("reader-font-size", HTMLInputElement).value = String(
    preferences.reader.fontSize,
  );
  element("reader-compact", HTMLInputElement).checked =
    preferences.reader.compact;
  await applyReaderSettings(false);
  background.setSettings(preferences.background);
  savedBackgrounds = await api.listBackgrounds();
  await showBackground(
    preferences.backgroundImage === null
      ? null
      : await api.getBackground(preferences.backgroundImage),
  );
  syncBackgroundControls();
  const savedReading = await api.getReadingState();
  for (const position of savedReading.positions) {
    if (!readingPositions.has(position.sha256)) {
      readingPositions.set(position.sha256, position.offset);
    }
  }
  if (!readingBook && !library?.lazyDirectory) {
    lastPositionBook = savedReading.lastBook;
    const lastBook = library?.books.find((book) =>
      book.sha256 === savedReading.lastBook
    );
    const book = lastBook ??
      (library?.books.length === 1 ? library.books[0] : undefined);
    if (book) await openBook(book);
  }
  await document.fonts.ready;
});
