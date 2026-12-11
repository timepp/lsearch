import assert from "node:assert/strict";
import { join } from "node:path";
import { createReaderStorage } from "./storage.ts";
import { DEFAULT_BACKGROUND_SETTINGS } from "./reader.ts";

Deno.test("global reader preferences persist by section and invalid writes preserve the saved file", () => {
  const directory = Deno.makeTempDirSync({ prefix: "lsearch-settings-" });
  try {
    const first = createReaderStorage(directory);
    const second = createReaderStorage(directory);
    first.setTheme("dark");
    first.setReaderAppearance({ font: "SimSun", fontSize: 24, compact: true });
    second.setAutoReading({ mode: "scroll", speed: 450 });
    first.setBackgroundSettings({
      ...DEFAULT_BACKGROUND_SETTINGS,
      position: "right bottom",
      tile: true,
    });
    const stored = createReaderStorage(directory).getPreferences();
    assert.deepEqual(stored.reader, {
      font: "SimSun",
      fontSize: 24,
      compact: true,
    });
    assert.deepEqual(stored.auto, { mode: "scroll", speed: 450 });
    assert.equal(stored.background.position, "right bottom");
    assert.equal(stored.background.tile, true);
    assert.equal(stored.theme, "dark");
    second.setTheme("system");
    assert.equal(first.getPreferences().theme, "system");
    const path = join(directory, "settings.json");
    const before = Deno.readFileSync(path);
    assert.throws(() =>
      first.setReaderAppearance({ font: "", fontSize: 80, compact: true })
    );
    assert.throws(() => first.setAutoReading({ mode: "scroll", speed: 0 }));
    for (const value of ["invalid", "", null, true, {}]) {
      assert.throws(() => first.setTheme(value), /主题/u);
    }
    assert.deepEqual(Deno.readFileSync(path), before);
    Deno.writeTextFileSync(path, "{");
    assert.throws(() => second.getPreferences());
    assert.throws(() => second.setAutoReading({ mode: "page", speed: 300 }));
    assert.equal(Deno.readTextFileSync(path), "{");
  } finally {
    Deno.removeSync(directory, { recursive: true });
  }
});

Deno.test("settings without a theme open in light mode and malformed saved themes are reported", () => {
  const directory = Deno.makeTempDirSync({ prefix: "lsearch-theme-" });
  try {
    const store = createReaderStorage(directory);
    const { theme: _theme, ...preferences } = store.getPreferences();
    const path = join(directory, "settings.json");
    Deno.writeTextFileSync(path, JSON.stringify(preferences));
    assert.equal(store.getPreferences().theme, "light");
    store.setTheme("dark");
    assert.deepEqual(store.getPreferences(), { ...preferences, theme: "dark" });
    Deno.writeTextFileSync(
      path,
      JSON.stringify({ ...preferences, theme: null }),
    );
    assert.throws(() => store.getPreferences(), /主题/u);
    assert.throws(() => store.setTheme("light"), /主题/u);
  } finally {
    Deno.removeSync(directory, { recursive: true });
  }
});

Deno.test("personal bookmarks and history are shared across storage instances with granular updates", () => {
  const directory = Deno.makeTempDirSync({ prefix: "lsearch-state-" });
  try {
    const first = createReaderStorage(directory);
    const second = createReaderStorage(directory);
    first.putBookmark({ quote: "第一段", note: "备注" });
    second.putBookmark({ quote: "第二段" });
    first.putBookmark({ quote: "第一段", note: "修改后" });
    assert.deepEqual(second.getBookmarks(), [
      { quote: "第一段", note: "修改后" },
      { quote: "第二段" },
    ]);
    second.deleteBookmark("第一段");
    assert.deepEqual(first.getBookmarks(), [{ quote: "第二段" }]);
    first.addSearchHistory("张三");
    second.addSearchHistory("李四");
    first.addSearchHistory("张三");
    assert.deepEqual(second.getSearchHistory(), ["张三", "李四"]);
    assert.throws(() => first.putBookmark({ quote: " " }));
    assert.throws(() => first.addSearchHistory(""));
    assert.deepEqual(first.getSearchHistory(), ["张三", "李四"]);
  } finally {
    Deno.removeSync(directory, { recursive: true });
  }
});

Deno.test("reading offsets and last book persist by content independently of paths and library IDs", () => {
  const directory = Deno.makeTempDirSync({ prefix: "lsearch-positions-" });
  const firstHash = "a".repeat(64);
  const secondHash = "b".repeat(64);
  try {
    const first = createReaderStorage(directory);
    assert.deepEqual(first.getReadingState(), {
      positions: [],
      lastBook: null,
    });
    first.setReadingPosition({ sha256: firstHash, offset: 1898073 });
    const second = createReaderStorage(directory);
    second.setReadingPosition({ sha256: secondHash, offset: 0 });
    first.setReadingPosition({ sha256: firstHash, offset: 12345 });
    const saved = second.getReadingState();
    assert.equal(saved.lastBook, firstHash);
    assert.deepEqual(
      saved.positions.sort((a, b) => a.sha256.localeCompare(b.sha256)),
      [
        { sha256: firstHash, offset: 12345 },
        { sha256: secondHash, offset: 0 },
      ],
    );
    for (
      const value of [
        { sha256: firstHash, offset: -1 },
        { sha256: firstHash, offset: 1.5 },
        { sha256: firstHash, offset: Number.MAX_SAFE_INTEGER + 1 },
        { sha256: "invalid", offset: 20 },
        null,
      ]
    ) assert.throws(() => first.setReadingPosition(value), /阅读位置/u);
    assert.deepEqual(second.getReadingState(), saved);
    second.setReadingPosition({ sha256: secondHash, offset: 0 });
    assert.equal(first.getReadingState().lastBook, secondHash);
  } finally {
    Deno.removeSync(directory, { recursive: true });
  }
});

