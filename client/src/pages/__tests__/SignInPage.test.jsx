import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";

const { mockSignInWithEmailAndPassword, mockSignInWithPopup } = vi.hoisted(
  () => ({
    mockSignInWithEmailAndPassword: vi.fn(),
    mockSignInWithPopup: vi.fn(),
  }),
);

vi.mock("firebase/auth", () => ({
  signInWithEmailAndPassword: mockSignInWithEmailAndPassword,
  signInWithPopup: mockSignInWithPopup,
}));

import { auth, googleProvider, githubProvider } from "../../firebase";
import SignInPage from "../SignInPage";

function LocationDisplay() {
  const location = useLocation();
  return (
    <div data-testid="current-path">
      {`${location.pathname}${location.search}`}
    </div>
  );
}

function renderSignIn(initialEntry = "/sign-in") {
  return render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <LocationDisplay />
      <Routes>
        <Route path="/sign-in" element={<SignInPage />} />
        <Route path="/sign-up" element={<div>Sign Up Page</div>} />
        <Route path="/ai" element={<div>Dashboard Page</div>} />
        <Route
          path="/ai/debug-assistant"
          element={<div>Debug Assistant Page</div>}
        />
      </Routes>
    </MemoryRouter>
  );
}

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("SignInPage", () => {
  beforeEach(() => {
    mockSignInWithEmailAndPassword.mockReset();
    mockSignInWithPopup.mockReset();
  });

  it("associates accessible labels, password visibility toggle, and links cleanly", async () => {
    const user = userEvent.setup();
    renderSignIn();

    const emailInput = screen.getByLabelText(/^Email$/i);
    const passwordInput = screen.getByLabelText(/^Password$/i);
    const toggleBtn = screen.getByRole("button", { name: /show password/i });

    expect(emailInput).toHaveAttribute("type", "email");
    expect(passwordInput).toHaveAttribute("type", "password");

    await user.click(toggleBtn);
    expect(passwordInput).toHaveAttribute("type", "text");
    expect(
      screen.getByRole("button", { name: /hide password/i }),
    ).toBeInTheDocument();

    expect(screen.getByRole("link", { name: "Get started" })).toHaveAttribute(
      "href",
      "/sign-up",
    );
  });

  it("validates blank email and password cleanly without calling Firebase", async () => {
    const user = userEvent.setup();
    renderSignIn();

    const submitBtn = screen.getByRole("button", { name: /Unlock Workspace/i });
    await user.click(submitBtn);

    expect(screen.getByRole("alert")).toHaveTextContent(/email/i);
    expect(mockSignInWithEmailAndPassword).not.toHaveBeenCalled();

    await user.type(screen.getByLabelText(/^Email$/i), "ada@example.test");
    await user.click(submitBtn);

    expect(screen.getByRole("alert")).toHaveTextContent(/password/i);
    expect(mockSignInWithEmailAndPassword).not.toHaveBeenCalled();
  });

  it("trims email, signs in, navigates to safe 'from' destination, and blocks protocol-relative redirects", async () => {
    const user = userEvent.setup();
    mockSignInWithEmailAndPassword.mockResolvedValue({ user: { uid: "u1" } });

    const first = renderSignIn({
      pathname: "/sign-in",
      state: { from: { pathname: "/ai/debug-assistant", search: "?tab=fix" } },
    });

    await user.type(screen.getByLabelText(/^Email$/i), "  ada@example.test  ");
    await user.type(screen.getByLabelText(/^Password$/i), "secret123");
    await user.click(screen.getByRole("button", { name: /Unlock Workspace/i }));

    await waitFor(() => {
      expect(screen.getByTestId("current-path")).toHaveTextContent(
        "/ai/debug-assistant?tab=fix",
      );
    });
    expect(mockSignInWithEmailAndPassword).toHaveBeenCalledWith(
      auth,
      "ada@example.test",
      "secret123",
    );
    first.unmount();

    // Unsafe //evil.example redirect must fall back to /ai
    mockSignInWithEmailAndPassword.mockResolvedValueOnce({ user: { uid: "u1" } });
    renderSignIn({
      pathname: "/sign-in",
      state: { from: { pathname: "//evil.example/phish" } },
    });

    await user.type(screen.getByLabelText(/^Email$/i), "ada@example.test");
    await user.type(screen.getByLabelText(/^Password$/i), "secret123");
    await user.click(screen.getByRole("button", { name: /Unlock Workspace/i }));

    await waitFor(() => {
      expect(screen.getByTestId("current-path")).toHaveTextContent("/ai");
    });
  });

  it("prevents duplicate email/OAuth submissions and cross-locks all auth buttons while pending", async () => {
    const user = userEvent.setup();
    const deferredEmail = createDeferred();
    mockSignInWithEmailAndPassword.mockReturnValue(deferredEmail.promise);

    renderSignIn();

    await user.type(screen.getByLabelText(/^Email$/i), "ada@example.test");
    await user.type(screen.getByLabelText(/^Password$/i), "secret123");

    const form = screen
      .getByRole("button", { name: /Unlock Workspace/i })
      .closest("form");
    fireEvent.submit(form);
    fireEvent.submit(form);

    expect(mockSignInWithEmailAndPassword).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: /Signing in\.\.\./i })).toBeDisabled();
    expect(
      screen.getByRole("button", { name: /Continue with GitHub/i }),
    ).toBeDisabled();
    expect(
      screen.getByRole("button", { name: /Continue with Google/i }),
    ).toBeDisabled();

    // Simultaneous OAuth click must be ignored
    await user.click(
      screen.getByRole("button", { name: /Continue with Google/i }),
    );
    expect(mockSignInWithPopup).not.toHaveBeenCalled();

    await act(async () => {
      deferredEmail.resolve({ user: { uid: "u1" } });
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(screen.getByTestId("current-path")).toHaveTextContent("/ai");
    });
  });

  it("handles GitHub and Google OAuth flows, prevents duplicate popups, and recovers safely from errors", async () => {
    const user = userEvent.setup();
    const deferredOAuth = createDeferred();
    mockSignInWithPopup.mockReturnValueOnce(deferredOAuth.promise);

    renderSignIn();

    const githubBtn = screen.getByRole("button", {
      name: /Continue with GitHub/i,
    });
    const googleBtn = screen.getByRole("button", {
      name: /Continue with Google/i,
    });

    await user.click(githubBtn);
    await user.click(githubBtn);

    expect(mockSignInWithPopup).toHaveBeenCalledTimes(1);
    expect(mockSignInWithPopup).toHaveBeenCalledWith(auth, githubProvider);
    expect(screen.getByRole("button", { name: /Unlock Workspace/i })).toBeDisabled();

    // Reject with raw Firebase internal message / null error — raw string must NEVER leak
    await act(async () => {
      deferredOAuth.reject({
        code: "auth/popup-closed-by-user",
        message: "RAW_INTERNAL_FIREBASE_TRACE",
      });
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(screen.getByRole("alert")).toBeInTheDocument();
    });
    expect(screen.getByRole("alert").textContent).not.toContain(
      "RAW_INTERNAL_FIREBASE_TRACE",
    );
    expect(screen.getByRole("button", { name: /Unlock Workspace/i })).toBeEnabled();

    // Null rejection must not crash
    mockSignInWithPopup.mockRejectedValueOnce(null);
    await user.click(googleBtn);

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(/could not sign in/i);
    });

    // Retry succeeds with Google
    mockSignInWithPopup.mockResolvedValueOnce({ user: { uid: "u-g" } });
    await user.click(googleBtn);
    expect(mockSignInWithPopup).toHaveBeenLastCalledWith(auth, googleProvider);
    await waitFor(() => {
      expect(screen.getByTestId("current-path")).toHaveTextContent("/ai");
    });
  });

  it("maps email sign-in errors safely without exposing raw err.message and ignores late resolution after unmount", async () => {
    const user = userEvent.setup();
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    mockSignInWithEmailAndPassword.mockRejectedValueOnce({
      code: "auth/invalid-credential",
      message: "Firebase: SECRET_SDK_DETAIL (auth/invalid-credential).",
    });

    const { unmount } = renderSignIn();
    await user.type(screen.getByLabelText(/^Email$/i), "ada@example.test");
    await user.type(screen.getByLabelText(/^Password$/i), "wrongpass");
    await user.click(screen.getByRole("button", { name: /Unlock Workspace/i }));

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(
        /Invalid email or password/i,
      );
    });
    expect(screen.getByRole("alert").textContent).not.toContain("SECRET_SDK_DETAIL");

    // Late resolution after unmount must not navigate or warn
    const deferredUnmount = createDeferred();
    mockSignInWithEmailAndPassword.mockReturnValueOnce(deferredUnmount.promise);
    await user.click(screen.getByRole("button", { name: /Unlock Workspace/i }));

    unmount();
    await act(async () => {
      deferredUnmount.resolve({ user: { uid: "u-late" } });
      await Promise.resolve();
    });
    expect(consoleSpy).not.toHaveBeenCalled();
  });
});
