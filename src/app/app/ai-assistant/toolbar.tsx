// AI Assistant toolbar (client component): the single toolbar row
// (matter picker + tool picker) submits the GET form on change, so
// switching matter or tool reloads the page server-side with the new
// selection. Kept separate because the page itself is a server
// component and cannot carry event handlers.
"use client";

export function AssistantToolbar({
  matters,
  matterId,
  tool,
}: {
  matters: { id: string; reference: string; title: string }[];
  matterId: string | null;
  tool: string;
}) {
  const tools = [
    { id: "ask", label: "Ask about a matter" },
    { id: "documents", label: "Document reading" },
    { id: "draft", label: "Drafting" },
    { id: "dates", label: "Date suggestions" },
  ];
  return (
    <form method="get" className="mt-4 flex gap-2">
      <select
        name="matterId"
        defaultValue={matterId ?? ""}
        onChange={(e) => e.currentTarget.form?.requestSubmit()}
        className="h-10 min-w-0 flex-1 rounded-[8px] border border-[#d9dee6] bg-white px-2 text-[15px] text-[#1a2233]"
        aria-label="Matter"
      >
        {matters.map((m) => (
          <option key={m.id} value={m.id}>
            {m.reference} — {m.title}
          </option>
        ))}
      </select>
      <select
        name="tool"
        defaultValue={tool}
        onChange={(e) => e.currentTarget.form?.requestSubmit()}
        className="h-10 min-w-0 flex-1 rounded-[8px] border border-[#d9dee6] bg-white px-2 text-[15px] text-[#1a2233]"
        aria-label="Tool"
      >
        {tools.map((t) => (
          <option key={t.id} value={t.id}>
            {t.label}
          </option>
        ))}
      </select>
    </form>
  );
}