Deno.test("concurrent reader windows preserve separate preference sections and history entries", async () => {
  const directory = Deno.makeTempDirSync({
    prefix: "lsearch-concurrent-storage-",
  });
  const workers: Worker[] = [];
  try {
    await Promise.all(
      [0, 1].map((index) =>
        new Promise<void>((resolve, reject) => {
          const code = `
        import { createReaderStorage } from ${
            JSON.stringify(new URL("./storage.ts", import.meta.url).href)
          };
        const store = createReaderStorage(${JSON.stringify(directory)});
        if (${index} === 0) store.setReaderAppearance({ font: "SimSun", fontSize: 22, compact: true });
        else store.setAutoReading({ mode: "scroll", speed: 500 });
        for (let i = 0; i < 10; i++) {
          store.addSearchHistory(${JSON.stringify(`window-${index}-`)} + i);
          store.setReadingPosition({ sha256: "${
            String(index).repeat(64)
          }", offset: i });
        }
        postMessage("done");
        self.close();
      `;
          const worker = new Worker(
            new URL(`data:application/javascript,${encodeURIComponent(code)}`),
            { type: "module" },
          );
          workers.push(worker);
          worker.onmessage = () => resolve();
          worker.onerror = (event) => {
            event.preventDefault();
            reject(new Error(event.message));
          };
        })
      ),
    );
    const store = createReaderStorage(directory);
    assert.deepEqual(store.getPreferences().reader, {
      font: "SimSun",
      fontSize: 22,
      compact: true,
    });
    assert.deepEqual(store.getPreferences().auto, {
      mode: "scroll",
      speed: 500,
    });
    assert.equal(store.getSearchHistory().length, 20);
    const reading = store.getReadingState();
    assert.deepEqual(
      reading.positions.sort((a, b) => a.sha256.localeCompare(b.sha256)),
      [
        { sha256: "0".repeat(64), offset: 9 },
        { sha256: "1".repeat(64), offset: 9 },
      ],
    );
    assert.ok(
      reading.positions.some((entry) => entry.sha256 === reading.lastBook),
    );
  } finally {
    for (const worker of workers) worker.terminate();
    Deno.removeSync(directory, { recursive: true });
  }
});

Deno.test("background copies deduplicate by content and remain available after selecting and clearing", () => {
  const directory = Deno.makeTempDirSync({ prefix: "lsearch-backgrounds-" });
  const firstURL = "data:image/png;base64,iVBORw0KGgo=";
  const secondURL = "data:image/gif;base64,R0lGODlh";
  try {
    const store = createReaderStorage(directory);
    const first = store.importBackground("海边.png", firstURL);
    const duplicate = store.importBackground("另一个名字.png", firstURL);
    const second = store.importBackground("森林.gif", secondURL);
    assert.equal(first.id, duplicate.id);
    assert.equal(store.listBackgrounds().length, 2);
    assert.equal(
      [...Deno.readDirSync(join(directory, "backgrounds"))].length,
      2,
    );
    assert.equal(store.selectBackground(first.id)?.dataURL, firstURL);
    const reopened = createReaderStorage(directory);
    assert.equal(reopened.getPreferences().backgroundImage, first.id);
    assert.equal(reopened.getBackground(first.id).name, "海边.png");
    assert.equal(reopened.selectBackground(second.id)?.dataURL, secondURL);
    reopened.selectBackground(null);
    assert.equal(store.getPreferences().backgroundImage, null);
    assert.equal(store.listBackgrounds().length, 2);
    assert.equal(store.getBackground(first.id).dataURL, firstURL);
    assert.throws(() => store.selectBackground("..\\settings.json"));
    assert.throws(() =>
      store.importBackground("bad", "data:text/html;base64,YQ==")
    );
    assert.throws(() =>
      store.importBackground("bad", "data:image/png;base64,a")
    );
    assert.equal(store.getPreferences().backgroundImage, null);
  } finally {
    Deno.removeSync(directory, { recursive: true });
  }
});

Deno.test("storage reports unavailable program directories instead of falling back to browser state", () => {
  const directory = Deno.makeTempDirSync({ prefix: "lsearch-storage-errors-" });
  try {
    const path = join(directory, "not-a-directory");
    Deno.writeTextFileSync(path, "occupied");
    assert.throws(() =>
      createReaderStorage(path).putBookmark({ quote: "正文" })
    );
    assert.equal(Deno.readTextFileSync(path), "occupied");
  } finally {
    Deno.removeSync(directory, { recursive: true });
  }
});
