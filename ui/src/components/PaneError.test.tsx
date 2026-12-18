import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { PaneError } from "./PaneError";

describe("PaneError", () => {
  it("says what failed first and the reason beneath it, as one alert", () => {
    render(<PaneError title="OpenAlex could not list works" detail="rate limit reached" />);
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("OpenAlex could not list works");
    expect(alert).toHaveTextContent("rate limit reached");
  });

  it("offers the action and the dismissal it is given, and nothing else", () => {
    const retry = vi.fn();
    const dismiss = vi.fn();
    const { rerender } = render(<PaneError title="Summary unavailable" />);
    expect(screen.queryByRole("button", { name: "Dismiss error" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();

    rerender(
      <PaneError title="Summary unavailable" action={{ label: "Try again", onClick: retry }} onDismiss={dismiss} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    fireEvent.click(screen.getByRole("button", { name: "Dismiss error" }));
    expect(retry).toHaveBeenCalledOnce();
    expect(dismiss).toHaveBeenCalledOnce();
  });

  it("copies the headline and the reason together", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    render(<PaneError title="The search could not be run" detail="/tmp/run/out.cbz: disk full" />);
    fireEvent.click(screen.getByRole("button", { name: "Copy error" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("The search could not be run\n/tmp/run/out.cbz: disk full"));
    expect(await screen.findByRole("button", { name: "Error copied" })).toBeInTheDocument();
  });
});
