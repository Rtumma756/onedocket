import Link from "next/link";

// Not-found surface (Premium Batch 1) — one explanation, one next step.
export default function NotFound() {
  return (
    <div className="sc-ambient flex min-h-screen items-center justify-center px-4 py-16">
      <div className="sc-soft w-full max-w-[480px] rounded-[20px] border border-[#d9dee6]/80 bg-white p-6 text-center sm:p-8">
        <span aria-hidden="true" className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-[16px] bg-[#eef4ff] text-[20px] font-bold text-[#1d4ed8]">
          ?
        </span>
        <h1 className="text-[24px] tracking-tight">Page not found</h1>
        <p className="mt-2 text-[15px] text-[#5b6577]">
          The page you are looking for does not exist, or it has moved.
        </p>
        <Link
          href="/"
          className="mt-6 inline-flex min-h-[44px] items-center justify-center rounded-full bg-[#1d4ed8] px-5 text-[15px] font-semibold text-white shadow-[0_6px_18px_-8px_rgba(29,78,216,0.55)] transition-colors hover:bg-[#1e40af] hover:no-underline"
        >
          Go to SecurCase home
        </Link>
      </div>
    </div>
  );
}
