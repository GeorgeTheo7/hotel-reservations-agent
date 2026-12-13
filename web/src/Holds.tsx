import { useEffect, useState } from "react";

import { ApiError } from "./api";
import { hotelTime } from "./emails";
import { bookingLabel, bookingRefusal, cancelBooking, confirmHold, euros, fetchHolds, releaseHold } from "./ownerActions";
import { Link } from "./router";
import type { Booking } from "./types";

// D22: a hold past expires_at no longer blocks availability, but stays `hold` until an
// approval or the tidy-up job flips it, so confirming it still works until then.
export const PAST_EXPIRY =
  "Expired: the room is no longer reserved and another booking can take it. Deposit received still works until then.";

type Action = "confirm" | "release" | "cancel";

/** Every action asks first, naming guest, room and dates: none can be undone (states.md). */
const QUESTION: Record<Action, (b: Booking) => string> = {
  confirm: (b) =>
    `Deposit received from ${bookingLabel(b)}? The hold becomes a confirmed booking; after that it can only be cancelled.`,
  release: (b) => `Release the hold for ${bookingLabel(b)}? The room becomes free for others. Nothing is sent to the guest.`,
  cancel: (b) =>
    `Cancel the booking for ${bookingLabel(b)}? The room becomes free for others. Nothing is sent to the guest: tell them yourself.`,
};

const DONE: Record<Action, string> = {
  confirm: "Deposit received: the booking is confirmed.",
  release: "Hold released: the room is free again.",
  cancel: "Booking cancelled: the room is free again.",
};

const SEND: Record<Action, (id: number) => Promise<void>> = {
  confirm: confirmHold,
  release: releaseHold,
  cancel: cancelBooking,
};

const BUTTON: Record<Action, string> = {
  confirm: "Deposit received",
  release: "Release",
  cancel: "Cancel booking",
};

type State = { kind: "loading" } | { kind: "found"; bookings: Booking[] } | { kind: "failed" };

export function Holds({ onUnauthenticated }: { onUnauthenticated: () => void }) {
  const [state, setState] = useState<State>({ kind: "loading" });
  const [loads, setLoads] = useState(0);
  const [asking, setAsking] = useState<{ id: number; action: Action } | null>(null);
  const [notice, setNotice] = useState<{ kind: "done" | "refused"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let current = true;
    fetchHolds().then(
      (bookings) => {
        if (current) setState({ kind: "found", bookings });
      },
      (error: unknown) => {
        if (!current) return;
        if (error instanceof ApiError && error.status === 401) onUnauthenticated();
        else setState({ kind: "failed" });
      },
    );
    return () => {
      current = false;
    };
  }, [onUnauthenticated, loads]);

  async function act(booking: Booking, action: Action) {
    setBusy(true);
    try {
      await SEND[action](booking.id);
      setNotice({ kind: "done", text: DONE[action] });
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        onUnauthenticated();
        return;
      }
      setNotice({ kind: "refused", text: bookingRefusal(error) });
    } finally {
      setBusy(false);
      setAsking(null);
      setLoads((n) => n + 1);
    }
  }

  return (
    <section aria-labelledby="holds-title">
      <h1 id="holds-title">Holds and bookings</h1>
      {notice !== null && (
        <p className={notice.kind === "done" ? "notice" : "error"} role={notice.kind === "done" ? "status" : "alert"}>
          {notice.text}
        </p>
      )}
      {state.kind === "loading" && <p className="muted">Loading…</p>}
      {state.kind === "failed" && (
        <p className="error" role="alert">
          Could not load the holds.
        </p>
      )}
      {state.kind === "found" && state.bookings.length === 0 && <p className="muted">No holds and no bookings.</p>}
      {state.kind === "found" && state.bookings.length > 0 && (
        <ul className="emails">
          {sorted(state.bookings).map((b) => (
            <li key={b.id} className="email" aria-label={`Booking ${String(b.id)}`}>
              <p>
                <strong>{b.room_type_name}</strong>, room {b.room_id}, {b.check_in} to {b.check_out} · {euros(b.price_cents)}{" "}
                <span className="badge">{b.status === "hold" ? "Hold" : "Confirmed"}</span>
              </p>
              <p className="muted">
                {b.email_id !== null && b.guest_address !== null ? (
                  <Link to={`/emails/${String(b.email_id)}`}>{b.guest_address}</Link>
                ) : (
                  "No email"
                )}
                {b.status === "hold" && b.expires_at !== null && (
                  <>
                    {" · held until "}
                    <time dateTime={b.expires_at}>{hotelTime(b.expires_at)}</time>
                  </>
                )}
              </p>
              {b.past_expiry && <p className="badge overdue">{PAST_EXPIRY}</p>}
              {asking?.id === b.id ? (
                <div role="alertdialog" aria-label={`Confirm: ${BUTTON[asking.action]}`} className="confirm">
                  <p>{QUESTION[asking.action](b)}</p>
                  <button type="button" disabled={busy} onClick={() => void act(b, asking.action)}>
                    Yes, {BUTTON[asking.action].toLowerCase()}
                  </button>{" "}
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      setAsking(null);
                    }}
                  >
                    No
                  </button>
                </div>
              ) : (
                <p>
                  {(b.status === "hold" ? (["confirm", "release"] as const) : (["cancel"] as const)).map((action) => (
                    <button
                      key={action}
                      type="button"
                      onClick={() => {
                        setAsking({ id: b.id, action });
                      }}
                    >
                      {BUTTON[action]}
                    </button>
                  ))}
                </p>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** Holds first (they need the owner), then confirmed bookings; each by check-in. */
function sorted(bookings: Booking[]): Booking[] {
  const rank = (b: Booking) => (b.status === "hold" ? 0 : 1);
  return [...bookings].sort((a, b) => rank(a) - rank(b) || a.check_in.localeCompare(b.check_in) || a.room_id - b.room_id);
}
