import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";

const {
  mockOnAuthStateChanged,
  mockSignOut,
  mockSignInWithEmailAndPassword,
  mockSignInWithPopup,
  mockCreateUserWithEmailAndPassword,
  mockUpdateProfile,
} = vi.hoisted(() => ({
  mockOnAuthStateChanged: vi.fn(),
  mockSignOut: vi.fn(),
  mockSignInWithEmailAndPassword: vi.fn(),
  mockSignInWithPopup: vi.fn(),
  mockCreateUserWithEmailAndPassword: vi.fn(),
  mockUpdateProfile: vi.fn(),
}));

vi.mock("firebase/auth", () => ({
  onAuthStateChanged: mockOnAuthStateChanged,
  signOut: mockSignOut,
  signInWithEmailAndPassword: mockSignInWithEmailAndPassword,
  signInWithPopup: mockSignInWithPopup,
  createUserWithEmailAndPassword: mockCreateUserWithEmailAndPassword,
  updateProfile: mockUpdateProfile,
}));

import { auth } from "../firebase";
import App from "../App";

let observerCallbacks = [];
let unsubscribeMocks = [];
let consoleErrorSpy = null;

function LocationObserver() {
  const location = useLocation();
  return (
    <div
      data-testid="router-location"
      data-from={location.state?.from?.pathname || ""}
    >
      {location.pathname}
    </div>
  );
}

function renderApp(initialEntry = "/") {
  return render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <LocationObserver />
      <App />
    </MemoryRouter>,
  );
}

describe("App routing and ProtectedRoute", () => {
  beforeEach(() => {
    observerCallbacks = [];
    unsubscribeMocks = [];
    consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubGlobal("IntersectionObserver", undefined);

    mockOnAuthStateChanged.mockImplementation((_authInstance, callback) => {
      observerCallbacks.push(callback);
      const unsub = vi.fn();
      unsubscribeMocks.push(unsub);
      return unsub;
    });
  });

  it("shows loading state until auth resolves, redirects unauthenticated users with intended 'from' location, and renders public routes", async () => {
    renderApp("/ai/debug-assistant");

    expect(screen.getByText("Loading...")).toBeInTheDocument();
    expect(screen.getByTestId("router-location")).toHaveTextContent(
      "/ai/debug-assistant",
    );

    // Emit unauthenticated state
    await act(async () => {
      auth.currentUser = null;
      observerCallbacks.forEach((cb) => cb(null));
    });

    await waitFor(() => {
      expect(screen.getByTestId("router-location")).toHaveTextContent("/sign-in");
    });
    expect(screen.getByTestId("router-location")).toHaveAttribute(
      "data-from",
      "/ai/debug-assistant",
    );
  });

  it("treats malformed user objects without a valid UID as unauthenticated", async () => {
    renderApp("/ai");

    await act(async () => {
      const invalidUser = { uid: "   " };
      auth.currentUser = invalidUser;
      observerCallbacks.forEach((cb) => cb(invalidUser));
    });

    await waitFor(() => {
      expect(screen.getByTestId("router-location")).toHaveTextContent("/sign-in");
    });
  });

  it("allows authenticated users on all protected routes and redirects unknown paths to /", async () => {
    const authUser = {
      uid: "uid-app-1",
      displayName: "Ada",
      email: "ada@example.test",
      getIdToken: vi.fn().mockResolvedValue("valid-token"),
    };

    const protectedMount = renderApp("/ai/code-explain");
    await act(async () => {
      auth.currentUser = authUser;
      observerCallbacks.forEach((cb) => cb(authUser));
    });

    await waitFor(() => {
      expect(screen.getByTestId("router-location")).toHaveTextContent(
        "/ai/code-explain",
      );
    });
    expect(document.title).toBe("StackPilot - Code Explain");
    protectedMount.unmount();

    observerCallbacks = [];
    const neoShellMount = renderApp("/ai/neoshell");
    await act(async () => {
      auth.currentUser = authUser;
      observerCallbacks.forEach((cb) => cb(authUser));
    });
    await waitFor(() => {
      expect(screen.getByTestId("router-location")).toHaveTextContent(
        "/ai/neoshell",
      );
    });
    expect(document.title).toBe("StackPilot - Shell Assistant");
    neoShellMount.unmount();

    observerCallbacks = [];
    const fallbackMount = renderApp("/nonexistent-route");
    await act(async () => {
      auth.currentUser = null;
      observerCallbacks.forEach((cb) => cb(null));
    });

    await waitFor(() => {
      expect(screen.getByTestId("router-location")).toHaveTextContent("/");
    });
    fallbackMount.unmount();
  });

  it("unsubscribes auth listener and ignores obsolete callbacks after unmount", async () => {
    const { unmount } = renderApp("/");

    expect(mockOnAuthStateChanged).toHaveBeenCalledTimes(2);
    const appCallback = observerCallbacks[0];
    const appUnsub = unsubscribeMocks[0];

    unmount();

    for (const unsub of unsubscribeMocks) {
      expect(unsub).toHaveBeenCalledTimes(1);
    }

    await act(async () => {
      appCallback({ uid: "late-uid" });
    });

    expect(consoleErrorSpy).not.toHaveBeenCalled();
    expect(appUnsub).toHaveBeenCalledTimes(1);
  });
});
