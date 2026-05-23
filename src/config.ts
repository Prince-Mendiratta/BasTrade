// Loads configuration from the environment. Bun auto-loads `.env`.
// Secrets live here only; never hard-code them elsewhere.

export const config = {
  port: Number(process.env.PORT ?? 8080),
  dbPath: process.env.DB_PATH ?? "./data/bastrade.db",
  webhookSecret: process.env.WEBHOOK_SECRET ?? "",
  dashboardPassword: process.env.DASHBOARD_PASSWORD ?? "",
  sessionSecret: process.env.SESSION_SECRET ?? "",
  kite: {
    apiKey: process.env.KITE_API_KEY ?? "",
    apiSecret: process.env.KITE_API_SECRET ?? "",
    redirectUrl: process.env.KITE_REDIRECT_URL ?? "",
  },
} as const;
