import {
  backgroundGradient,
  type BackgroundSettings,
  DEFAULT_BACKGROUND_SETTINGS,
  validateBackgroundSettings,
} from "./reader.ts";

const settingsKey = "lsearch.reader.background";

function openBackgroundDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open("lsearch-reader-background", 1);
    let blocked = false;
    request.onupgradeneeded = () => request.result.createObjectStore("images");
    request.onerror = () =>
      reject(request.error ?? new Error("无法打开本地背景存储。"));
    request.onblocked = () => {
      blocked = true;
      reject(new Error("背景存储被其他窗口占用，请关闭其他阅读窗口后重试。"));
    };
    request.onsuccess = () => {
      if (blocked) request.result.close();
      else resolve(request.result);
    };
  });
}

async function backgroundStore<T>(
  mode: IDBTransactionMode,
  action: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const database = await openBackgroundDatabase();
  try {
    return await new Promise<T>((resolve, reject) => {
      const transaction = database.transaction("images", mode);
      const request = action(transaction.objectStore("images"));
      transaction.oncomplete = () => resolve(request.result);
      transaction.onabort = () =>
        reject(transaction.error ?? new Error("背景图片存储操作已中止。"));
    });
  } finally {
    database.close();
  }
}

async function imageURL(image: Blob): Promise<string> {
  const url = URL.createObjectURL(image);
  const probe = new Image();
  probe.src = url;
  try {
    await probe.decode();
    return url;
  } catch (error) {
    URL.revokeObjectURL(url);
    throw new Error("无法解码背景图片，请选择浏览器支持的图片格式。", {
      cause: error,
    });
  }
}

export class ReadingBackground {
  settings: Readonly<BackgroundSettings> = DEFAULT_BACKGROUND_SETTINGS;
  private url: string | undefined;
  private generation = 0;

  constructor(
    private readonly layer: HTMLElement,
    private readonly image: HTMLElement,
  ) {
    this.applySettings(this.settings);
  }

  private applySettings(settings: Readonly<BackgroundSettings>): void {
    this.settings = settings;
    this.image.style.backgroundPosition = settings.position;
    this.image.style.backgroundSize = settings.size;
    this.image.style.backgroundRepeat = settings.tile ? "repeat" : "no-repeat";
    this.layer.style.setProperty(
      "--reading-background-blur",
      `${settings.blur}px`,
    );
    this.layer.style.setProperty(
      "--reading-background-softness",
      String(settings.softness / 100),
    );
    const gradient = settings.gradient;
    this.layer.style.setProperty(
      "--reading-background-gradient",
      backgroundGradient(gradient),
    );
    this.layer.style.setProperty(
      "--reading-background-gradient-opacity",
      String(gradient.enabled ? gradient.opacity / 100 : 0),
    );
  }

  private show(url: string): void {
    const previous = this.url;
    this.image.style.backgroundImage = `url("${url}")`;
    this.url = url;
    this.image.hidden = false;
    if (previous) URL.revokeObjectURL(previous);
  }

  async restore(): Promise<void> {
    const stored = localStorage.getItem(settingsKey);
    this.applySettings(
      stored === null
        ? DEFAULT_BACKGROUND_SETTINGS
        : validateBackgroundSettings(JSON.parse(stored)),
    );
    const generation = this.generation;
    const image: unknown = await backgroundStore(
      "readonly",
      (store) => store.get("current"),
    );
    if (image === undefined) return;
    if (!(image instanceof Blob)) {
      throw new Error("保存的背景图片格式无效，请重新选择或清除背景。");
    }
    const url = await imageURL(image);
    if (generation !== this.generation) {
      URL.revokeObjectURL(url);
      return;
    }
    this.show(url);
  }

  async choose(image: File): Promise<void> {
    ++this.generation;
    const url = await imageURL(image);
    try {
      await backgroundStore(
        "readwrite",
        (store) => store.put(image, "current"),
      );
      this.show(url);
    } finally {
      if (this.url !== url) URL.revokeObjectURL(url);
    }
  }

  setSettings(settings: unknown): void {
    const validated = validateBackgroundSettings(settings);
    localStorage.setItem(settingsKey, JSON.stringify(validated));
    this.applySettings(validated);
  }

  async clear(): Promise<void> {
    ++this.generation;
    await backgroundStore("readwrite", (store) => store.delete("current"));
    this.image.hidden = true;
    this.image.style.removeProperty("background-image");
    if (this.url) URL.revokeObjectURL(this.url);
    this.url = undefined;
  }
}
