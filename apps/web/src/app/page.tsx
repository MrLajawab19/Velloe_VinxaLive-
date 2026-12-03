import type { Metadata } from "next";
import Link from "next/link";
import { LandingNav } from "../components/LandingNav";
import { Logo } from "../components/Logo";

export const metadata: Metadata = {
  title: "Vinxa Live — Open a tab. Start talking.",
  description:
    "Browser-based meeting notetaker for desktop Chrome and Edge with explicit consent before capture, live speaker-labeled transcripts, structured notes, keyword search, and grounded Q&A.",
};

const HOW_IT_WORKS_STEPS = [
  {
    step: "1",
    title: "Consent",
    description:
      "Confirm source-specific recording agreement before browser microphone or tab audio permissions open.",
  },
  {
    step: "2",
    title: "Record",
    description:
      "Capture microphone, shared browser tab audio, or both with a persistent status indicator and tab title.",
  },
  {
    step: "3",
    title: "Live transcript",
    description:
      "Stream partial updates and timestamped final lines labeled Speaker 1, Speaker 2 over WebSocket.",
  },
  {
    step: "4",
    title: "Notes",
    description:
      "Stop immediately while background jobs extract a title, summary, decisions, and action items.",
  },
  {
    step: "5",
    title: "Search & Ask",
    description:
      "Find recordings with SQLite FTS5 keyword search or ask grounded questions with cited transcript lines.",
  },
] as const;

const FEATURE_CARDS = [
  {
    title: "Mic, shared tab, or mixed audio",
    detail:
      "Downsamples browser audio in an AudioWorklet to 16 kHz mono PCM16LE and streams 100 ms chunks to the server.",
  },
  {
    title: "Speaker labels & per-meeting rename",
    detail:
      "Normalizes speaker tags cleanly during capture and lets you rename Speaker 1, Speaker 2 after stopping.",
  },
  {
    title: "Structured notes with owner checks",
    detail:
      "Generates summary, decisions, and action items in the background while removing action-item owners absent from the transcript.",
  },
  {
    title: "Neutralized Markdown & Unicode PDF",
    detail:
      "Exports clean .md reports and multi-page .pdf documents using bundled Noto Sans and Noto Sans Devanagari fonts.",
  },
  {
    title: "Revocable read-only share links",
    detail:
      "Creates 256-bit base64url read-only links (/shared/[token]) with no-store headers and one-click revocation.",
  },
  {
    title: "Local offline mock & Demo Mode",
    detail:
      "Runs end to end with local mock providers or an explicit Demo mode playback without calling external APIs.",
  },
] as const;

const PRIVACY_ITEMS = [
  {
    title: "Consent before capture",
    detail:
      "getUserMedia and getDisplayMedia never run until the operator confirms source-specific consent and the server stores consent_at.",
  },
  {
    title: "Persistent recording indicator",
    detail:
      "The recording screen keeps an active source badge, timer, and ● Recording browser tab title visible throughout capture.",
  },
  {
    title: "No audio stored on disk",
    detail:
      "Live audio frames stream directly to the configured speech provider; no audio upload route or disk recording store is enabled.",
  },
  {
    title: "Hard delete across all tables",
    detail:
      "Deleting a meeting removes its rows, segments, FTS5 search index, share token, any chat Q&A pairs citing it, and truncates WAL pages.",
  },
  {
    title: "Revocable share links & no login",
    detail:
      "Share links revoke immediately to HTTP 404. Vinxa Live has no authentication, so it is built for local or trusted-network use.",
  },
] as const;

const ROADMAP_ITEMS = [
  {
    title: "Meeting-bot join with real participant names",
    detail:
      "Joining external calls automatically as a meeting participant to capture calendar attendee names instead of generic Speaker N labels.",
  },
  {
    title: "Embedding-based semantic search",
    detail:
      "Vector similarity retrieval alongside existing SQLite FTS5 keyword search and term-overlap Q&A.",
  },
  {
    title: "User accounts and multi-tenant access",
    detail:
      "Authentication, personal workspaces, and per-user permissions for shared multi-team deployments.",
  },
] as const;

