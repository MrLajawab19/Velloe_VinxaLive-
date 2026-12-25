import { buildApp, getAppBotManager } from "./app.js";
import { buildWebhookIngressApp } from "./bot/webhook-ingress.js";
import { loadEnv } from "./env.js";
import { createLlmProvider, createSttProvider } from "./providers/factory.js";

async function main(): Promise<void> {
  const env = loadEnv();
  const stt = createSttProvider(env);
  const llm = createLlmProvider(env);
  const app = await buildApp(env);

  app.log.info(
    {
      sttProvider: stt.name,
      llmProvider: llm.name,
      botProvider: env.BOT_PROVIDER,
      webOrigin: env.WEB_ORIGIN,
    },
    "Vinxa Live server initialized",
  );

  await app.listen({ port: env.PORT, host: "0.0.0.0" });

  let ingressApp: Awaited<ReturnType<typeof buildWebhookIngressApp>> | null = null;
  if (env.BOT_PROVIDER === "recall") {
    const botManager = getAppBotManager(app);
    if (botManager) {
      ingressApp = await buildWebhookIngressApp({
        botManager,
        webhookSecret: env.RECALL_WEBHOOK_SECRET,
      });
      await ingressApp.listen({ port: env.WEBHOOK_INGRESS_PORT, host: "127.0.0.1" });
      app.log.info(
        {
          ingressPort: env.WEBHOOK_INGRESS_PORT,
          allowedRoute: "POST /api/webhooks/recall",
          realtimeWebhooksConfigured: Boolean(env.PUBLIC_WEBHOOK_URL.trim()),
        },
        "Restricted Recall webhook ingress listening",
      );
    }
  }

  const shutdown = async () => {
    if (ingressApp) {
      await ingressApp.close().catch(() => {});
    }
    await app.close().catch(() => {});
    process.exit(0);
  };
  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
