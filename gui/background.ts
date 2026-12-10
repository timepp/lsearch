import {
  backgroundGradient,
  type BackgroundSettings,
  DEFAULT_BACKGROUND_SETTINGS,
  validateBackgroundSettings,
} from "./reader.ts";

export async function validateBackgroundImage(url: string): Promise<void> {
  const probe = new Image();
  probe.src = url;
  try {
    await probe.decode();
  } catch (error) {
    throw new Error("无法解码背景图片，请选择浏览器支持的图片格式。", {
      cause: error,
    });
  }
}

export class ReadingBackground {
  settings: Readonly<BackgroundSettings> = DEFAULT_BACKGROUND_SETTINGS;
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

  async show(url: string): Promise<void> {
    const generation = ++this.generation;
    await validateBackgroundImage(url);
    if (generation !== this.generation) return;
    this.image.style.backgroundImage = `url("${url}")`;
    this.image.hidden = false;
  }

  setSettings(settings: unknown): void {
    const validated = validateBackgroundSettings(settings);
    this.applySettings(validated);
  }

  clear(): void {
    ++this.generation;
    this.image.hidden = true;
    this.image.style.removeProperty("background-image");
  }
}
