import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";

const {
  mockCreateUserWithEmailAndPassword,
  mockSignInWithPopup,
  mockUpdateProfile,
} = vi.hoisted(() => ({
  mockCreateUserWithEmailAndPassword: vi.fn(),
  mockSignInWithPopup: vi.fn(),
  mockUpdateProfile: vi.fn(),
}));

vi.mock("firebase/auth", () => ({
  createUserWithEmailAndPassword: mockCreateUserWithEmailAndPassword,
  signInWithPopup: mockSignInWithPopup,
  updateProfile: mockUpdateProfile,
}));

import { auth, googleProvider, githubProvider } from "../../firebase";
import SignUpPage from "../SignUpPage";

function LocationDisplay() {
  const location = useLocation();
  return <div data-testid="current-path">{location.pathname}</div>;
}

function renderSignUp() {
  return render(
    <MemoryRouter initialEntries={["/sign-up"]}>
      <LocationDisplay />
      <Routes>
        <Route path="/sign-up" element={<SignUpPage />} />
        <Route path="/sign-in" element={<div>Sign In Page</div>} />
        <Route path="/ai" element={<div>Dashboard Page</div>} />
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

describe("SignUpPage", () => {
  beforeEach(() => {
    mockCreateUserWithEmailAndPassword.mockReset();
    mockSignInWithPopup.mockReset();
    mockUpdateProfile.mockReset();
  });

  it("renders accessible form labels, password toggles, and Sign in link", async () => {
    const user = userEvent.setup();
    renderSignUp();

    expect(screen.getByLabelText(/Full Name/i)).toHaveAttribute("type", "text");
    expect(screen.getByLabelText(/^Email$/i)).toHaveAttribute("type", "email");

    const passInput = screen.getByLabelText(/^Password$/i);
    const confirmInput = screen.getByLabelText(/^Confirm Password$/i);
    expect(passInput).toHaveAttribute("type", "password");
    expect(confirmInput).toHaveAttribute("type", "password");

    await user.click(screen.getByRole("button", { name: /show password/i }));
    expect(passInput).toHaveAttribute("type", "text");

    await user.click(
      screen.getByRole("button", { name: /show confirm password/i }),
    );
    expect(confirmInput).toHaveAttribute("type", "text");

    expect(screen.getByRole("link", { name: "Sign in" })).toHaveAttribute(
      "href",
      "/sign-in",
    );
  });

  it("validates required email, mismatched passwords, and short password client-side", async () => {
    const user = userEvent.setup();
    renderSignUp();

    const submitBtn = screen.getByRole("button", { name: /Create Workspace/i });
    await user.click(submitBtn);
    expect(screen.getByRole("alert")).toHaveTextContent(/email/i);
    expect(mockCreateUserWithEmailAndPassword).not.toHaveBeenCalled();

    await user.type(screen.getByLabelText(/^Email$/i), "ada@example.test");
    await user.type(screen.getByLabelText(/^Password$/i), "123");
    await user.type(screen.getByLabelText(/^Confirm Password$/i), "456");
    await user.click(submitBtn);
    expect(screen.getByRole("alert")).toHaveTextContent("Passwords do not match.");
    expect(mockCreateUserWithEmailAndPassword).not.toHaveBeenCalled();

    await user.clear(screen.getByLabelText(/^Confirm Password$/i));
    await user.type(screen.getByLabelText(/^Confirm Password$/i), "123");
    await user.click(submitBtn);
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Password must be at least 6 characters.",
    );
    expect(mockCreateUserWithEmailAndPassword).not.toHaveBeenCalled();
  });

  it("creates user, updates trimmed displayName when provided, and navigates to /ai", async () => {
    const user = userEvent.setup();
    const fakeCredUser = { uid: "new-u1" };
    mockCreateUserWithEmailAndPassword.mockResolvedValue({ user: fakeCredUser });
    mockUpdateProfile.mockResolvedValue(undefined);

    renderSignUp();

    await user.type(screen.getByLabelText(/Full Name/i), "  Ada Lovelace  ");
    await user.type(screen.getByLabelText(/^Email$/i), "  ada@example.test ");
    await user.type(screen.getByLabelText(/^Password$/i), "secret123");
    await user.type(screen.getByLabelText(/^Confirm Password$/i), "secret123");
    await user.click(screen.getByRole("button", { name: /Create Workspace/i }));

    await waitFor(() => {
      expect(screen.getByTestId("current-path")).toHaveTextContent("/ai");
    });

    expect(mockCreateUserWithEmailAndPassword).toHaveBeenCalledWith(
      auth,
      "ada@example.test",
      "secret123",
    );
    expect(mockUpdateProfile).toHaveBeenCalledWith(fakeCredUser, {
      displayName: "Ada Lovelace",
    });
  });

  it("prevents duplicate sign-up or concurrent OAuth submissions while pending", async () => {
    const user = userEvent.setup();
    const deferredCreate = createDeferred();
    mockCreateUserWithEmailAndPassword.mockReturnValue(deferredCreate.promise);

    renderSignUp();

    await user.type(screen.getByLabelText(/^Email$/i), "ada@example.test");
    await user.type(screen.getByLabelText(/^Password$/i), "secret123");
    await user.type(screen.getByLabelText(/^Confirm Password$/i), "secret123");

    const form = screen
      .getByRole("button", { name: /Create Workspace/i })
      .closest("form");
    fireEvent.submit(form);
    fireEvent.submit(form);

    expect(mockCreateUserWithEmailAndPassword).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: /Creating account/i })).toBeDisabled();
    expect(
      screen.getByRole("button", { name: /Continue with GitHub/i }),
    ).toBeDisabled();
    expect(
      screen.getByRole("button", { name: /Continue with Google/i }),
    ).toBeDisabled();

    await act(async () => {
      deferredCreate.resolve({ user: { uid: "u2" } });
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(screen.getByTestId("current-path")).toHaveTextContent("/ai");
    });
  });

  it("handles Firebase sign-up and OAuth errors safely without leaking raw exception strings", async () => {
    const user = userEvent.setup();
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    mockCreateUserWithEmailAndPassword.mockRejectedValueOnce({
      code: "auth/email-already-in-use",
    });

    const { unmount } = renderSignUp();

    await user.type(screen.getByLabelText(/^Email$/i), "ada@example.test");
    await user.type(screen.getByLabelText(/^Password$/i), "secret123");
    await user.type(screen.getByLabelText(/^Confirm Password$/i), "secret123");
    await user.click(screen.getByRole("button", { name: /Create Workspace/i }));

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(
        "An account with this email already exists.",
      );
    });

    // OAuth raw message & null error isolation
    mockSignInWithPopup.mockRejectedValueOnce({
      code: "auth/internal-error",
      message: "SENSITIVE_INTERNAL_ERR_MSG",
    });
    await user.click(
      screen.getByRole("button", { name: /Continue with GitHub/i }),
    );
    await waitFor(() => {
      expect(screen.getByRole("alert")).toBeInTheDocument();
    });
    expect(screen.getByRole("alert").textContent).not.toContain(
      "SENSITIVE_INTERNAL_ERR_MSG",
    );

    mockSignInWithPopup.mockRejectedValueOnce(null);
    await user.click(
      screen.getByRole("button", { name: /Continue with Google/i }),
    );
    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(/could not sign up/i);
    });

    // Successful OAuth recovery
    mockSignInWithPopup.mockResolvedValueOnce({ user: { uid: "u-oauth" } });
    await user.click(
      screen.getByRole("button", { name: /Continue with Google/i }),
    );
    expect(mockSignInWithPopup).toHaveBeenLastCalledWith(auth, googleProvider);
    await waitFor(() => {
      expect(screen.getByTestId("current-path")).toHaveTextContent("/ai");
    });

    unmount();
    expect(githubProvider).toBeDefined();
    expect(consoleSpy).not.toHaveBeenCalled();
  });

  it("ignores late auth resolution after unmount", async () => {
    const user = userEvent.setup();
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const deferredCreate = createDeferred();
    mockCreateUserWithEmailAndPassword.mockReturnValue(deferredCreate.promise);

    const { unmount } = renderSignUp();

    await user.type(screen.getByLabelText(/^Email$/i), "ada@example.test");
    await user.type(screen.getByLabelText(/^Password$/i), "secret123");
    await user.type(screen.getByLabelText(/^Confirm Password$/i), "secret123");
    await user.click(screen.getByRole("button", { name: /Create Workspace/i }));

    unmount();
    await act(async () => {
      deferredCreate.resolve({ user: { uid: "late" } });
      await Promise.resolve();
    });

    expect(consoleSpy).not.toHaveBeenCalled();
  });
});
