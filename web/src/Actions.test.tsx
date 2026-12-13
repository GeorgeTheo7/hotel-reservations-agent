import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { Actions } from "./Actions";
import { EmailDetail } from "./EmailDetail";
import { type Answer, answer, fakeFetch } from "./test/fetch";
import approveExpired from "./test/fixtures/approveExpired";
import approveHeld from "./test/fixtures/approveHeld";
import approveInvalidated from "./test/fixtures/approveInvalidated";
import approveStale from "./test/fixtures/approveStale";
import approveWarnings from "./test/fixtures/approveWarnings";
import closed from "./test/fixtures/closed";
import detailAnswered from "./test/fixtures/detailAnswered";
import detailComplaint from "./test/fixtures/detailComplaint";
import detailEdited from "./test/fixtures/detailEdited";
import detailQuote from "./test/fixtures/detailQuote";
import detailSetAside from "./test/fixtures/detailSetAside";
import editWarnings from "./test/fixtures/editWarnings";
import rejected from "./test/fixtures/rejected";
import reopened from "./test/fixtures/reopened";
import type { EmailDetail as Detail } from "./types";

/** The detail screen with these answers after its first GET (each action reloads). */
function show(email: Detail, ...after: Answer[]) {
  const sent = fakeFetch(answer(200, email), ...after);
  const onUnauthenticated = vi.fn();
  render(<EmailDetail id={email.id} onUnauthenticated={onUnauthenticated} />);
  return { sent, onUnauthenticated };
}

const actions = () => within(screen.getByRole("region", { name: "Actions" }));
const button = (name: string) => screen.getByRole("button", { name });

async function approveConfirmed() {
  await userEvent.click(await screen.findByRole("button", { name: "Approve and send" }));
  await userEvent.click(button("Send"));
}

const quote = detailQuote.draft;

describe("Actions: which buttons (docs/states.md; the server decides)", () => {
  it("a pending draft: approve, edit, reject", async () => {
    show(detailQuote);
    await screen.findByRole("region", { name: "Actions" });
    expect(actions().getAllByRole("button").map((b) => b.textContent)).toEqual(["Approve and send", "Edit", "Reject"]);
  });

  it("an escalated email: mark as handled", async () => {
    show(detailComplaint);
    await screen.findByRole("region", { name: "Actions" });
    expect(actions().getAllByRole("button").map((b) => b.textContent)).toEqual(["Mark as handled"]);
  });

  it("a set-aside email: not spam", async () => {
    show(detailSetAside);
    await screen.findByRole("region", { name: "Actions" });
    expect(actions().getAllByRole("button").map((b) => b.textContent)).toEqual(["Not spam"]);
  });

  it("an answered email: none", async () => {
    show(detailAnswered);
    await screen.findByRole("heading", { level: 1 });
    expect(screen.queryByRole("region", { name: "Actions" })).toBeNull();
  });
});

