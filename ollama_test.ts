import assert from "node:assert/strict";
import { ensureOllama, MODEL, type SetupHost } from "./ollama.ts";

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
