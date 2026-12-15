import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";

const { mockOnAuthStateChanged, mockSignOut } = vi.hoisted(() => ({
  mockOnAuthStateChanged: vi.fn(),
  mockSignOut: vi.fn(),
}));

vi.mock("firebase/auth", () => ({
  onAuthStateChanged: mockOnAuthStateChanged,
  signOut: mockSignOut,
}));

import { auth } from "../../firebase";
import Home from "../Home";

let initialDocumentTitle = "";
let initialObserverUser = null;
let authObserverCallback = null;
let unsubscribeAuthMock = null;
let scrollIntoViewSpy = null;
let consoleErrorSpy = null;

function LocationDisplay() {
  const location = useLocation();
  return <div data-testid="current-path">{location.pathname}</div>;
}

function HomeHarness() {
  return (
    <MemoryRouter initialEntries={["/"]}>
      <LocationDisplay />
      <Routes>
        <Route path="/" element={<Home />} />
        <Route path="/sign-in" element={<div>Sign In Destination</div>} />
        <Route path="/sign-up" element={<div>Sign Up Destination</div>} />
        <Route path="/ai" element={<div>Dashboard Destination</div>} />
        <Route
          path="/ai/repository-copilot"
          element={<div>Repo CoPilot Destination</div>}
        />
        <Route
          path="/ai/debug-assistant"
          element={<div>Debug Assistant Destination</div>}
        />
        <Route
          path="/ai/code-explain"
          element={<div>Code Explain Destination</div>}
        />
        <Route
          path="/ai/review-resume"
          element={<div>Review Resume Destination</div>}
        />
        <Route
          path="/ai/neoshell"
          element={<div>NeoShell Destination</div>}
        />
      </Routes>
    </MemoryRouter>
  );
}

function createSyntheticUser(overrides = {}) {
  return {
    uid: "uid-home-1",
    displayName: "Ada Lovelace",
    email: "ada@example.test",
    photoURL: null,
    ...overrides,
  };
}

function renderHome(user = null) {
  initialObserverUser = user;
  auth.currentUser = user;
  return render(<HomeHarness />);
}

