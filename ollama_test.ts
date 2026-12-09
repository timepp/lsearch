import assert from "node:assert/strict";
import {
  ensureOllama,
  installedModelDigest,
  MODEL,
  type SetupHost,
} from "./ollama.ts";

Deno.test("cached search reuses a running service and starts a stopped installed service once", async () => {
  const fixture = setupFixture();
  try {
    fixture.state.online = true;
    fixture.state.model = true;
    assert.equal(await installedModelDigest(fixture.host), "model-digest");
    assert.deepEqual(fixture.events, ["tags"]);
    fixture.events.length = 0;
    fixture.state.online = false;
    fixture.state.installed = true;
    assert.deepEqual(
      await Promise.all([
        installedModelDigest(fixture.host),
        installedModelDigest(fixture.host),
      ]),
      ["model-digest", "model-digest"],
    );
    assert.equal(fixture.events.filter((event) => event === "start").length, 1);
    assert.equal(
      fixture.events.some((event) => event.startsWith("confirm:")),
      false,
    );
    assert.equal(fixture.events.includes("install"), false);
    assert.equal(fixture.events.includes("pull"), false);
  } finally {
    fixture.restore();
  }
});

Deno.test("cached search reports timeout without starting another Ollama service", async () => {
  const fixture = setupFixture();
  const fetch = globalThis.fetch;
  try {
    fixture.state.online = true;
    globalThis.fetch = async (_url, options) => {
      await new Promise((resolve) => setTimeout(resolve, 2100));
      options?.signal?.throwIfAborted();
      throw new Error("Expected the short probe to time out.");
    };
    await assert.rejects(
      () => installedModelDigest(fixture.host),
      /within 2 seconds/u,
    );
    assert.deepEqual(fixture.events, []);
  } finally {
    globalThis.fetch = fetch;
    fixture.restore();
  }
});

Deno.test("cached search starts Ollama when connection refusal is masked by HTTP timeout", async () => {
  const fixture = setupFixture();
  const fetch = globalThis.fetch;
  try {
    fixture.state.installed = true;
    fixture.state.model = true;
    globalThis.fetch = (url, options) => {
      if (!fixture.state.online) {
        return Promise.reject(
          new DOMException("Connection timed out", "TimeoutError"),
        );
      }
      return fetch(url, options);
    };
    assert.equal(await installedModelDigest(fixture.host), "model-digest");
    assert.equal(fixture.events.filter((event) => event === "start").length, 1);
  } finally {
    fixture.restore();
  }
});

Deno.test("cached search surfaces startup failures and never installs or pulls models", async () => {
  const fixture = setupFixture();
  try {
    await assert.rejects(
      () => installedModelDigest(fixture.host),
      /not found/u,
    );
    fixture.state.installed = true;
    fixture.state.startFails = true;
    await assert.rejects(
      () => installedModelDigest(fixture.host),
      /startup failed/u,
    );
    fixture.state.startFails = false;
    await assert.rejects(
      () => installedModelDigest(fixture.host),
      /model.*missing/iu,
    );
    fixture.state.httpError = true;
    const starts = fixture.events.filter((event) => event === "start").length;
    await assert.rejects(() => installedModelDigest(fixture.host), /500/u);
    assert.equal(
      fixture.events.filter((event) => event === "start").length,
      starts,
    );
    assert.equal(fixture.events.includes("install"), false);
    assert.equal(fixture.events.includes("pull"), false);
  } finally {
    fixture.restore();
  }
});

function setupFixture() {
  const fetch = globalThis.fetch;
  const events: string[] = [];
  const consent: boolean[] = [];
  const state = {
    online: false,
    installed: false,
    model: false,
    autoStart: false,
    installFails: false,
    startFails: false,
    pullFails: false,
    pullIncomplete: false,
    httpError: false,
    malformed: false,
    consent,
  };
  const host: SetupHost = {
    platform: "windows",
    isListening() {
      return Promise.resolve(state.online);
    },
    confirm(message) {
      events.push(`confirm:${message}`);
      return Promise.resolve(state.consent.shift() ?? false);
    },
    findExecutable() {
      events.push("find");
      return Promise.resolve(
        state.installed ? "C:\\Program Files\\Ollama\\ollama.exe" : undefined,
      );
    },
    install() {
      events.push("install");
      if (state.installFails) {
        return Promise.reject(new Error("installer failed"));
      }
      state.installed = true;
      state.online = state.autoStart;
      return Promise.resolve();
    },
    start(executable) {
      assert.equal(executable, "C:\\Program Files\\Ollama\\ollama.exe");
      events.push("start");
      if (state.startFails) return Promise.reject(new Error("startup failed"));
      state.online = true;
      return Promise.resolve();
    },
  };
  globalThis.fetch = (url, options) => {
    if (!state.online) {
      return Promise.reject(new TypeError("Connection refused"));
    }
    if (state.httpError) {
      return Promise.resolve(new Response("server error", { status: 500 }));
    }
    if (String(url).endsWith("/api/tags")) {
      events.push("tags");
      return Promise.resolve(Response.json({
        models: state.malformed
          ? null
          : state.model
          ? [{ name: MODEL, digest: "model-digest" }]
          : [],
      }));
    }
    assert.ok(String(url).endsWith("/api/pull"));
    assert.deepEqual(JSON.parse(String(options?.body)), {
      model: MODEL,
      stream: false,
    });
    events.push("pull");
    if (state.pullFails) {
      return Promise.resolve(new Response("download failed", { status: 503 }));
    }
    state.model = !state.pullIncomplete;
    return Promise.resolve(Response.json({ status: "success" }));
  };
  return {
    events,
    state,
    host,
    restore() {
      globalThis.fetch = fetch;
    },
  };
}

