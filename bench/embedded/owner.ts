import router, { RedisDO } from "../../bridge/worker";
import { decodeUtf8, encodeUtf8 } from "../../src/types";
import app, { type AppEnv } from "./app";

export class BenchmarkDB extends RedisDO {
  async lookup(key: string, depth: 1 | 3) {
    if (depth !== 1 && depth !== 3) throw new Error("Invalid lookup depth");
    try {
      for (let i = 0; i < depth; i++) {
        const response = this.executor.request([[encodeUtf8("GET"), encodeUtf8(key)]], Date.now(), false);
        const item = response.kind === "array" && response.value[0];
        if (!item || item.kind !== "bulk") throw new Error("Expected GET hit");
        key = decodeUtf8(item.value);
      }
      return key;
    } finally {
      await this.expiry.flush();
    }
  }
}

export default {
  fetch(request, env) {
    if (["/", "/pipeline"].includes(new URL(request.url).pathname)) return router.fetch(request, env);
    return app.fetch(request, env);
  },
} satisfies ExportedHandler<AppEnv>;
