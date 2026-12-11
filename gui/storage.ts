import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_AUTO_READING,
  DEFAULT_BACKGROUND_SETTINGS,
  DEFAULT_READER_APPEARANCE,
  validateAutoReadingSettings,
  validateBackgroundSettings,
  validateBookmarks,
  validateReaderAppearance,
  validateTheme,
} from "./reader.ts";

export const READER_DATA_DIRECTORY = fileURLToPath(
  new URL("../data/", import.meta.url),
);

export interface ReadingPosition {
  sha256: string;
  offset: number;
}

function readingPosition(value: unknown): ReadingPosition {
  if (
    typeof value !== "object" || value === null ||
    !("sha256" in value) || typeof value.sha256 !== "string" ||
    !/^[0-9a-f]{64}$/u.test(value.sha256) ||
    !("offset" in value) || typeof value.offset !== "number" ||
    !Number.isSafeInteger(value.offset) || value.offset < 0
  ) throw new Error("阅读位置无效。");
  return { sha256: value.sha256, offset: value.offset };
}

function writeAtomic(path: string, bytes: Uint8Array): void {
  const temporary = `${path}.${crypto.randomUUID()}.tmp`;
  try {
    Deno.writeFileSync(temporary, bytes, { createNew: true });
    Deno.renameSync(temporary, path);
  } catch (error) {
    try {
      Deno.removeSync(temporary);
    } catch (cleanupError) {
      if (!(cleanupError instanceof Deno.errors.NotFound)) {
        throw new AggregateError(
          [error, cleanupError],
          `保存失败且无法清理临时文件：${temporary}`,
        );
      }
    }
    throw error;
  }
}

const defaults = {
  theme: "light" as const,
  reader: DEFAULT_READER_APPEARANCE,
  auto: DEFAULT_AUTO_READING,
  background: DEFAULT_BACKGROUND_SETTINGS,
  backgroundImage: null as string | null,
};

function imageId(value: unknown): string {
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/u.test(value)) {
    throw new Error("保存的背景图片 ID 无效。");
  }
  return value;
}

function preferences(value: unknown) {
  if (
    typeof value !== "object" || value === null ||
    !("reader" in value) || !("auto" in value) || !("background" in value) ||
    !("backgroundImage" in value)
  ) throw new Error("全局阅读设置格式无效，请检查 data 中的 settings.json。");
  return {
    theme: "theme" in value ? validateTheme(value.theme) : defaults.theme,
    reader: validateReaderAppearance(value.reader),
    auto: validateAutoReadingSettings(value.auto),
    background: validateBackgroundSettings(value.background),
    backgroundImage: value.backgroundImage === null
      ? null
      : imageId(value.backgroundImage),
  };
}

function history(value: unknown): string[] {
  if (
    !Array.isArray(value) ||
    !value.every((item): item is string =>
      typeof item === "string" && item.trim().length > 0
    ) ||
    new Set(value).size !== value.length
  ) throw new Error("保存的搜索历史格式无效。");
  return value;
}

