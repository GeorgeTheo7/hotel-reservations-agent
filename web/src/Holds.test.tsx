import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { Holds, PAST_EXPIRY } from "./Holds";
import { type Answer, answer, fakeFetch } from "./test/fetch";
import bookingCancelled from "./test/fixtures/bookingCancelled";
import bookingConfirmed from "./test/fixtures/bookingConfirmed";
import bookingRefused from "./test/fixtures/bookingRefused";
import bookingReleased from "./test/fixtures/bookingReleased";
import holds from "./test/fixtures/holds";
import holdsLater from "./test/fixtures/holdsLater";
import type { Booking } from "./types";

function show(list: Booking[], ...after: Answer[]) {
  const sent = fakeFetch(answer(200, list), ...after);
  const onUnauthenticated = vi.fn();
  render(<Holds onUnauthenticated={onUnauthenticated} />);
  return { sent, onUnauthenticated };
}

const [hold] = holds;
if (hold === undefined) throw new Error("the holds fixture has no hold");
const confirmed: Booking = { ...hold, id: 9, status: "confirmed", expires_at: null, past_expiry: false };
const label = `${hold.guest_address}, room ${String(hold.room_id)} (${hold.room_type_name}), ${hold.check_in} to ${hold.check_out}`;

async function row(id: number) {
  return within(await screen.findByRole("listitem", { name: `Booking ${String(id)}` }));
}

describe("Holds page", () => {
  it("lists a hold with its guest, room, dates, price and expiry, and its buttons", async () => {
    const { sent } = show(holds);
    const r = await row(hold.id);
    expect(sent[0]?.url).toBe("/api/holds");
    expect(screen.getByRole("listitem", { name: `Booking ${String(hold.id)}` })).toHaveTextContent(
      "Sea View Double, room 201, 2027-06-01 to 2027-06-04 · €390.00",
    );
    expect(r.getByRole("link", { name: "anna@example.test" })).toHaveAttribute("href", "/emails/5");
    expect(r.getByText(/held until/)).toHaveTextContent("held until 3 Mar 2027, 11:00");
    expect(r.getAllByRole("button").map((b) => b.textContent)).toEqual(["Deposit received", "Release"]);
    expect(screen.queryByText(PAST_EXPIRY)).toBeNull();
  });

  it("marks a hold past its expiry (D22), and deposit received still works", async () => {
    show(holdsLater);
    const r = await row(hold.id);
    expect(r.getByText(PAST_EXPIRY)).toBeInTheDocument();
    expect(r.getByRole("button", { name: "Deposit received" })).toBeInTheDocument();
  });

  it("lists holds before confirmed bookings; a confirmed one can only be cancelled", async () => {
    show([confirmed, hold]);
    const items = await screen.findAllByRole("listitem");
    expect(items.map((i) => i.getAttribute("aria-label"))).toEqual([`Booking ${String(hold.id)}`, "Booking 9"]);
    expect((await row(9)).getAllByRole("button").map((b) => b.textContent)).toEqual(["Cancel booking"]);
  });

  it.each([
    ["Deposit received", "confirm", bookingConfirmed, "Deposit received from", "Deposit received: the booking is confirmed."],
    ["Release", "release", bookingReleased, "Release the hold for", "Hold released: the room is free again."],
  ] as const)("%s asks first, naming guest, room and dates", async (button, path, body, question, done) => {
    const { sent } = show(holds, answer(200, body), answer(200, holds));
    await userEvent.click((await row(hold.id)).getByRole("button", { name: button }));
    const dialog = screen.getByRole("alertdialog");
    expect(dialog).toHaveTextContent(`${question} ${label}?`);
    expect(sent).toHaveLength(1);
    await userEvent.click(within(dialog).getByRole("button", { name: /^Yes/ }));
    expect(sent[1]).toMatchObject({ url: `/api/bookings/${String(hold.id)}/${path}`, method: "POST" });
    expect(await screen.findByRole("status")).toHaveTextContent(done);
    expect(sent[2]?.url).toBe("/api/holds");
  });

  it("cancel booking asks first, then cancels", async () => {
    const { sent } = show([confirmed], answer(200, bookingCancelled), answer(200, []));
    await userEvent.click((await row(9)).getByRole("button", { name: "Cancel booking" }));
    expect(screen.getByRole("alertdialog")).toHaveTextContent("Cancel the booking for");
    await userEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: /^Yes/ }));
    expect(sent[1]).toMatchObject({ url: "/api/bookings/9/cancel", method: "POST" });
  });

  it("no sends nothing", async () => {
    const { sent } = show(holds);
    await userEvent.click((await row(hold.id)).getByRole("button", { name: "Deposit received" }));
    await userEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "No" }));
    expect(sent).toHaveLength(1);
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("a refused action says why and reloads", async () => {
    const { sent } = show(holds, answer(409, bookingRefused), answer(200, holds));
    await userEvent.click((await row(hold.id)).getByRole("button", { name: "Release" }));
    await userEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: /^Yes/ }));
    expect(await screen.findByRole("alert")).toHaveTextContent("This booking changed meanwhile");
    expect(sent[2]?.url).toBe("/api/holds");
  });

  it("says when there is nothing", async () => {
    show([]);
    expect(await screen.findByText("No holds and no bookings.")).toBeInTheDocument();
  });

  it("a 401 goes back to the login", async () => {
    fakeFetch(answer(401, { error: "unauthenticated" }));
    const onUnauthenticated = vi.fn();
    render(<Holds onUnauthenticated={onUnauthenticated} />);
    await vi.waitFor(() => {
      expect(onUnauthenticated).toHaveBeenCalled();
    });
  });
});
