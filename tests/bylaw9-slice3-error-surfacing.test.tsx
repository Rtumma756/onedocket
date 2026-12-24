// @vitest-environment jsdom
// SecurCase Slice 3 UAT fix (Dec 23, 2026): a 9-digit credit account
// was refused by the core (masked-only rule) but the refusal was
// silent in the browser — the error summary sat at the top of a long
// form (off-screen on a 390px phone when tapping submit at the
// bottom), carried no alert role/focus, and the block code never
// became a field error beside the credit-account input. These tests
// pin the whole refusal path: core block -> field errors -> visible,
// focused alert above the submit button, values retained.
import { describe, it, expect, afterEach } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  Slice3BlockError, createRequisition, emptySlice3State,
  slice3FieldErrors, type Slice3Actor,
} from "../src/lib/services/trust-slice3-core";
import { ActionForm, FormFieldError } from "../src/components/ui/forms";
import type { ActionState } from "../src/lib/action-helpers";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const clerk: Slice3Actor = { userId: "clerk", isLicensee: false, roles: ["Law Clerk"] };

describe("9-digit credit account refusal (core)", () => {
  it("blocks, names the fix in plain language, and saves nothing", () => {
    const state = emptySlice3State();
    let err: unknown;
    try {
      createRequisition(state, "org-1", clerk, {
        mode: "dual", method: "wire", amountCents: 50_000n,
        debitAccountId: "acct-1", creditInstitution: "Example Bank",
        creditAccountMasked: "123456789", creditAccountHolder: "Payee",
        clientId: "client-1", matterId: "matter-1", purposeCode: "client_payment",
      }, new Date("2026-12-14T15:00:00.000Z"));
    } catch (e) { err = e; }
    expect(err).toBeInstanceOf(Slice3BlockError);
    expect((err as Slice3BlockError).code).toBe("masked");
    expect((err as Error).message).toMatch(/last 4 digits/);
    expect((err as Error).message).toMatch(/never.*full account number/i);
    expect(state.requisitions).toHaveLength(0);
  });

  it("maps the masked block to the credit-account field error", () => {
    const fe = slice3FieldErrors("masked", "Enter only the last 4 digits.");
    expect(fe.creditAccountMasked).toBe("Enter only the last 4 digits.");
    // Same code guards the confirmation masked fields.
    expect(fe.destinationAccountMasked).toBeDefined();
    expect(fe.debitAccountMasked).toBeDefined();
    expect(slice3FieldErrors("amount", "x")).toEqual({ amount: "x" });
    expect(slice3FieldErrors("overdraw", "x")).toEqual({});
  });
});

let root: Root | null = null;
let container: HTMLDivElement | null = null;
afterEach(() => {
  if (root) act(() => { root!.unmount(); });
  root = null;
  container?.remove();
  container = null;
});

describe("refusal is visible in the form (ActionForm)", () => {
  it("shows a focused alert above submit, field error beside the input, values retained", async () => {
    const message = "Not saved — enter only the last 4 digits of the credit account. Never enter the full account number.";
    const action = async (_p: ActionState, _fd: FormData): Promise<ActionState> => ({
      ok: false, error: message,
      fieldErrors: slice3FieldErrors("masked", message),
    });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root!.render(
        <ActionForm action={action} submitLabel="Create draft requisition">
          <label htmlFor="f9-inst">Credit institution</label>
          <input name="creditInstitution" id="f9-inst" defaultValue="Example Bank" />
          <label htmlFor="f9-masked">Credit account (last 4 only)</label>
          <input name="creditAccountMasked" id="f9-masked" defaultValue="123456789" />
          <FormFieldError name="creditAccountMasked" />
          <label htmlFor="f9-holder">Credit account holder</label>
          <input name="creditAccountHolder" id="f9-holder" defaultValue="Payee" />
        </ActionForm>,
      );
    });
    const form = container.querySelector("form")!;
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    // Visible alert with the plain-language refusal, focused so a
    // phone user / screen reader lands on it instead of silence.
    const alert = container.querySelector('[role="alert"]');
    expect(alert).not.toBeNull();
    expect(alert!.textContent).toContain("last 4 digits");
    expect(document.activeElement).toBe(alert);
    // Alert sits above the submit button (where the user tapped),
    // not only at the top of a long form.
    const button = container.querySelector('button[type="submit"]')!;
    expect(alert!.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // Field error beside the offending input + aria wiring.
    const masked = container.querySelector<HTMLInputElement>("#f9-masked")!;
    expect(masked.getAttribute("aria-invalid")).toBe("true");
    const describedBy = masked.getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    expect(document.getElementById(describedBy!)?.textContent).toContain("last 4 digits");
    // Submitted values retained for correction.
    expect(masked.value).toBe("123456789");
    expect(container.querySelector<HTMLInputElement>("#f9-inst")!.value).toBe("Example Bank");
    expect(container.querySelector<HTMLInputElement>("#f9-holder")!.value).toBe("Payee");
  });
});
