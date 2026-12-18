// Loading surface (Premium Batch 1, QA D3) — lives INSIDE the signed-in
// app shell (src/app/app/layout.tsx), so the glass side/bottom nav and
// top bar stay mounted while a route loads; only the content column
// shows this token-matched skeleton. (The previous root-level
// src/app/loading.tsx replaced the whole shell.) Skeletons never look
// like active controls; motion respects prefers-reduced-motion.
export default function Loading() {
  return (
    <div aria-busy="true">
      <div className="h-4 w-32 animate-pulse rounded-full bg-[#dbe4f3] motion-reduce:animate-none" />
      <div className="mt-4 h-9 w-3/4 max-w-[540px] animate-pulse rounded-[12px] bg-[#e3eaf6] motion-reduce:animate-none" />
      <div className="mt-3 h-4 w-1/2 max-w-[360px] animate-pulse rounded-full bg-[#eef1f6] motion-reduce:animate-none" />
      <div className="mt-8 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <div className="h-36 animate-pulse rounded-[20px] border border-[#d9dee6]/80 bg-white/80 motion-reduce:animate-none" />
        <div className="h-36 animate-pulse rounded-[20px] border border-[#d9dee6]/80 bg-white/80 motion-reduce:animate-none" />
        <div className="h-36 animate-pulse rounded-[20px] border border-[#d9dee6]/80 bg-white/80 motion-reduce:animate-none" />
        <div className="h-36 animate-pulse rounded-[20px] border border-[#d9dee6]/80 bg-white/80 motion-reduce:animate-none" />
      </div>
      <p className="mt-6 text-[13px] text-[#5b6577]">Loading…</p>
    </div>
  );
}
