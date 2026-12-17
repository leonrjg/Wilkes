import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../services";
import type { WindowControls } from "../services/api";
import { followWindowControls, useWindowControlsStore } from "./useWindowControlsStore";

vi.mock("../services", () => ({ api: {} }));

const corner = () => {
  const { style } = document.documentElement;
  return [style.getPropertyValue("--window-controls-width"), style.getPropertyValue("--window-controls-height")];
};

describe("useWindowControlsStore", () => {
  afterEach(() => {
    delete api.watchWindowControls;
    vi.restoreAllMocks();
  });

  it("gives the corner to the title row and to whatever covers the window", () => {
    let report!: (controls: WindowControls | null) => void;
    api.watchWindowControls = vi.fn(async (handler: typeof report) => {
      report = handler;
      return () => {};
    });
    followWindowControls();

    report({ width: 86, height: 40 });
    expect(useWindowControlsStore.getState().controls).toEqual({ width: 86, height: 40 });
    expect(corner()).toEqual(["86px", "40px"]);

    report(null);
    expect(useWindowControlsStore.getState().controls).toBeNull();
    expect(corner()).toEqual(["0px", "0px"]);
  });

  it("logs a window whose controls cannot be found", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const failure = new Error("no window");
    api.watchWindowControls = vi.fn(() => Promise.reject(failure));
    followWindowControls();
    await vi.waitFor(() => expect(logged).toHaveBeenCalledWith(expect.any(String), failure));
  });

  it("does nothing in a browser, which has no window of ours", () => {
    expect(() => followWindowControls()).not.toThrow();
  });
});