export function createReaderStorage(directory = READER_DATA_DIRECTORY) {
  const settingsPath = join(directory, "settings.json");
  const imagesPath = join(directory, "backgrounds");

  function database<T>(action: (db: DatabaseSync) => T): T {
    Deno.mkdirSync(directory, { recursive: true });
    const db = new DatabaseSync(join(directory, "state.db"));
    try {
      db.exec(`PRAGMA busy_timeout = 5000;
        CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS backgrounds (id TEXT PRIMARY KEY, name TEXT NOT NULL, type TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS reading_positions (sha256 TEXT PRIMARY KEY, offset INTEGER NOT NULL);
        BEGIN IMMEDIATE;`);
      const result = action(db);
      db.exec("COMMIT");
      return result;
    } finally {
      db.close();
    }
  }

  function getPreferences() {
    try {
      return preferences(JSON.parse(Deno.readTextFileSync(settingsPath)));
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
      return structuredClone(defaults);
    }
  }

  function savePreferences(value: ReturnType<typeof getPreferences>): void {
    writeAtomic(
      settingsPath,
      new TextEncoder().encode(JSON.stringify(value, null, 2) + "\n"),
    );
  }

  function state(
    db: DatabaseSync,
    key: string,
    fallback: unknown = [],
  ): unknown {
    const row = db.prepare("SELECT value FROM state WHERE key = ?").get(key);
    if (!row) return fallback;
    if (typeof row.value !== "string") {
      throw new Error(`保存的 ${key} 状态无效。`);
    }
    return JSON.parse(row.value);
  }

  function saveState(db: DatabaseSync, key: string, value: unknown): void {
    db.prepare(
      "INSERT INTO state VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    )
      .run(key, JSON.stringify(value));
  }

  function background(db: DatabaseSync, id: string) {
    imageId(id);
    const row = db.prepare(
      "SELECT id, name, type FROM backgrounds WHERE id = ?",
    ).get(id);
    if (!row || typeof row.name !== "string" || typeof row.type !== "string") {
      throw new Error("保存的背景图片不存在，请重新选择。");
    }
    return {
      id,
      name: row.name,
      dataURL: `data:${row.type};base64,${
        Buffer.from(Deno.readFileSync(join(imagesPath, `${id}.img`))).toString(
          "base64",
        )
      }`,
    };
  }

  return {
    getPreferences,
    getReadingState() {
      return database((db) => {
        const positions = db.prepare(
          "SELECT sha256, offset FROM reading_positions",
        )
          .all().map(readingPosition);
        const lastBook = state(db, "last-reading", null);
        if (
          lastBook !== null &&
          (typeof lastBook !== "string" ||
            !positions.some((position) => position.sha256 === lastBook))
        ) throw new Error("上次阅读的书籍记录无效。");
        return { positions, lastBook };
      });
    },
    setReadingPosition(value: unknown) {
      const position = readingPosition(value);
      database((db) => {
        db.prepare(
          "INSERT INTO reading_positions VALUES (?, ?) ON CONFLICT(sha256) DO UPDATE SET offset = excluded.offset",
        ).run(position.sha256, position.offset);
        saveState(db, "last-reading", position.sha256);
      });
    },
    setReaderAppearance(value: unknown) {
      const reader = validateReaderAppearance(value);
      return database(() => {
        savePreferences({ ...getPreferences(), reader });
        return reader;
      });
    },
    setTheme(value: unknown) {
      const theme = validateTheme(value);
      return database(() => {
        savePreferences({ ...getPreferences(), theme });
        return theme;
      });
    },
    setAutoReading(value: unknown) {
      const auto = validateAutoReadingSettings(value);
      return database(() => {
        savePreferences({ ...getPreferences(), auto });
        return auto;
      });
    },
    setBackgroundSettings(value: unknown) {
      const background = validateBackgroundSettings(value);
      return database(() => {
        savePreferences({ ...getPreferences(), background });
        return background;
      });
    },
    getBookmarks() {
      return database((db) => validateBookmarks(state(db, "bookmarks")));
    },
    putBookmark(value: unknown) {
      const bookmark = validateBookmarks([value])[0];
      return database((db) => {
        const bookmarks = validateBookmarks(state(db, "bookmarks"));
        saveState(db, "bookmarks", [
          bookmark,
          ...bookmarks.filter((entry) => entry.quote !== bookmark.quote),
        ]);
      });
    },
    deleteBookmark(quote: string) {
      validateBookmarks([{ quote }]);
      return database((db) =>
        saveState(
          db,
          "bookmarks",
          validateBookmarks(state(db, "bookmarks")).filter((entry) =>
            entry.quote !== quote
          ),
        )
      );
    },
    getSearchHistory() {
      return database((db) => history(state(db, "search-history")));
    },
    addSearchHistory(query: string) {
      history([query]);
      return database((db) =>
        saveState(db, "search-history", [
          query,
          ...history(state(db, "search-history")).filter((entry) =>
            entry !== query
          ),
        ])
      );
    },
    listBackgrounds() {
      return database((db) =>
        db.prepare(
          "SELECT id, name FROM backgrounds ORDER BY name COLLATE NOCASE, id",
        ).all()
          .map((row) => {
            if (typeof row.name !== "string") {
              throw new Error("背景列表格式无效。");
            }
            return { id: imageId(row.id), name: row.name };
          })
      );
    },
    importBackground(name: string, dataURL: string) {
      if (typeof name !== "string" || !name.trim()) {
        throw new Error("背景图片需要文件名。");
      }
      const match =
        /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/]+={0,2})$/iu.exec(
          dataURL,
        );
      if (!match) throw new Error("背景图片数据无效。");
      const bytes = Buffer.from(match[2], "base64");
      if (bytes.toString("base64") !== match[2]) {
        throw new Error("背景图片编码无效。");
      }
      const id = createHash("sha256").update(bytes).digest("hex");
      return database((db) => {
        Deno.mkdirSync(imagesPath, { recursive: true });
        const path = join(imagesPath, `${id}.img`);
        writeAtomic(path, bytes);
        db.prepare("INSERT OR IGNORE INTO backgrounds VALUES (?, ?, ?)").run(
          id,
          name,
          match[1],
        );
        return { id };
      });
    },
    selectBackground(id: string | null) {
      return database((db) => {
        const image = id === null ? null : background(db, id);
        savePreferences({ ...getPreferences(), backgroundImage: id });
        return image;
      });
    },
    getBackground(id: string) {
      return database((db) => background(db, id));
    },
  };
}
