import { startDenoUI } from "@timepp/dui";
import { createAPI } from "./api.ts";

if (import.meta.main) {
  try {
    if (Deno.args.length !== 1 || !Deno.args[0].trim()) {
      throw new Error(
        'Usage: deno task gui "<book.seb | directory | database>"',
      );
    }
    const path = Deno.realPathSync(Deno.args[0]);
    const api = createAPI(path);
    await startDenoUI({
      appName: `lsearch-reader:${path}`,
      title: `lsearch · ${path}`,
      ui: new URL("./index.html", import.meta.url),
      api,
      appMode: true,
      browser: "edge",
      closeWhenNoClients: true,
    });
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    Deno.exitCode = 1;
  }
}
