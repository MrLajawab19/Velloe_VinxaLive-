import { buildApp } from "./app.js";
import { loadEnv } from "./env.js";
import { createLlmProvider, createSttProvider } from "./providers/factory.js";

async function main(): Promise<void> {
  const env = loadEnv();
  const stt = createSttProvider(env);
  const llm = createLlmProvider(env);
  const app = await buildApp(env);

  app.log.info(
    { sttProvider: stt.name, llmProvider: llm.name, webOrigin: env.WEB_ORIGIN },
    "Vinxa Live server initialized",
  );

  await app.listen({ port: env.PORT, host: "0.0.0.0" });
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
