// Matter page — completed-activity actions (calendar BUG-2 fix).
// A completed activity can be reopened (back to scheduled) or deleted
// from here as well as from the calendar edit panel. Same permission
// checks as every other activity edit run server-side (docket.write +
// matter access); these buttons are only rendered when the viewer may
// write to the calendar. Deletes and reopens are audited.
"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/primitives";
import { deleteActivityAction, reopenActivityAction } from "@/app/app/calendar/actions";

export default function MatterActivityActions({
  activityId,
  title,
  status,
}: {
  activityId: string;
  title: string;
  status: string;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const run = async (fn: (id: string) => Promise<{ ok: boolean; error?: string; message?: string }>, confirmText?: string) => {
    if (confirmText && !window.confirm(confirmText)) return;
    setBusy(true);
    setError(null);
    const res = await fn(activityId);
    setBusy(false);
    if (!res.ok) {
      setError(res.error ?? "That did not save — nothing was changed.");
      return;
    }
    router.refresh();
  };

  return (
    <span className="flex flex-wrap items-center gap-2">
      {status === "completed" && (
        <Button
          type="button"
          variant="secondary"
          disabled={busy}
          onClick={() => run(reopenActivityAction)}
        >
          {busy ? "Working…" : "Reopen"}
        </Button>
      )}
      <Button
        type="button"
        variant="danger"
        disabled={busy}
        onClick={() =>
          run(
            deleteActivityAction,
            status === "completed"
              ? `Delete the completed activity “${title}”? The delete is recorded in the audit log, but the activity itself will be gone.`
              : `Delete “${title}”? This cannot be undone.`,
          )
        }
      >
        {busy ? "Working…" : "Delete"}
      </Button>
      {error && <span className="text-[13px] text-[#b42318]">{error}</span>}
    </span>
  );
}