describe("Approve", () => {
  it("asks first, naming the guest and the rooms held until when", async () => {
    const held = { ...detailQuote, draft: { ...quote, offers: quote.offers.map((o) => ({ ...o, hold: true })) } };
    render(
      <Actions
        email={held}
        onDone={vi.fn()}
        onUnauthenticated={vi.fn()}
        now={() => new Date("2027-03-01T09:00:00Z")}
      />,
    );
    await userEvent.click(button("Approve and send"));
    expect(screen.getByRole("alertdialog", { name: "Confirm sending" })).toHaveTextContent(
      "Send this reply to lena@example.test and hold 2 Standard Double rooms, 2027-08-16 to 2027-08-21 until 3 Mar 2027, 11:00?",
    );
  });

  it("says when no rooms will be held", async () => {
    show(detailQuote);
    await userEvent.click(await screen.findByRole("button", { name: "Approve and send" }));
    expect(screen.getByRole("alertdialog", { name: "Confirm sending" })).toHaveTextContent(
      "Send this reply to lena@example.test? No rooms will be held.",
    );
  });

  it("cancel sends nothing", async () => {
    const { sent } = show(detailQuote);
    await userEvent.click(await screen.findByRole("button", { name: "Approve and send" }));
    await userEvent.click(button("Cancel"));
    expect(sent).toHaveLength(1);
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("sends the version on screen, then says what happened and reloads", async () => {
    const { sent } = show(detailQuote, answer(200, approveHeld), answer(200, detailAnswered));
    await approveConfirmed();
    expect(await screen.findByRole("status")).toHaveTextContent(
      "Approved: the reply to lena@example.test is in the outbox; rooms held until 3 Mar 2027, 11:00.",
    );
    expect(sent[1]).toMatchObject({
      url: `/api/drafts/${String(quote.id)}/approve`,
      method: "POST",
      body: { version: 1, confirm_warnings: false },
    });
    expect(sent[2]?.url).toBe(`/api/emails/${String(detailQuote.id)}`);
  });

  it("shows every warning, and sends anyway only when asked (D77)", async () => {
    const { sent } = show(detailQuote, answer(422, approveWarnings), answer(200, approveHeld), answer(200, detailAnswered));
    await approveConfirmed();
    const dialog = await screen.findByRole("alertdialog", { name: "Warnings to confirm" });
    expect(dialog).toHaveTextContent(approveWarnings.warnings[0]?.message ?? "missing");
    expect(sent).toHaveLength(2);
    await userEvent.click(button("Send anyway"));
    expect(sent[2]?.body).toEqual({ version: 1, confirm_warnings: true });
  });

  it.each([
    [approveStale, "A newer version (2) was saved meanwhile."],
    [approveExpired, "has expired: nothing was sent, no room was held."],
    [approveInvalidated, "The offer is no longer available, so nothing was sent and no room was held."],
  ])("a 409 %# says why and reloads", async (body, text) => {
    const { sent } = show(detailQuote, answer(409, body), answer(200, detailQuote));
    await approveConfirmed();
    expect(await screen.findByRole("alert")).toHaveTextContent(text);
    expect(sent[2]?.url).toBe(`/api/emails/${String(detailQuote.id)}`);
  });

  it("names the reasons an offer is no longer available", async () => {
    show(detailQuote, answer(409, approveInvalidated), answer(200, detailQuote));
    await approveConfirmed();
    expect(await screen.findByRole("alert")).toHaveTextContent(approveInvalidated.reasons[0] ?? "missing");
  });

  it("a 401 goes back to the login", async () => {
    const { onUnauthenticated } = show(detailQuote, answer(401, { error: "unauthenticated" }));
    await approveConfirmed();
    await vi.waitFor(() => {
      expect(onUnauthenticated).toHaveBeenCalled();
    });
  });
});

describe("Edit", () => {
  const draft = detailEdited.draft;
  const latest = draft.versions.at(-1);

  it("starts from the current text and names the version edited from (D67)", async () => {
    const { sent } = show(detailEdited, answer(201, editWarnings), answer(200, detailEdited));
    await userEvent.click(await screen.findByRole("button", { name: "Edit" }));
    const box = screen.getByRole("textbox", { name: "Your version of the reply" });
    expect(box).toHaveValue(latest?.body);
    await userEvent.type(box, " Thanks.");
    await userEvent.click(button("Save as a new version"));
    expect(sent[1]).toMatchObject({
      url: `/api/drafts/${String(draft.id)}/versions`,
      body: { body: `${latest?.body ?? ""} Thanks.`, base_version: latest?.version },
    });
    expect(await screen.findByRole("status")).toHaveTextContent(
      `Saved as version 2. It needs confirming before sending: ${editWarnings.warnings[0] ?? ""}.`,
    );
  });

  it("keeps the owner's text when a newer version was saved meanwhile", async () => {
    show(detailEdited, answer(409, approveStale), answer(200, detailEdited));
    await userEvent.click(await screen.findByRole("button", { name: "Edit" }));
    const box = screen.getByRole("textbox", { name: "Your version of the reply" });
    await userEvent.clear(box);
    await userEvent.type(box, "Mine.");
    await userEvent.click(button("Save as a new version"));
    expect(await screen.findByRole("alert")).toHaveTextContent("Your text is kept in the editor.");
    expect(screen.getByRole("textbox", { name: "Your version of the reply" })).toHaveValue("Mine.");
  });
});

describe("an expired draft says why, whatever the action (D42, D54)", () => {
  // One body for all three: the API answers every expired draft with `expired()`.
  const why = "This draft was more than 72 hours old and has expired: nothing was sent, no room was held.";

  it("edit", async () => {
    show(detailEdited, answer(409, approveExpired), answer(200, detailEdited));
    await userEvent.click(await screen.findByRole("button", { name: "Edit" }));
    await userEvent.click(button("Save as a new version"));
    expect(await screen.findByRole("alert")).toHaveTextContent(why);
  });

  it("reject", async () => {
    show(detailQuote, answer(409, approveExpired), answer(200, detailQuote));
    await userEvent.click(await screen.findByRole("button", { name: "Reject" }));
    await userEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Reject" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(why);
  });
});

describe("Reject, close, reopen", () => {
  it("reject asks first, then rejects", async () => {
    const { sent } = show(detailQuote, answer(200, rejected), answer(200, detailQuote));
    await userEvent.click(await screen.findByRole("button", { name: "Reject" }));
    expect(screen.getByRole("alertdialog", { name: "Confirm rejecting" })).toHaveTextContent("Nothing is sent");
    await userEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Reject" }));
    expect(sent[1]).toMatchObject({ url: `/api/drafts/${String(quote.id)}/reject`, method: "POST" });
  });

  it("mark as handled closes the email", async () => {
    const { sent } = show(detailComplaint, answer(200, closed), answer(200, detailComplaint));
    await userEvent.click(await screen.findByRole("button", { name: "Mark as handled" }));
    expect(sent[1]).toMatchObject({ url: `/api/emails/${String(detailComplaint.id)}/close`, method: "POST" });
    expect(await screen.findByRole("status")).toHaveTextContent("Marked as handled.");
  });

  it("not spam reopens the email", async () => {
    const { sent } = show(detailSetAside, answer(200, reopened), answer(200, detailSetAside));
    await userEvent.click(await screen.findByRole("button", { name: "Not spam" }));
    expect(sent[1]).toMatchObject({ url: `/api/emails/${String(detailSetAside.id)}/reopen`, method: "POST" });
  });
});
