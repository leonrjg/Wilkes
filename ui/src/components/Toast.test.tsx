import { render, screen, fireEvent, act } from "@testing-library/react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { ToastProvider, useToasts } from "./Toast";
import { useEffect } from "react";

const TestComponent = ({ message, options }: { message: string; options?: any }) => {
  const { addToast } = useToasts();
  useEffect(() => {
    addToast(message, options);
  }, [addToast, message, options]);
  return <div>Test Component</div>;
};

describe("Toast", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-05T12:00:00Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("renders a toast message", () => {
    render(
      <ToastProvider>
        <TestComponent message="Hello World" />
      </ToastProvider>
    );

    expect(screen.getByText("Hello World")).toBeInTheDocument();
  });

  it("removes toast after duration", () => {
    render(
      <ToastProvider>
        <TestComponent message="Temporary" options={{ duration: 1000 }} />
      </ToastProvider>
    );

    expect(screen.getByText("Temporary")).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(1001);
    });

    expect(screen.queryByText("Temporary")).not.toBeInTheDocument();
  });

  it("removes toast when X is clicked", () => {
    render(
      <ToastProvider>
        <TestComponent message="Removable" />
      </ToastProvider>
    );

    const closeButton = screen.getByRole("button");
    fireEvent.click(closeButton);

    expect(screen.queryByText("Removable")).not.toBeInTheDocument();
  });

  it("shows different types of toasts", () => {
    const { rerender } = render(
      <ToastProvider>
        <TestComponent message="Error" options={{ type: "error" }} />
      </ToastProvider>
    );
    expect(screen.getByText("Error")).toBeInTheDocument();

    rerender(
      <ToastProvider>
        <TestComponent message="Success" options={{ type: "success" }} />
      </ToastProvider>
    );
    expect(screen.getByText("Success")).toBeInTheDocument();
  });

  it("handles elapsed time for toasts with startTime", async () => {
    const now = Date.now();
    const startTime = now - 5000;
    render(
      <ToastProvider>
        <TestComponent message="Timed" options={{ startTime }} />
      </ToastProvider>
    );

    // Initial render should show some elapsed time
    expect(screen.getByText(/Elapsed:/)).toBeInTheDocument();

    await act(async () => {
      vi.advanceTimersByTime(2000);
    });

    expect(screen.getByText(/Elapsed:/)).toBeInTheDocument();
  });

  it("renders a shimmer bar when requested", () => {
    render(
      <ToastProvider>
        <TestComponent message="Indexing" options={{ startTime: Date.now(), shimmer: true }} />
      </ToastProvider>
    );

    expect(screen.getByTestId("toast-shimmer-bar")).toBeInTheDocument();
  });

  it("swaps the shimmer for a determinate bar once progress arrives", () => {
    let api!: ReturnType<typeof useToasts>;
    let id = "";
    const Probe = () => {
      api = useToasts();
      return null;
    };
    render(
      <ToastProvider>
        <Probe />
      </ToastProvider>
    );
    act(() => {
      id = api.addToast("Indexing", { duration: 0, startTime: Date.now(), shimmer: true });
    });
    expect(screen.getByTestId("toast-shimmer-bar")).toBeInTheDocument();
    expect(screen.queryByTestId("toast-progress-bar")).not.toBeInTheDocument();

    act(() => api.setToastProgress(id, { done: 3, total: 8 }));

    expect(screen.queryByTestId("toast-shimmer-bar")).not.toBeInTheDocument();
    expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "37");
    expect(screen.getByTestId("toast-progress-percent")).toHaveTextContent("37%");
  });

  it("keeps shimmering while the total is still unknown", () => {
    let api!: ReturnType<typeof useToasts>;
    let id = "";
    const Probe = () => {
      api = useToasts();
      return null;
    };
    render(
      <ToastProvider>
        <Probe />
      </ToastProvider>
    );
    act(() => {
      id = api.addToast("Indexing", { duration: 0, startTime: Date.now(), shimmer: true });
    });
    act(() => api.setToastProgress(id, { done: 0, total: 0 }));

    expect(screen.getByTestId("toast-shimmer-bar")).toBeInTheDocument();
    expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
  });

  it("runs a toast's action and dismisses the toast", () => {
    const onClick = vi.fn();
    const options = { duration: 0, action: { label: "Index them", onClick } };
    render(
      <ToastProvider>
        <TestComponent message="3 documents are not indexed" options={options} />
      </ToastProvider>
    );

    fireEvent.click(screen.getByRole("button", { name: "Index them" }));

    expect(onClick).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("3 documents are not indexed")).not.toBeInTheDocument();
  });
  it("merges an identical toast raised again within the window", () => {
    const ids: string[] = [];
    const Twice = () => {
      const { addToast } = useToasts();
      useEffect(() => {
        ids.push(addToast("Index failed", { type: "error" }));
        ids.push(addToast("Index failed", { type: "error" }));
      }, [addToast]);
      return null;
    };
    render(
      <ToastProvider>
        <Twice />
      </ToastProvider>
    );

    expect(screen.getAllByText("Index failed")).toHaveLength(1);
    expect(ids[0]).toBe(ids[1]);
  });

  it("shows the same toast again once the window has passed", () => {
    const Later = () => {
      const { addToast } = useToasts();
      useEffect(() => {
        addToast("Index failed", { type: "error" });
        const t = setTimeout(() => addToast("Index failed", { type: "error" }), 1500);
        return () => clearTimeout(t);
      }, [addToast]);
      return null;
    };
    render(
      <ToastProvider>
        <Later />
      </ToastProvider>
    );

    act(() => {
      vi.advanceTimersByTime(1500);
    });
    expect(screen.getAllByText("Index failed")).toHaveLength(2);
  });

  it("keeps persistent toasts apart so each caller dismisses its own", () => {
    const dismissers: Array<() => void> = [];
    const Pending = () => {
      const { notifyPending } = useToasts();
      useEffect(() => {
        dismissers.push(notifyPending("Working"));
        dismissers.push(notifyPending("Working"));
      }, [notifyPending]);
      return null;
    };
    render(
      <ToastProvider>
        <Pending />
      </ToastProvider>
    );

    expect(screen.getAllByText("Working")).toHaveLength(2);
    act(() => dismissers[0]());
    expect(screen.getAllByText("Working")).toHaveLength(1);
  });

  it("announces toasts through a polite live region", () => {
    render(
      <ToastProvider>
        <TestComponent message="Saved" />
      </ToastProvider>
    );

    const region = screen.getByRole("status");
    expect(region).toHaveAttribute("aria-live", "polite");
    expect(region).toHaveTextContent("Saved");
    expect(screen.getByRole("button", { name: "Dismiss notification" })).toBeInTheDocument();
  });
});
