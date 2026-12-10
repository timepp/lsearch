import { delimiter, join } from "node:path";
import { createConnection } from "node:net";

export const MODEL = "qwen3-embedding:0.6b";
const OLLAMA = "http://127.0.0.1:11434";

export interface SetupHost {
  platform: string;
  confirm(message: string): Promise<boolean>;
  findExecutable(): Promise<string | undefined>;
  install(): Promise<void>;
  start(executable: string, timeout?: number): Promise<void>;
  isListening(): Promise<boolean>;
}

class ConnectionError extends Error {}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export async function ollama(
  path: string,
  body?: unknown,
  timeout = 300_000,
): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(`${OLLAMA}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeout),
    });
  } catch (error) {
    const message = `Ollama request failed at ${OLLAMA}${path}: ${
      error instanceof Error ? error.message : String(error)
    }`;
    if (
      error instanceof TypeError ||
      (error instanceof DOMException &&
        ["TimeoutError", "NetworkError"].includes(error.name))
    ) {
      throw new ConnectionError(message, { cause: error });
    }
    throw new Error(message, { cause: error });
  }
  if (!response.ok) {
    throw new Error(
      `Ollama ${path} failed (${response.status}): ${
        (await response.text()).slice(0, 1000)
      }`,
    );
  }
  return await response.json();
}

async function availableTags(): Promise<unknown> {
  try {
    return await ollama("/api/tags", undefined, 2000);
  } catch (error) {
    if (!(error instanceof ConnectionError)) throw error;
    return undefined;
  }
}

async function confirmSetup(message: string): Promise<boolean> {
  if (!Deno.stdin.isTerminal()) {
    throw new Error(
      `${message} Interactive confirmation is required. Run in a terminal, or prepare Ollama and ${MODEL} manually.`,
    );
  }
  Deno.stderr.writeSync(new TextEncoder().encode(`${message} [y/N] `));
  const byte = new Uint8Array(1);
  let answer = "";
  while (await Deno.stdin.read(byte) !== null) {
    if (byte[0] === 10) break;
    if (byte[0] !== 13) answer += String.fromCharCode(byte[0]);
  }
  return /^(y|yes)$/iu.test(answer.trim());
}

async function findExecutable(): Promise<string | undefined> {
  const candidates = (Deno.env.get("PATH") ?? "").split(delimiter)
    .filter((directory) => directory.trim())
    .map((directory) =>
      join(directory.replace(/^"(.*)"$/u, "$1"), "ollama.exe")
    );
  for (const root of ["LOCALAPPDATA", "ProgramFiles"]) {
    const directory = Deno.env.get(root);
    if (directory) {
      candidates.push(
        root === "LOCALAPPDATA"
          ? join(directory, "Programs", "Ollama", "ollama.exe")
          : join(directory, "Ollama", "ollama.exe"),
      );
    }
  }
  for (const path of candidates) {
    try {
      if ((await Deno.stat(path)).isFile) return path;
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
  }
  return undefined;
}

async function install(): Promise<void> {
  console.error("Installing Ollama. Complete any winget or installer prompts.");
  try {
    const status = await new Deno.Command("winget", {
      args: [
        "install",
        "--id",
        "Ollama.Ollama",
        "--exact",
        "--source",
        "winget",
      ],
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    }).spawn().status;
    if (!status.success) {
      throw new Error(`Ollama installation failed (exit code ${status.code}).`);
    }
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) {
      throw new Error(
        "winget is unavailable. Install Ollama from https://ollama.com/download/windows, then retry.",
        { cause: error },
      );
    }
    throw error;
  }
}

async function start(executable: string, timeout = 30_000): Promise<void> {
  const local = Deno.env.get("LOCALAPPDATA");
  if (!local) {
    throw new Error("LOCALAPPDATA is required for Ollama service logs.");
  }
  const directory = join(local, "lsearch");
  await Deno.mkdir(directory, { recursive: true });
  const log = join(directory, `ollama-${crypto.randomUUID()}`);
  const status = await new Deno.Command("powershell.exe", {
    args: [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      '$ErrorActionPreference = "Stop"; ' +
      "Start-Process -FilePath $env:LSEARCH_OLLAMA_EXE -ArgumentList serve " +
      "-RedirectStandardOutput $env:LSEARCH_OLLAMA_STDOUT " +
      "-RedirectStandardError $env:LSEARCH_OLLAMA_STDERR -WindowStyle Hidden",
    ],
    env: {
      OLLAMA_HOST: "127.0.0.1:11434",
      LSEARCH_OLLAMA_EXE: executable,
      LSEARCH_OLLAMA_STDOUT: `${log}.stdout.log`,
      LSEARCH_OLLAMA_STDERR: `${log}.stderr.log`,
    },
    stdin: "null",
    stdout: "null",
    stderr: "inherit",
  }).spawn().status;
  if (!status.success) {
    throw new Error(
      `Could not start Ollama (exit code ${status.code}). Check the terminal and ${log}.*.log.`,
    );
  }
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await availableTags() !== undefined) {
      console.error(
        `Ollama is running in the background. Logs: ${log}.*.log`,
      );
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(
    `Ollama did not become ready within ${
      timeout / 1000
    } seconds. Check ${log}.*.log and retry.`,
  );
}

function isListening(): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: "127.0.0.1", port: 11434 });
    socket.setTimeout(3000);
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", (error) => {
      socket.destroy();
      if ("code" in error && error.code === "ECONNREFUSED") resolve(false);
      else {reject(
          new Error(`Could not check the Ollama port: ${error.message}`, {
            cause: error,
          }),
        );}
    });
    socket.once("timeout", () => {
      socket.destroy();
      reject(
        new Error(
          "Ollama TCP port check timed out. Check local firewall settings and retry.",
        ),
      );
    });
  });
}

const systemHost: SetupHost = {
  platform: Deno.build.os,
  confirm: confirmSetup,
  findExecutable,
  install,
  start,
  isListening,
};

function findModel(data: unknown): Record<string, unknown> | undefined {
  if (!isRecord(data) || !Array.isArray(data.models)) {
    throw new Error("Ollama returned an invalid model list.");
  }
  const model: unknown = data.models.find((value: unknown) =>
    isRecord(value) && value.name === MODEL
  );
  return isRecord(model) ? model : undefined;
}

function modelDigest(model: Record<string, unknown>): string {
  if (typeof model.digest !== "string" || !model.digest) {
    throw new Error("Ollama returned an invalid model digest.");
  }
  return model.digest;
}

let startingService: Promise<void> | undefined;

async function startInstalledService(host: SetupHost): Promise<void> {
  if (!startingService) {
    startingService = (async () => {
      if (host.platform !== "windows") {
        throw new Error(
          `Start Ollama with "ollama serve" at ${OLLAMA}, then retry.`,
        );
      }
      const executable = await host.findExecutable();
      if (!executable) {
        throw new Error(
          "Ollama executable was not found. Install Ollama, or add it to PATH, then retry.",
        );
      }
      console.error("Starting the installed Ollama service in the background.");
      await host.start(executable, 10_000);
    })().finally(() => {
      startingService = undefined;
    });
  }
  await startingService;
}

export async function installedModelDigest(host = systemHost): Promise<string> {
  let data: unknown;
  try {
    data = await ollama("/api/tags", undefined, 2000);
  } catch (error) {
    if (!(error instanceof ConnectionError)) throw error;
    if (
      error.cause instanceof DOMException &&
      error.cause.name === "TimeoutError" &&
      await host.isListening()
    ) {
      throw new Error(
        `Ollama did not respond within 2 seconds. Restart the unresponsive Ollama service, then retry. ${error.message}`,
        { cause: error },
      );
    }
    await startInstalledService(host);
    data = await ollama("/api/tags", undefined, 2000);
  }
  const model = findModel(data);
  if (!model) {
    throw new Error(`Model ${MODEL} is missing. Run: ollama pull ${MODEL}`);
  }
  return modelDigest(model);
}

export async function ensureOllama(
  overrides: Partial<SetupHost> = {},
): Promise<string> {
  const host = { ...systemHost, ...overrides };
  async function consent(message: string): Promise<void> {
    if (!await host.confirm(message)) {
      throw new Error("Setup cancelled; semantic search stopped.");
    }
  }
  let data = await availableTags();
  if (data === undefined) {
    if (host.platform !== "windows") {
      throw new Error(
        `Ollama is unavailable at ${OLLAMA}. Install and start Ollama, then retry. Automatic installation and startup require Windows.`,
      );
    }
    let executable = await host.findExecutable();
    if (!executable) {
      await consent("Install Ollama using winget (at least 4 GB disk space)?");
      await host.install();
      data = await availableTags();
      if (data === undefined) {
        executable = await host.findExecutable();
        if (!executable) {
          throw new Error(
            "Ollama executable was not found after installation. Open a new terminal and retry.",
          );
        }
      }
    }
    if (data === undefined) {
      await consent(
        `Start Ollama at ${OLLAMA} in the background? It will keep running after search.`,
      );
      data = await availableTags();
      if (data === undefined) {
        if (!executable) throw new Error("Ollama executable is unavailable.");
        await host.start(executable);
        data = await ollama("/api/tags", undefined, 2000);
      }
    }
  }
  let model = findModel(data);
  if (!model) {
    await consent(`Download ${MODEL} (approximately 639 MB)?`);
    console.error(`Downloading ${MODEL}. This may take several minutes.`);
    const result = await ollama(
      "/api/pull",
      { model: MODEL, stream: false },
      1_800_000,
    );
    if (!isRecord(result) || result.status !== "success") {
      throw new Error(
        `Ollama did not confirm a successful download of ${MODEL}.`,
      );
    }
    model = findModel(await ollama("/api/tags", undefined, 2000));
    if (!model) throw new Error(`Model ${MODEL} is missing after download.`);
  }
  return modelDigest(model);
}
