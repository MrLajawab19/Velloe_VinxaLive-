"use client";

import { HealthResponseSchema } from "@vinxa/shared";
import { useEffect, useState } from "react";

const API_BASE_URL = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:4000";

type HealthState =
  { status: "loading" } | { status: "connected" } | { status: "error"; message: string };

export default function HomePage() {
  const [health, setHealth] = useState<HealthState>({ status: "loading" });

  useEffect(() => {
    const controller = new AbortController();

    async function checkHealth() {
      try {
        const res = await fetch(`${API_BASE_URL}/api/health`, {
          signal: controller.signal,
        });
        if (!res.ok) {
          setHealth({
            status: "error",
            message: `Health check failed with status ${res.status}`,
          });
          return;
        }
        const parsed = HealthResponseSchema.safeParse(await res.json());
        if (!parsed.success) {
          setHealth({
            status: "error",
            message: "Unexpected health response format",
          });
          return;
        }
        setHealth({ status: "connected" });
      } catch (err) {
        if (controller.signal.aborted) {
          return;
        }
        setHealth({
          status: "error",
          message: err instanceof Error ? err.message : "Failed to reach server",
        });
      }
    }

    void checkHealth();
    return () => controller.abort();
  }, []);

  return (
    <main className="mx-auto flex min-h-screen max-w-2xl flex-col items-center justify-center p-6">
      <h1 className="text-3xl font-semibold tracking-tight">Vinxa Live</h1>
      <div className="mt-4 rounded-lg border border-slate-200 bg-white px-5 py-3 shadow-sm">
        {health.status === "loading" && (
          <p className="text-sm text-slate-600">Checking server connection...</p>
        )}
        {health.status === "connected" && (
          <p className="text-sm font-medium text-emerald-700">Server connected</p>
        )}
        {health.status === "error" && (
          <p className="text-sm font-medium text-red-700">Error: {health.message}</p>
        )}
      </div>
    </main>
  );
}
