import { useState } from "react";
import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { auth, googleProvider, githubProvider } from "../firebase";
import {
  allowExpectedBlockedFetch,
  getUnexpectedFetchCalls,
} from "./setup.js";

const sharedTestMock = vi.fn();

function InteractiveCounter() {
  const [count, setCount] = useState(0);
  return (
    <div>
      <span data-testid="counter-value">Count: {count}</span>
      <button type="button" onClick={() => setCount((c) => c + 1)}>
        Increment
      </button>
    </div>
  );
}

describe("Frontend test infrastructure", () => {
  it("transforms JSX, renders into jsdom, and supports jest-dom assertions", () => {
    render(<div data-testid="smoke-banner">StackPilot Test Harness</div>);

    const banner = screen.getByTestId("smoke-banner");
    expect(banner).toBeInTheDocument();
    expect(banner).toHaveTextContent("StackPilot Test Harness");
  });

  it("handles React state updates via userEvent and tracks mock calls", async () => {
    const user = userEvent.setup();
    const onMountSpy = vi.fn();
    onMountSpy("ready");

    expect(onMountSpy).toHaveBeenCalledTimes(1);
    expect(onMountSpy).toHaveBeenCalledWith("ready");

    render(<InteractiveCounter />);
    expect(screen.getByTestId("counter-value")).toHaveTextContent("Count: 0");

    await user.click(screen.getByRole("button", { name: "Increment" }));
    expect(screen.getByTestId("counter-value")).toHaveTextContent("Count: 1");
  });

  it("provides hoisted Firebase module mock exports without real initialization", () => {
    expect(auth).toBeDefined();
    expect(auth.currentUser).toBeNull();
    expect(googleProvider).toEqual({ providerId: "google.com" });
    expect(githubProvider).toEqual({ providerId: "github.com" });

    auth.currentUser = { uid: "mutated-test-user" };
    sharedTestMock.mockReturnValue("stale-return-value");
    expect(sharedTestMock()).toBe("stale-return-value");
  });

  it("resets standalone mock implementations and mutable Firebase mock state between tests", () => {
    expect(auth.currentUser).toBeNull();
    expect(sharedTestMock()).toBeUndefined();
    expect(sharedTestMock).toHaveBeenCalledTimes(1);
  });

  it("isolates DOM state and resets real timers between tests", () => {
    expect(document.body.innerHTML).toBe("");
    expect(vi.isFakeTimers()).toBe(false);

    vi.useFakeTimers();
    expect(vi.isFakeTimers()).toBe(true);

    const delayedCallback = vi.fn();
    setTimeout(delayedCallback, 500);
    vi.advanceTimersByTime(500);

    expect(delayedCallback).toHaveBeenCalledTimes(1);
  });

  it("starts subsequent tests with real timers restored", () => {
    expect(vi.isFakeTimers()).toBe(false);
  });

  it("fails closed on unexpected fetch calls and records them even when caught", async () => {
    expect(vi.isMockFunction(globalThis.fetch)).toBe(true);

    const blockedUrl = "https://blocked.example.test/api/unexpected";
    allowExpectedBlockedFetch(blockedUrl);

    let caughtError = null;
    try {
      await fetch(blockedUrl);
    } catch (err) {
      caughtError = err;
    }

    expect(caughtError).toBeInstanceOf(Error);
    expect(caughtError.message).toContain(
      `Unexpected network request in test: ${blockedUrl}`,
    );
    expect(getUnexpectedFetchCalls()).toEqual([blockedUrl]);
  });

  it("allows controlled per-test fetch mocks without triggering unexpected-call tracking", async () => {
    const controlledFetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ status: "ok" }),
    });
    vi.stubGlobal("fetch", controlledFetch);

    const response = await fetch("/api/health");
    const data = await response.json();

    expect(controlledFetch).toHaveBeenCalledWith("/api/health");
    expect(data).toEqual({ status: "ok" });
    expect(getUnexpectedFetchCalls()).toEqual([]);
  });
});
