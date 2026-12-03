import Link from "next/link";

export default function SharedNotFoundPage() {
  return (
    <main
      id="main-content"
      tabIndex={-1}
      className="mx-auto flex min-h-screen max-w-xl flex-col items-center justify-center px-6 py-12 text-center"
    >
      <div className="w-full rounded-xl border border-slate-200 bg-white p-8 shadow-xs">
        <p className="text-xs font-semibold tracking-wide text-slate-500 uppercase">Vinxa Live</p>
        <h1 className="mt-2 text-xl font-semibold text-slate-900">
          This link is no longer available
        </h1>
        <p className="mt-2 text-sm text-slate-600">
          The shared notes link may have been revoked or permanently deleted by the meeting owner.
        </p>
        <Link
          href="/"
          className="mt-6 inline-flex rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900"
        >
          Go to Vinxa Live
        </Link>
      </div>
    </main>
  );
}
