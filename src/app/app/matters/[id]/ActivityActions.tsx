// Matter page — completed-activity actions (calendar BUG-2 fix).
// A completed activity can be reopened (back to scheduled) or deleted
// from here as well as from the calendar edit panel. Same permission
// checks as every other activity edit run server-side (docket.write +
// matter access); these buttons are only rendered when the viewer may
// write to the calendar. Deletes and reopens are audited.
//
// Delete confirmation is an IN-APP block, not window.confirm (Dec 8
// fix round): in the automated browser used for live UAT the native
// dialog is auto-dismissed (confirm returns false), so Delete clicks
// produced no dialog, no error and no deletion — indistinguishable
// from a dead button. A React confirm block cannot be auto-dismissed
// and leaves the choice visible on screen.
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
  const [confirmingDelete, setConfirmingDelete] = useState(false);

  const run = async (fn: (id: string) => Promise<{ ok: boolean; error?: string; message?: string }>) => {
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
      {!confirmingDelete ? (
        <Button type="button" variant="danger" disabled={busy} onClick={() => setConfirmingDelete(true)}>
          {busy ? "Working…" : "Delete"}
        </Button>
      ) : (
        <span className="flex flex-wrap items-center gap-2 rounded-[6px] border border-[#f0dfae] bg-[#fdf3d7] px-3 py-2 text-[13px] text-[#8a5a00]">
          <span>
            {status === "completed"
              ? `Delete the completed activity “${title}”? The delete is recorded in the audit log, but the activity itself will be gone.`
              : `Delete “${title}”? This cannot be undone.`}
          </span>
          <Button
            type="button"
            variant="danger"
            disabled={busy}
            onClick={() => {
              setConfirmingDelete(false);
              void run(deleteActivityAction);
            }}
          >
            Delete activity
          </Button>
          <Button type="button" variant="secondary" disabled={busy} onClick={() => setConfirmingDelete(false)}>
            Keep it
          </Button>
        </span>
      )}
      {error && <span className="text-[13px] text-[#b42318]">{error}</span>}
    </span>
  );
}
