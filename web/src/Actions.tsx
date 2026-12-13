import { useState } from "react";

import { approve, approveQuestion, closeEmail, edit, refusal, reject, reopenEmail, warningsOf } from "./ownerActions";
import { ApiError } from "./api";
import { hotelTime } from "./emails";
import type { ActionWarning, EmailDetail } from "./types";

/** A message for the owner after an action, kept across the reload that follows. */
export interface Notice {
  kind: "done" | "refused";
  text: string;
}

interface Props {
  email: EmailDetail;
  /** The action ended (done or refused): show the notice and reload the email. */
  onDone: (notice: Notice) => void;
  onUnauthenticated: () => void;
  now?: () => Date;
}

type Step =
  | { kind: "idle" }
  | { kind: "confirmApprove" }
  | { kind: "warnings"; warnings: ActionWarning[] }
  | { kind: "confirmReject" }
  | { kind: "editing"; text: string };

/** The buttons docs/states.md allows for this email; the server checks again. */
export function Actions({ email, onDone, onUnauthenticated, now = () => new Date() }: Props) {
  const [step, setStep] = useState<Step>({ kind: "idle" });
  const [busy, setBusy] = useState(false);
  const draft = email.draft;
  const current = draft?.versions.at(-1);
  const pending = draft !== null && current !== undefined && draft.status === "pending_approval";

  async function run(action: () => Promise<string>, after: Step = { kind: "idle" }) {
    setBusy(true);
    try {
      const text = await action();
      setStep(after);
      onDone({ kind: "done", text });
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        onUnauthenticated();
        return;
      }
      const warnings = warningsOf(error);
      if (warnings !== null) {
        setStep({ kind: "warnings", warnings });
        return;
      }
      setStep({ kind: "idle" });
      onDone({ kind: "refused", text: refusal(error) });
    } finally {
      setBusy(false);
    }
  }

  if (pending) {
    const approveNow = (confirm: boolean) =>
      run(async () => {
        const result = await approve(draft.id, current.version, confirm);
        return result.hold_until === null
          ? `Approved: the reply to ${email.from_address} is in the outbox.`
          : `Approved: the reply to ${email.from_address} is in the outbox; rooms held until ${hotelTime(result.hold_until)}.`;
      });
    return (
      <section aria-label="Actions" className="actions">
        {step.kind === "idle" && (
          <p>
            <button type="button" onClick={() => { setStep({ kind: "confirmApprove" }); }}>
              Approve and send
            </button>{" "}
            <button type="button" onClick={() => { setStep({ kind: "editing", text: current.body }); }}>
              Edit
            </button>{" "}
            <button type="button" onClick={() => { setStep({ kind: "confirmReject" }); }}>
              Reject
            </button>
          </p>
        )}
        {step.kind === "confirmApprove" && (
          <div role="alertdialog" aria-label="Confirm sending" className="confirm">
            <p>{approveQuestion(email.from_address, draft.offers, now())}</p>
            <button type="button" disabled={busy} onClick={() => void approveNow(false)}>
              Send
            </button>{" "}
            <button type="button" disabled={busy} onClick={() => { setStep({ kind: "idle" }); }}>
              Cancel
            </button>
          </div>
        )}
        {step.kind === "warnings" && (
          <div role="alertdialog" aria-label="Warnings to confirm" className="confirm">
            <p>This version did not pass every check. Send it anyway?</p>
            <ul>
              {step.warnings.map((w) => (
                <li key={w.check}>{w.message}</li>
              ))}
            </ul>
            <button type="button" disabled={busy} onClick={() => void approveNow(true)}>
              Send anyway
            </button>{" "}
            <button type="button" disabled={busy} onClick={() => { setStep({ kind: "idle" }); }}>
              Cancel
            </button>
          </div>
        )}
        {step.kind === "confirmReject" && (
          <div role="alertdialog" aria-label="Confirm rejecting" className="confirm">
            <p>Reject this draft? Nothing is sent and no room is held; the email is closed and you reply by hand.</p>
            <button
              type="button"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  await reject(draft.id);
                  return "Rejected: nothing was sent. Reply to the guest by hand.";
                })
              }
            >
              Reject
            </button>{" "}
            <button type="button" disabled={busy} onClick={() => { setStep({ kind: "idle" }); }}>
              Cancel
            </button>
          </div>
        )}
        {step.kind === "editing" && (
          <EditForm
            text={step.text}
            busy={busy}
            onChange={(text) => { setStep({ kind: "editing", text }); }}
            onCancel={() => { setStep({ kind: "idle" }); }}
            onSave={() => void save(step.text)}
          />
        )}
      </section>
    );
  }

  async function save(text: string) {
    if (draft === null || current === undefined) return;
    setBusy(true);
    try {
      const result = await edit(draft.id, text, current.version);
      const checks = [...(result.price_warning === null ? [] : [result.price_warning]), ...result.warnings];
      setStep({ kind: "idle" });
      onDone({
        kind: "done",
        text:
          checks.length === 0
            ? `Saved as version ${String(result.version)}.`
            : `Saved as version ${String(result.version)}. It needs confirming before sending: ${checks.join("; ")}.`,
      });
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        onUnauthenticated();
        return;
      }
      if (error instanceof ApiError && error.code === "stale_version") {
        // D67: the owner's text is kept in the editor; saving again makes it the version
        // after the newer one, which the reload now shows above.
        onDone({ kind: "refused", text: `${refusal(error)} Your text is kept in the editor.` });
        return;
      }
      setStep({ kind: "idle" });
      onDone({ kind: "refused", text: refusal(error) });
    } finally {
      setBusy(false);
    }
  }

  if (email.status === "escalated" || email.status === "expired") {
    return (
      <section aria-label="Actions" className="actions">
        <button
          type="button"
          disabled={busy}
          onClick={() =>
            void run(async () => {
              await closeEmail(email.id);
              return "Marked as handled.";
            })
          }
        >
          Mark as handled
        </button>
      </section>
    );
  }

  if (email.status === "set_aside") {
    return (
      <section aria-label="Actions" className="actions">
        <button
          type="button"
          disabled={busy}
          onClick={() =>
            void run(async () => {
              await reopenEmail(email.id);
              return "Moved to escalated (not spam): reply by hand.";
            })
          }
        >
          Not spam
        </button>
      </section>
    );
  }

  return null;
}

function EditForm(props: {
  text: string;
  busy: boolean;
  onChange: (text: string) => void;
  onCancel: () => void;
  onSave: () => void;
}) {
  return (
    <form
      aria-label="Edit the draft"
      onSubmit={(event) => {
        event.preventDefault();
        props.onSave();
      }}
    >
      <label htmlFor="draft-text">Your version of the reply</label>
      <textarea id="draft-text" rows={14} value={props.text} onChange={(e) => { props.onChange(e.target.value); }} />
      <button type="submit" disabled={props.busy || props.text.trim() === ""}>
        Save as a new version
      </button>{" "}
      <button type="button" disabled={props.busy} onClick={props.onCancel}>
        Cancel
      </button>
    </form>
  );
}