Deno.test("available Ollama and Qwen are reused without prompts or setup actions", async () => {
  const fixture = setupFixture();
  try {
    fixture.state.online = true;
    fixture.state.model = true;
    assert.equal(await ensureOllama(fixture.host), "model-digest");
    assert.deepEqual(fixture.events, ["tags"]);
  } finally {
    fixture.restore();
  }
});

Deno.test("Ollama installation, persistent startup and model pull each require consent", async () => {
  const fixture = setupFixture();
  try {
    fixture.state.consent.push(true, true, true);
    assert.equal(await ensureOllama(fixture.host), "model-digest");
    const actions = fixture.events.filter((event) =>
      ["install", "start", "pull"].includes(event) ||
      event.startsWith("confirm:")
    );
    assert.equal(actions.length, 6);
    assert.match(actions[0], /^confirm:Install Ollama using winget/u);
    assert.equal(actions[1], "install");
    assert.match(actions[2], /^confirm:Start Ollama.*keep running/u);
    assert.equal(actions[3], "start");
    assert.match(actions[4], /^confirm:Download qwen3-embedding:0\.6b/u);
    assert.equal(actions[5], "pull");
  } finally {
    fixture.restore();
  }
});

Deno.test("installed but stopped Ollama starts after confirmation without reinstalling", async () => {
  const fixture = setupFixture();
  try {
    fixture.state.installed = true;
    fixture.state.model = true;
    fixture.state.consent.push(true);
    assert.equal(await ensureOllama(fixture.host), "model-digest");
    assert.equal(fixture.events.includes("install"), false);
    assert.equal(fixture.events.includes("start"), true);
    assert.equal(
      fixture.events.filter((event) => event.startsWith("confirm:")).length,
      1,
    );
  } finally {
    fixture.restore();
  }
});

Deno.test("installer-started service is reused and only missing Qwen is downloaded", async () => {
  const fixture = setupFixture();
  try {
    fixture.state.autoStart = true;
    fixture.state.consent.push(true, true);
    assert.equal(await ensureOllama(fixture.host), "model-digest");
    assert.equal(fixture.events.includes("start"), false);
    assert.equal(fixture.events.includes("pull"), true);
    assert.equal(
      fixture.events.filter((event) => event.startsWith("confirm:")).length,
      2,
    );
  } finally {
    fixture.restore();
  }
});

Deno.test("declining any setup step stops before its side effect", async () => {
  for (const step of ["install", "start", "pull"]) {
    const fixture = setupFixture();
    try {
      fixture.state.installed = step === "start";
      fixture.state.online = step === "pull";
      await assert.rejects(() => ensureOllama(fixture.host), /cancelled/u);
      assert.equal(fixture.events.includes(step), false);
      assert.equal(fixture.events.includes("install"), false);
      assert.equal(fixture.events.includes("start"), false);
      assert.equal(fixture.events.includes("pull"), false);
    } finally {
      fixture.restore();
    }
  }
});

Deno.test("setup failures are explicit and stop subsequent actions", async () => {
  for (const step of ["install", "start", "pull"]) {
    const fixture = setupFixture();
    try {
      fixture.state.installed = step === "start";
      fixture.state.online = step === "pull";
      fixture.state.installFails = step === "install";
      fixture.state.startFails = step === "start";
      fixture.state.pullFails = step === "pull";
      fixture.state.consent.push(true);
      await assert.rejects(
        () => ensureOllama(fixture.host),
        /installer failed|startup failed|503/u,
      );
      if (step === "install") {
        assert.equal(fixture.events.includes("start"), false);
      }
      if (step !== "pull") assert.equal(fixture.events.includes("pull"), false);
    } finally {
      fixture.restore();
    }
  }
});

Deno.test("HTTP and malformed model-list errors never trigger installation", async () => {
  for (const failure of ["httpError", "malformed"] as const) {
    const fixture = setupFixture();
    try {
      fixture.state.online = true;
      fixture.state[failure] = true;
      await assert.rejects(
        () => ensureOllama(fixture.host),
        /500|invalid model list/u,
      );
      assert.equal(
        fixture.events.some((event) => event.startsWith("confirm:")),
        false,
      );
    } finally {
      fixture.restore();
    }
  }
});

Deno.test("a successful pull must actually make the requested model available", async () => {
  const fixture = setupFixture();
  try {
    fixture.state.online = true;
    fixture.state.pullIncomplete = true;
    fixture.state.consent.push(true);
    await assert.rejects(
      () => ensureOllama(fixture.host),
      /missing after download/u,
    );
    assert.equal(fixture.events.filter((event) => event === "pull").length, 1);
  } finally {
    fixture.restore();
  }
});

Deno.test("noninteractive semantic setup requests permission without installing", async () => {
  const fixture = setupFixture();
  const isTerminal = Deno.stdin.isTerminal;
  try {
    fixture.state.online = true;
    Deno.stdin.isTerminal = () => false;
    await assert.rejects(() => ensureOllama(), /Interactive confirmation/u);
    assert.deepEqual(fixture.events, ["tags"]);
  } finally {
    Deno.stdin.isTerminal = isTerminal;
    fixture.restore();
  }
});
