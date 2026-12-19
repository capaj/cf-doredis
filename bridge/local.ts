import router from "./worker.js";
export { RedisDO } from "./do.js";

type LocalEnv = {
  DOREDIS_BINDING: string;
  DOREDIS_DATABASE_TOKENS: string;
} & Record<string, unknown>;

export default {
  fetch(request, env) {
    const binding = env[env.DOREDIS_BINDING] as DurableObjectNamespace | undefined;
    if (typeof binding?.getByName !== "function") return new Response("Missing Durable Object binding", {status: 503});
    return router.fetch(request, { DATABASE: binding, DOREDIS_DATABASE_TOKENS: env.DOREDIS_DATABASE_TOKENS });
  },
} satisfies ExportedHandler<LocalEnv>;