export default function LandingPage() {
  return (
    <div className="min-h-screen bg-slate-50 text-slate-900">
      <LandingNav />

      <main id="main-content" tabIndex={-1} className="mx-auto max-w-5xl px-4 sm:px-6">
        <section className="vx-fade-in grid gap-8 py-12 sm:py-16 lg:grid-cols-12 lg:items-center">
          <div className="space-y-5 lg:col-span-7">
            <div className="inline-flex items-center gap-2 rounded-full border border-slate-200 bg-white px-3 py-1 text-xs font-medium text-slate-700 shadow-xs">
              <span className="h-2 w-2 rounded-full bg-red-600" aria-hidden="true" />
              Desktop Chrome &amp; Edge · Built for local-first notes
            </div>
            <div className="flex items-center gap-3">
              <Logo size="lg" showWordmark={false} />
              <h1 className="text-3xl font-bold tracking-tight text-slate-950 sm:text-4xl lg:text-5xl">
                Vinxa Live
              </h1>
            </div>
            <p className="text-lg font-medium text-slate-800 sm:text-xl">
              Open a tab. Start talking. Leave every call with structured, searchable notes.
            </p>
            <p className="max-w-xl text-sm leading-relaxed text-slate-600 sm:text-base">
              A browser-based meeting notetaker that captures microphone or shared tab audio only
              after explicit consent, streams speaker-labeled transcripts live, and stores notes in
              local SQLite without saving raw audio to disk.
            </p>
            <div className="flex flex-wrap items-center gap-3 pt-1">
              <Link
                href="/dashboard"
                className="inline-flex items-center justify-center rounded-lg bg-slate-900 px-5 py-3 text-sm font-semibold text-white shadow-xs transition hover:bg-slate-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900"
              >
                Open dashboard
              </Link>
              <Link
                href="/record"
                className="inline-flex items-center justify-center rounded-lg bg-red-600 px-5 py-3 text-sm font-semibold text-white shadow-xs transition hover:bg-red-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-red-600"
              >
                Start recording
              </Link>
            </div>
          </div>

          <div
            aria-hidden="true"
            className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm lg:col-span-5"
          >
            <div className="flex items-center justify-between border-b border-slate-100 pb-3 text-xs font-medium text-slate-600">
              <span className="inline-flex items-center gap-1.5 text-red-700">
                <span className="h-2 w-2 rounded-full bg-red-600" />
                Live transcript preview
              </span>
              <span className="rounded bg-slate-100 px-2 py-0.5 font-mono text-[11px] text-slate-700">
                16 kHz PCM
              </span>
            </div>

            <div className="my-4 flex h-12 items-center justify-center gap-1.5 rounded-lg bg-slate-950 px-4">
              {[42, 76, 58, 92, 64, 84, 48, 88, 60, 74, 44, 68].map((pct, index) => (
                <span
                  key={index}
                  style={{
                    height: `${pct}%`,
                    animationDelay: `${index * 110}ms`,
                  }}
                  className="vx-wave-bar w-1.5 rounded-full bg-emerald-400"
                />
              ))}
            </div>

            <div className="space-y-2.5 text-xs leading-relaxed text-slate-700">
              <p>
                <span className="mr-1.5 font-mono text-slate-500">[00:05]</span>
                <span className="mr-1 font-semibold text-slate-900">Speaker 1:</span>
                Consent recorded before capture. Let&apos;s review Friday&apos;s release checklist.
              </p>
              <p>
                <span className="mr-1.5 font-mono text-slate-500">[00:18]</span>
                <span className="mr-1 font-semibold text-slate-900">Speaker 2:</span>I will finalize
                the export checks once the notes summary is ready.
              </p>
            </div>
          </div>
        </section>

        <section
          id="how-it-works"
          aria-labelledby="how-it-works-heading"
          className="scroll-mt-20 border-t border-slate-200 py-10 sm:py-12"
        >
          <h2
            id="how-it-works-heading"
            tabIndex={-1}
            className="text-2xl font-semibold tracking-tight text-slate-950 focus:outline-none"
          >
            How it works
          </h2>
          <p className="mt-2 max-w-2xl text-sm text-slate-600">
            Five clear steps from explicit permission to searchable notes.
          </p>
          <ol className="mt-6 grid gap-4 sm:grid-cols-2 lg:grid-cols-5">
            {HOW_IT_WORKS_STEPS.map((item) => (
              <li
                key={item.step}
                className="rounded-xl border border-slate-200 bg-white p-4 shadow-xs"
              >
                <span className="inline-flex h-6 w-6 items-center justify-center rounded-full bg-slate-900 text-xs font-semibold text-white">
                  {item.step}
                </span>
                <h3 className="mt-3 text-sm font-semibold text-slate-900">{item.title}</h3>
                <p className="mt-1.5 text-xs leading-relaxed text-slate-600">{item.description}</p>
              </li>
            ))}
          </ol>
        </section>

        <section
          id="features"
          aria-labelledby="features-heading"
          className="scroll-mt-20 border-t border-slate-200 py-10 sm:py-12"
        >
          <h2
            id="features-heading"
            tabIndex={-1}
            className="text-2xl font-semibold tracking-tight text-slate-950 focus:outline-none"
          >
            What is built today
          </h2>
          <p className="mt-2 max-w-2xl text-sm text-slate-600">
            Implemented in this workspace with local mock defaults and optional cloud speech or LLM
            keys configured strictly on the server.
          </p>
          <div className="mt-6 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {FEATURE_CARDS.map((card) => (
              <div
                key={card.title}
                className="rounded-xl border border-slate-200 bg-white p-5 shadow-xs"
              >
                <h3 className="text-sm font-semibold text-slate-900">{card.title}</h3>
                <p className="mt-2 text-xs leading-relaxed text-slate-600">{card.detail}</p>
              </div>
            ))}
          </div>
        </section>

        <section
          id="privacy"
          aria-labelledby="privacy-heading"
          className="scroll-mt-20 border-t border-slate-200 py-10 sm:py-12"
        >
          <h2
            id="privacy-heading"
            tabIndex={-1}
            className="text-2xl font-semibold tracking-tight text-slate-950 focus:outline-none"
          >
            Privacy and trust
          </h2>
          <p className="mt-2 max-w-2xl text-sm text-slate-600">
            Local-first controls documented honestly around real cloud provider boundaries. When
            configured with cloud providers, audio streams to the speech provider and transcript
            text or Ask passages are sent to the configured LLM provider.
          </p>
          <div className="mt-6 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {PRIVACY_ITEMS.map((item) => (
              <div
                key={item.title}
                className="rounded-xl border border-slate-200 bg-white p-5 shadow-xs"
              >
                <h3 className="text-sm font-semibold text-slate-900">{item.title}</h3>
                <p className="mt-2 text-xs leading-relaxed text-slate-600">{item.detail}</p>
              </div>
            ))}
          </div>
        </section>

        <section
          id="demo-mode"
          aria-labelledby="demo-mode-heading"
          className="scroll-mt-20 border-t border-slate-200 py-10"
        >
          <div className="rounded-xl border border-amber-200 bg-amber-50 p-6">
            <h2
              id="demo-mode-heading"
              tabIndex={-1}
              className="text-lg font-semibold text-amber-950 focus:outline-none"
            >
              Demo mode is clearly labeled simulated playback
            </h2>
            <p className="mt-2 text-sm leading-relaxed text-amber-900">
              Need an offline walkthrough without opening a microphone or calling external APIs?
              Demo mode plays scripted fixture utterances under local mock providers, pins a{" "}
              <span className="font-semibold">Demo (simulated), not your voice</span> banner, labels
              exports <span className="font-semibold">Simulated</span>, and stays isolated from live
              Ask Q&amp;A.
            </p>
          </div>
        </section>

        <section
          id="built-for"
          aria-labelledby="built-for-heading"
          className="scroll-mt-20 border-t border-slate-200 py-10 sm:py-12"
        >
          <h2
            id="built-for-heading"
            tabIndex={-1}
            className="text-2xl font-semibold tracking-tight text-slate-950 focus:outline-none"
          >
            Built for a team lead on back-to-back calls
          </h2>
          <p className="mt-2 max-w-2xl text-sm leading-relaxed text-slate-600">
            Designed so one operator can open a browser tab, record with explicit participant
            consent, hit stop between calls, verify decisions and action-item owners once notes
            finish, export or share a read-only link, and delete meetings permanently at any time.
          </p>
        </section>

        <section
          id="roadmap"
          aria-labelledby="roadmap-heading"
          className="scroll-mt-20 border-t border-slate-200 py-10 sm:py-12"
        >
          <div className="flex flex-wrap items-center gap-2.5">
            <h2
              id="roadmap-heading"
              tabIndex={-1}
              className="text-2xl font-semibold tracking-tight text-slate-950 focus:outline-none"
            >
              Coming next
            </h2>
            <span className="rounded-full border border-slate-300 bg-slate-100 px-2.5 py-0.5 text-xs font-semibold text-slate-700">
              Not available yet
            </span>
          </div>
          <p className="mt-2 max-w-2xl text-sm text-slate-600">
            Planned ideas intentionally outside the current hackathon build. None of these items are
            implemented yet.
          </p>
          <div className="mt-6 grid gap-4 sm:grid-cols-3">
            {ROADMAP_ITEMS.map((item) => (
              <div
                key={item.title}
                className="rounded-xl border border-dashed border-slate-300 bg-white p-5"
              >
                <span className="inline-block rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-semibold text-slate-700">
                  Not available yet
                </span>
                <h3 className="mt-2.5 text-sm font-semibold text-slate-900">{item.title}</h3>
                <p className="mt-1.5 text-xs leading-relaxed text-slate-600">{item.detail}</p>
              </div>
            ))}
          </div>
        </section>

        <section className="border-t border-slate-200 py-10 sm:py-12">
          <div className="flex flex-col items-start justify-between gap-4 rounded-2xl border border-slate-200 bg-white p-6 shadow-xs sm:flex-row sm:items-center sm:p-8">
            <div>
              <h2 className="text-xl font-semibold text-slate-950">Ready to run your notes?</h2>
              <p className="mt-1 text-sm text-slate-600">
                Open your recordings dashboard or start a consent-gated capture right away.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-3">
              <Link
                href="/dashboard"
                className="inline-flex items-center justify-center rounded-lg bg-slate-900 px-4 py-2.5 text-sm font-semibold text-white hover:bg-slate-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900"
              >
                Open dashboard
              </Link>
              <Link
                href="/record"
                className="inline-flex items-center justify-center rounded-lg bg-red-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-red-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-red-600"
              >
                Start recording
              </Link>
            </div>
          </div>
        </section>
      </main>

      <footer className="border-t border-slate-200 bg-white">
        <div className="mx-auto flex max-w-5xl flex-wrap items-center justify-between gap-4 px-4 py-6 text-xs text-slate-600 sm:px-6">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-semibold text-slate-900">Vinxa Live</span>
            <span>&middot;</span>
            <span>Escape Velocity Hackathon 2.0</span>
          </div>
          <nav aria-label="Footer links" className="flex flex-wrap items-center gap-4">
            <Link
              href="/dashboard"
              className="font-medium text-slate-700 hover:text-slate-950 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900"
            >
              Dashboard
            </Link>
            <Link
              href="/record"
              className="font-medium text-slate-700 hover:text-slate-950 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900"
            >
              Start recording
            </Link>
            <a
              href="#privacy"
              className="font-medium text-slate-700 hover:text-slate-950 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900"
            >
              Privacy
            </a>
            <a
              href="#roadmap"
              className="font-medium text-slate-700 hover:text-slate-950 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900"
            >
              Coming next
            </a>
          </nav>
        </div>
      </footer>
    </div>
  );
}
