"use client";

// Error surface (Premium Batch 1) — names the problem plainly and
// offers one recovery action. No error details are shown to the user.
export default function ErrorPage({ reset }: { error: Error; reset: () => void }) {
  return (
    <div className="sc-ambient flex min-h-screen items-center justify-center px-4 py-16">
      <div className="sc-soft w-full max-w-[480px] rounded-[20px] border border-[#d9dee6]/80 bg-white p-6 text-center sm:p-8">
        <span aria-hidden="true" className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-[16px] bg-[#fdf3d7] text-[22px] text-[#8a5a00]">
          !
        </span>
        <h1 className="text-[24px] tracking-tight">Something went wrong</h1>
        <p className="mt-2 text-[15px] text-[#5b6577]">
          This page could not be loaded. Your work is not lost — try again, or go back and reopen it.
        </p>
        <button
          type="button"
          onClick={reset}
          className="mt-6 inline-flex min-h-[44px] items-center justify-center rounded-full bg-[#1d4ed8] px-5 text-[15px] font-semibold text-white shadow-[0_6px_18px_-8px_rgba(29,78,216,0.55)] transition-colors hover:bg-[#1e40af]"
        >
          Try again
        </button>
      </div>
    </div>
  );
}