describe("Home", () => {
  beforeEach(() => {
    initialDocumentTitle = document.title;
    initialObserverUser = null;
    authObserverCallback = null;
    unsubscribeAuthMock = vi.fn();
    mockSignOut.mockResolvedValue(undefined);
    consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    scrollIntoViewSpy = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoViewSpy;

    mockOnAuthStateChanged.mockImplementation((_authInstance, callback) => {
      authObserverCallback = callback;
      callback(initialObserverUser);
      return unsubscribeAuthMock;
    });
  });

  afterEach(() => {
    delete Element.prototype.scrollIntoView;
    document.title = initialDocumentTitle;
  });

  it("renders safely even without browser IntersectionObserver and sets document title", () => {
    vi.stubGlobal("IntersectionObserver", undefined);

    renderHome(null);

    expect(document.title).toBe("StackPilot - Home");
    expect(
      screen.getByRole("heading", { name: /Every tool a developer needs\./i }),
    ).toBeInTheDocument();
  });

  it("cleans up auth subscription, IntersectionObserver, timers, and ignores late auth callbacks on unmount", () => {
    vi.useFakeTimers();
    const disconnectSpy = vi.fn();
    const observeSpy = vi.fn();
    vi.stubGlobal(
      "IntersectionObserver",
      vi.fn(function MockObserver() {
        this.observe = observeSpy;
        this.disconnect = disconnectSpy;
      }),
    );

    const { unmount } = renderHome(null);

    expect(observeSpy).toHaveBeenCalledTimes(1);

    unmount();

    expect(unsubscribeAuthMock).toHaveBeenCalledTimes(1);
    expect(disconnectSpy).toHaveBeenCalledTimes(1);

    // Advance past 400ms terminal timer and simulate late auth callback after unmount
    act(() => {
      vi.advanceTimersByTime(1000);
      authObserverCallback?.(createSyntheticUser());
    });

    expect(consoleErrorSpy).not.toHaveBeenCalled();
  });

  it("smooth-scrolls to Tools, Why StackPilot, and FAQs sections on nav clicks and toggles FAQ items", async () => {
    const user = userEvent.setup();
    renderHome(null);

    await user.click(screen.getByRole("button", { name: "Tools" }));
    await user.click(screen.getByRole("button", { name: "Why StackPilot" }));
    await user.click(screen.getByRole("button", { name: "FAQs" }));

    expect(scrollIntoViewSpy).toHaveBeenCalledTimes(3);
    for (const call of scrollIntoViewSpy.mock.calls) {
      expect(call[0]).toEqual({ behavior: "smooth" });
    }

    const faqQuestion = "Is StackPilot free to use?";
    expect(
      screen.queryByText(/Sign up and get access to all tools immediately/i),
    ).not.toBeInTheDocument();

    await user.click(screen.getByText(faqQuestion));
    expect(
      screen.getByText(/Sign up and get access to all tools immediately/i),
    ).toBeInTheDocument();

    await user.click(screen.getByText(faqQuestion));
    expect(
      screen.queryByText(/Sign up and get access to all tools immediately/i),
    ).not.toBeInTheDocument();

    const modelQuestion = "What AI model does it use?";
    await user.click(screen.getByText(modelQuestion));
    expect(
      screen.getByText(/GPT-OSS 20B/i, { selector: "span" }),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/OpenAI GPT-OSS 20B via Groq's inference engine/i),
    ).toBeInTheDocument();
    expect(
      screen.getAllByText(/OpenAI GPT-OSS 20B via Groq/i).length,
    ).toBeGreaterThanOrEqual(2);
    expect(screen.queryByText(/llama/i)).not.toBeInTheDocument();
  });

  it("routes unauthenticated clicks to sign-in and sign-up", async () => {
    const user = userEvent.setup();

    const first = renderHome(null);
    await user.click(screen.getAllByRole("button", { name: "Sign in" })[0]);
    expect(screen.getByTestId("current-path")).toHaveTextContent("/sign-in");
    first.unmount();

    const second = renderHome(null);
    await user.click(screen.getByRole("button", { name: /Get started/i }));
    expect(screen.getByTestId("current-path")).toHaveTextContent("/sign-up");
    second.unmount();

    const third = renderHome(null);
    await user.click(screen.getByRole("button", { name: /Start free/i }));
    expect(screen.getByTestId("current-path")).toHaveTextContent("/sign-up");
    third.unmount();

    const fourth = renderHome(null);
    await user.click(screen.getByText("Debug Assistant"));
    expect(screen.getByTestId("current-path")).toHaveTextContent("/sign-up");
    fourth.unmount();
  });

  it("routes authenticated users to Dashboard and tool pages and updates nav on auth change", async () => {
    const uiUser = userEvent.setup();
    const authUser = createSyntheticUser();

    const first = renderHome(authUser);
    expect(screen.queryByRole("button", { name: "Sign in" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Ada" })).toBeInTheDocument();

    await uiUser.click(
      screen.getAllByRole("button", { name: /Open Dashboard/i })[0],
    );
    expect(screen.getByTestId("current-path")).toHaveTextContent("/ai");
    first.unmount();

    const toolCases = [
      ["Repo CoPilot", "/ai/repository-copilot"],
      ["Debug Assistant", "/ai/debug-assistant"],
      ["Code Explain", "/ai/code-explain"],
      ["Review Resume", "/ai/review-resume"],
      ["NeoShell — AI Shell Assistant", "/ai/neoshell"],
    ];

    for (const [title, expectedPath] of toolCases) {
      const mount = renderHome(authUser);
      await uiUser.click(screen.getByText(title));
      expect(screen.getByTestId("current-path")).toHaveTextContent(expectedPath);
      mount.unmount();
    }

    // Dynamic sign-in on auth observer updates buttons reactively
    renderHome(null);
    expect(screen.getAllByRole("button", { name: "Sign in" })).toHaveLength(2);
    await act(async () => {
      auth.currentUser = authUser;
      authObserverCallback(authUser);
    });
    await waitFor(() => {
      expect(
        screen.getAllByRole("button", { name: /Open Dashboard/i }),
      ).toHaveLength(2);
    });
  });
});
