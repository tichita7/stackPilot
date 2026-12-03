import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  MemoryRouter,
  Navigate,
  Route,
  Routes,
  useLocation,
} from "react-router-dom";

const { mockSignOut } = vi.hoisted(() => ({
  mockSignOut: vi.fn(),
}));

vi.mock("firebase/auth", () => ({
  signOut: mockSignOut,
}));

import { auth } from "../../firebase";
import CustomUserMenu from "../CustomUserMenu";

function LocationDisplay() {
  const location = useLocation();
  return <div data-testid="current-path">{location.pathname}</div>;
}

function TestTree({ user }) {
  return (
    <MemoryRouter initialEntries={["/ai"]}>
      <div data-testid="outside-area">Outside</div>
      <CustomUserMenu user={user} />
      <LocationDisplay />
      <Routes>
        <Route path="/" element={<div>Home Destination</div>} />
        <Route path="/ai" element={<div>Dashboard Destination</div>} />
      </Routes>
    </MemoryRouter>
  );
}

function renderMenu(user) {
  const utils = render(<TestTree user={user} />);
  const rerenderUser = (nextUser) => utils.rerender(<TestTree user={nextUser} />);
  return { ...utils, rerenderUser };
}

describe("CustomUserMenu", () => {
  beforeEach(() => {
    mockSignOut.mockResolvedValue(undefined);
  });

  // CM-01
  it("renders nothing when user is null", () => {
    const { container } = render(
      <MemoryRouter>
        <CustomUserMenu user={null} />
      </MemoryRouter>,
    );

    expect(container).toBeEmptyDOMElement();
  });

  // CM-02
  it("renders trigger, valid photo, and dropdown details for an authenticated user", async () => {
    const user = userEvent.setup();
    renderMenu({
      uid: "u1",
      displayName: "Jane Doe",
      email: "jane@example.test",
      photoURL: "https://cdn.example.test/jane.jpg",
    });

    const trigger = screen.getByRole("button", { name: /jane/i });
    expect(trigger).toBeInTheDocument();
    expect(screen.getByText("Jane")).toBeInTheDocument();

    const triggerAvatar = screen.getByAltText("Jane Doe");
    expect(triggerAvatar).toHaveAttribute("src", "https://cdn.example.test/jane.jpg");
    expect(triggerAvatar).toHaveStyle({ width: "26px", height: "26px" });

    expect(screen.queryByText("jane@example.test")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Sign out" })).not.toBeInTheDocument();

    await user.click(trigger);

    const avatars = screen.getAllByAltText("Jane Doe");
    expect(avatars).toHaveLength(2);
    expect(avatars[1]).toHaveAttribute("src", "https://cdn.example.test/jane.jpg");
    expect(avatars[1]).toHaveStyle({ width: "34px", height: "34px" });
    expect(screen.getByText("Jane Doe")).toBeInTheDocument();
    expect(screen.getByText("jane@example.test")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Sign out" })).toBeInTheDocument();

    await user.click(trigger);

    expect(screen.queryByText("jane@example.test")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Sign out" })).not.toBeInTheDocument();
  });

  // CM-03
  it.each([
    { label: "undefined", photoURL: undefined },
    { label: "null", photoURL: null },
    { label: "empty string", photoURL: "" },
    { label: "whitespace only", photoURL: "   " },
  ])(
    "renders local initials fallback without an img element when photoURL is $label",
    async ({ photoURL }) => {
      const user = userEvent.setup();
      renderMenu({
        uid: "u1",
        displayName: "John Doe",
        email: "john@example.test",
        photoURL,
      });

      expect(screen.queryByRole("img")).not.toBeInTheDocument();
      const triggerFallback = screen.getByText("JD");
      expect(triggerFallback).toHaveAttribute("aria-hidden", "true");
      expect(triggerFallback).toHaveStyle({ width: "26px", height: "26px" });

      await user.click(screen.getByRole("button", { name: "John" }));

      expect(screen.queryByRole("img")).not.toBeInTheDocument();
      const fallbacks = screen.getAllByText("JD");
      expect(fallbacks).toHaveLength(2);
      fallbacks.forEach((el) => expect(el).toHaveAttribute("aria-hidden", "true"));
      expect(fallbacks[1]).toHaveStyle({ width: "34px", height: "34px" });
    },
  );

  // CM-03 (whitespace trimming on valid photoURL)
  it("trims surrounding whitespace from a valid photoURL", () => {
    renderMenu({
      uid: "u1",
      displayName: "Jane Doe",
      email: "jane@example.test",
      photoURL: "  https://cdn.example.test/trimmed.jpg  ",
    });

    const avatar = screen.getByAltText("Jane Doe");
    expect(avatar).toHaveAttribute("src", "https://cdn.example.test/trimmed.jpg");
  });

  // CM-04
  it.each([
    {
      label: "single-word name",
      displayName: "Alice",
      email: "alice@example.test",
      expectedInitials: "A",
      expectedTrigger: "Alice",
    },
    {
      label: "multi-word name",
      displayName: "Mary Jane Watson",
      email: "mjw@example.test",
      expectedInitials: "MW",
      expectedTrigger: "Mary",
    },
    {
      label: "missing displayName with email",
      displayName: null,
      email: "sam@example.test",
      expectedInitials: "S",
      expectedTrigger: "User",
    },
    {
      label: "missing name and email",
      displayName: "",
      email: null,
      expectedInitials: "U",
      expectedTrigger: "User",
    },
    {
      label: "whitespace-only name and email",
      displayName: "   ",
      email: "   ",
      expectedInitials: "U",
      expectedTrigger: "User",
    },
    {
      label: "supplementary Unicode code points",
      displayName: "𝕁ohn 𝔻oe",
      email: "unicode@example.test",
      expectedInitials: "𝕁𝔻",
      expectedTrigger: "𝕁ohn",
    },
    {
      label: "uppercase expansion bounded to two characters",
      displayName: "ß ß",
      email: "expansion@example.test",
      expectedInitials: "SS",
      expectedTrigger: "ß",
    },
  ])(
    "derives bounded initials and trigger label for $label",
    ({ displayName, email, expectedInitials, expectedTrigger }) => {
      renderMenu({
        uid: "u1",
        displayName,
        email,
        photoURL: null,
      });

      expect(screen.queryByRole("img")).not.toBeInTheDocument();
      const trigger = screen.getByRole("button", { name: expectedTrigger });
      expect(trigger).toHaveTextContent(expectedTrigger);

      const fallback = screen.getByText(expectedInitials);
      expect(fallback).toHaveAttribute("aria-hidden", "true");
    },
  );

  // CM-05A
  it("falls back across both avatar locations on navbar image error and persists across toggles", async () => {
    const user = userEvent.setup();
    renderMenu({
      uid: "u1",
      displayName: "John Doe",
      email: "john@example.test",
      photoURL: "https://cdn.example.test/broken.jpg",
    });

    const navbarImg = screen.getByAltText("John Doe");
    fireEvent.error(navbarImg);

    expect(screen.queryByRole("img")).not.toBeInTheDocument();
    expect(screen.getByText("JD")).toHaveAttribute("aria-hidden", "true");

    const trigger = screen.getByRole("button", { name: "John" });
    await user.click(trigger);

    expect(screen.queryByRole("img")).not.toBeInTheDocument();
    expect(screen.getAllByText("JD")).toHaveLength(2);

    await user.click(trigger);
    await user.click(trigger);

    expect(screen.queryByRole("img")).not.toBeInTheDocument();
    expect(screen.getAllByText("JD")).toHaveLength(2);
  });

  // CM-05B
  it("switches both avatars on dropdown image error and preserves failure across same-identity rerenders", async () => {
    const user = userEvent.setup();
    const { rerenderUser } = renderMenu({
      uid: "u1",
      displayName: "John Doe",
      email: "john@example.test",
      photoURL: "https://cdn.example.test/broken-open.jpg",
    });

    await user.click(screen.getByRole("button", { name: /john/i }));
    const avatars = screen.getAllByAltText("John Doe");
    expect(avatars).toHaveLength(2);

    fireEvent.error(avatars[1]);

    expect(screen.queryByRole("img")).not.toBeInTheDocument();
    expect(screen.getAllByText("JD")).toHaveLength(2);

    rerenderUser({
      uid: "u1",
      displayName: "John Doe",
      email: "john@example.test",
      photoURL: "https://cdn.example.test/broken-open.jpg",
    });

    expect(screen.queryByRole("img")).not.toBeInTheDocument();
    expect(screen.getAllByText("JD")).toHaveLength(2);
  });

  // CM-06A
  it("resets image failure state across User A -> User B -> User A while remaining mounted", () => {
    const userA = {
      uid: "uA",
      displayName: "Alice Alpha",
      email: "alice@example.test",
      photoURL: "https://cdn.example.test/alice.jpg",
    };
    const userB = {
      uid: "uB",
      displayName: "Bob Beta",
      email: "bob@example.test",
      photoURL: "https://cdn.example.test/bob.jpg",
    };

    const { rerenderUser } = renderMenu(userA);
    fireEvent.error(screen.getByAltText("Alice Alpha"));

    expect(screen.queryByRole("img")).not.toBeInTheDocument();
    expect(screen.getByText("AA")).toBeInTheDocument();

    rerenderUser(userB);
    expect(screen.getByText("Bob")).toBeInTheDocument();
    expect(screen.getByAltText("Bob Beta")).toHaveAttribute(
      "src",
      "https://cdn.example.test/bob.jpg",
    );

    rerenderUser(userA);
    expect(screen.getByText("Alice")).toBeInTheDocument();
    expect(screen.getByAltText("Alice Alpha")).toHaveAttribute(
      "src",
      "https://cdn.example.test/alice.jpg",
    );
  });

  // CM-06B
  it("resets image failure state across User A -> null -> User A while remaining mounted", () => {
    const userA = {
      uid: "uA",
      displayName: "Alice Alpha",
      email: "alice@example.test",
      photoURL: "https://cdn.example.test/alice.jpg",
    };

    const { rerenderUser } = renderMenu(userA);
    fireEvent.error(screen.getByAltText("Alice Alpha"));

    expect(screen.queryByRole("img")).not.toBeInTheDocument();
    expect(screen.getByText("AA")).toBeInTheDocument();

    rerenderUser(null);
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    expect(screen.queryByText("Alice")).not.toBeInTheDocument();

    rerenderUser(userA);
    expect(screen.getByAltText("Alice Alpha")).toHaveAttribute(
      "src",
      "https://cdn.example.test/alice.jpg",
    );
  });

  // CM-07A
  it("resets image failure state for the same user across Photo URL A -> URL B -> URL A", () => {
    const baseUser = {
      uid: "u1",
      displayName: "Jane Doe",
      email: "jane@example.test",
    };

    const { rerenderUser } = renderMenu({
      ...baseUser,
      photoURL: "https://cdn.example.test/url-a.jpg",
    });

    fireEvent.error(screen.getByAltText("Jane Doe"));
    expect(screen.queryByRole("img")).not.toBeInTheDocument();
    expect(screen.getByText("JD")).toBeInTheDocument();

    rerenderUser({
      ...baseUser,
      photoURL: "https://cdn.example.test/url-b.jpg",
    });
    expect(screen.getByAltText("Jane Doe")).toHaveAttribute(
      "src",
      "https://cdn.example.test/url-b.jpg",
    );

    rerenderUser({
      ...baseUser,
      photoURL: "https://cdn.example.test/url-a.jpg",
    });
    expect(screen.getByAltText("Jane Doe")).toHaveAttribute(
      "src",
      "https://cdn.example.test/url-a.jpg",
    );
  });

  // CM-07B
  it("resets prior failure when User B authenticates with the same photoURL as User A", () => {
    const sharedPhoto = "https://cdn.example.test/shared.jpg";
    const { rerenderUser } = renderMenu({
      uid: "uA",
      displayName: "Alice Alpha",
      email: "alice@example.test",
      photoURL: sharedPhoto,
    });

    fireEvent.error(screen.getByAltText("Alice Alpha"));
    expect(screen.queryByRole("img")).not.toBeInTheDocument();
    expect(screen.getByText("AA")).toBeInTheDocument();

    rerenderUser({
      uid: "uB",
      displayName: "Bob Beta",
      email: "bob@example.test",
      photoURL: sharedPhoto,
    });

    expect(screen.getByText("Bob")).toBeInTheDocument();
    expect(screen.getByAltText("Bob Beta")).toHaveAttribute("src", sharedPhoto);
  });

  // CM-08 (detached DOM event test)
  it("ignores detached prior image error events and keeps active error handler functional", () => {
    const { rerenderUser } = renderMenu({
      uid: "u1",
      displayName: "Jane Doe",
      email: "jane@example.test",
      photoURL: "https://cdn.example.test/old.jpg",
    });

    const oldImg = screen.getByAltText("Jane Doe");

    rerenderUser({
      uid: "u1",
      displayName: "Jane Doe",
      email: "jane@example.test",
      photoURL: "https://cdn.example.test/new.jpg",
    });

    const newImg = screen.getByAltText("Jane Doe");
    expect(newImg).not.toBe(oldImg);
    expect(newImg).toHaveAttribute("src", "https://cdn.example.test/new.jpg");
    expect(oldImg.isConnected).toBe(false);

    fireEvent.error(oldImg);
    expect(screen.getByAltText("Jane Doe")).toBe(newImg);

    fireEvent.error(newImg);
    expect(screen.queryByRole("img")).not.toBeInTheDocument();
    expect(screen.getByText("JD")).toBeInTheDocument();
  });

  // CM-09
  it("opens, closes on toggle, ignores inside mousedown, and closes on outside mousedown", async () => {
    const user = userEvent.setup();
    renderMenu({
      uid: "u1",
      displayName: "Jane Doe",
      email: "jane@example.test",
      photoURL: null,
    });

    const trigger = screen.getByRole("button", { name: "Jane" });
    await user.click(trigger);

    expect(screen.getByRole("button", { name: "Sign out" })).toBeInTheDocument();

    fireEvent.mouseDown(screen.getByText("jane@example.test"));
    expect(screen.getByRole("button", { name: "Sign out" })).toBeInTheDocument();

    fireEvent.mouseDown(screen.getByTestId("outside-area"));
    expect(screen.queryByRole("button", { name: "Sign out" })).not.toBeInTheDocument();

    await user.click(trigger);
    expect(screen.getByRole("button", { name: "Sign out" })).toBeInTheDocument();

    await user.click(trigger);
    expect(screen.queryByRole("button", { name: "Sign out" })).not.toBeInTheDocument();
  });

  // CM-10
  it("preserves accessible button names and aria-hidden decorative initials", async () => {
    const user = userEvent.setup();
    const { rerenderUser } = renderMenu({
      uid: "u1",
      displayName: "Jane Doe",
      email: "jane@example.test",
      photoURL: "https://cdn.example.test/jane.jpg",
    });

    expect(screen.getByRole("button", { name: /jane/i })).toBeInTheDocument();

    rerenderUser({
      uid: "u1",
      displayName: "Jane Doe",
      email: "jane@example.test",
      photoURL: null,
    });

    expect(screen.getByRole("button", { name: "Jane" })).toBeInTheDocument();
    expect(screen.getByText("JD")).toHaveAttribute("aria-hidden", "true");

    rerenderUser({
      uid: "u2",
      displayName: null,
      email: "anon@example.test",
      photoURL: null,
    });

    const anonTrigger = screen.getByRole("button", { name: "User" });
    expect(anonTrigger).toBeInTheDocument();
    expect(screen.getByText("A")).toHaveAttribute("aria-hidden", "true");

    await user.click(anonTrigger);
    expect(screen.getByRole("button", { name: "Sign out" })).toBeInTheDocument();
  });

  // CM-11
  it("calls signOut with auth and navigates to '/' only after signOut resolves", async () => {
    const user = userEvent.setup();
    let resolveSignOut;
    let settled = false;
    const deferredSignOut = new Promise((resolve) => {
      resolveSignOut = () => {
        settled = true;
        resolve();
      };
    });
    mockSignOut.mockImplementationOnce(() => deferredSignOut);

    renderMenu({
      uid: "u1",
      displayName: "Jane Doe",
      email: "jane@example.test",
      photoURL: null,
    });

    try {
      expect(screen.getByTestId("current-path").textContent).toBe("/ai");
      expect(screen.getByText("Dashboard Destination")).toBeInTheDocument();

      await user.click(screen.getByRole("button", { name: "Jane" }));
      await user.click(screen.getByRole("button", { name: "Sign out" }));

      expect(mockSignOut).toHaveBeenCalledTimes(1);
      expect(mockSignOut).toHaveBeenCalledWith(auth);
      expect(screen.getByTestId("current-path").textContent).toBe("/ai");
      expect(screen.queryByText("Home Destination")).not.toBeInTheDocument();

      await act(async () => {
        resolveSignOut();
        await deferredSignOut;
      });

      expect(screen.getByTestId("current-path").textContent).toBe("/");
      expect(screen.getByText("Home Destination")).toBeInTheDocument();
    } finally {
      if (!settled) {
        await act(async () => {
          resolveSignOut?.();
          await deferredSignOut;
        });
      }
    }
  });

  // CM-13
  it("removes the registered document mousedown listener cleanly on unmount", async () => {
    const user = userEvent.setup();
    const addSpy = vi.spyOn(document, "addEventListener");
    const removeSpy = vi.spyOn(document, "removeEventListener");
    addSpy.mockClear();

    const { unmount } = renderMenu({
      uid: "u1",
      displayName: "Jane Doe",
      email: "jane@example.test",
      photoURL: null,
    });

    const mousedownCalls = addSpy.mock.calls.filter(
      ([eventName]) => eventName === "mousedown",
    );
    expect(mousedownCalls).toHaveLength(1);
    const registeredHandler = mousedownCalls[0][1];

    await user.click(screen.getByRole("button", { name: "Jane" }));
    expect(screen.getByRole("button", { name: "Sign out" })).toBeInTheDocument();

    unmount();

    expect(removeSpy).toHaveBeenCalledWith("mousedown", registeredHandler);
    expect(() => fireEvent.mouseDown(document.body)).not.toThrow();
  });

  // CM-12A & CM-12B
  it("keeps current route, shows generic role='alert', and hides raw Firebase error details on rejection", async () => {
    const user = userEvent.setup();
    const rawFirebaseError = new Error(
      "Firebase: Error (auth/network-request-failed).",
    );
    rawFirebaseError.code = "auth/network-request-failed";
    mockSignOut.mockRejectedValueOnce(rawFirebaseError);

    renderMenu({
      uid: "u1",
      displayName: "Jane Doe",
      email: "jane@example.test",
      photoURL: null,
    });

    await user.click(screen.getByRole("button", { name: "Jane" }));
    await user.click(screen.getByRole("button", { name: "Sign out" }));

    expect(screen.getByTestId("current-path").textContent).toBe("/ai");
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Unable to sign out. Please try again.",
    );
    expect(document.body.textContent).not.toContain("auth/network-request-failed");
    expect(document.body.textContent).not.toContain("Firebase:");
    expect(screen.getByRole("button", { name: "Sign out" })).not.toBeDisabled();
  });

  // CM-12C
  it.each([
    { label: "a string", rejection: "unexpected-network-failure" },
    { label: "null", rejection: null },
  ])("handles non-Error rejection value ($label) safely", async ({ rejection }) => {
    const user = userEvent.setup();
    mockSignOut.mockRejectedValueOnce(rejection);

    renderMenu({
      uid: "u1",
      displayName: "Jane Doe",
      email: "jane@example.test",
      photoURL: null,
    });

    await user.click(screen.getByRole("button", { name: "Jane" }));
    await user.click(screen.getByRole("button", { name: "Sign out" }));

    expect(screen.getByTestId("current-path").textContent).toBe("/ai");
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Unable to sign out. Please try again.",
    );
    expect(screen.getByRole("button", { name: "Sign out" })).not.toBeDisabled();
  });

  // CM-12D (synchronous pre-commit guard + committed disabled button)
  it("prevents duplicate signOut invocations via synchronous guard and disabled pending button", async () => {
    const user = userEvent.setup();
    let resolveSignOut;
    let settled = false;
    const deferredSignOut = new Promise((resolve) => {
      resolveSignOut = () => {
        settled = true;
        resolve();
      };
    });
    mockSignOut.mockImplementationOnce(() => deferredSignOut);

    renderMenu({
      uid: "u1",
      displayName: "Jane Doe",
      email: "jane@example.test",
      photoURL: null,
    });

    try {
      await user.click(screen.getByRole("button", { name: "Jane" }));
      const signOutBtn = screen.getByRole("button", { name: "Sign out" });

      // Trigger two synchronous clicks before React commits disabled={true}
      act(() => {
        signOutBtn.click();
        signOutBtn.click();
      });

      expect(mockSignOut).toHaveBeenCalledTimes(1);
      const pendingBtn = screen.getByRole("button", { name: "Signing out..." });
      expect(pendingBtn).toBeDisabled();

      await user.click(pendingBtn);
      expect(mockSignOut).toHaveBeenCalledTimes(1);

      await act(async () => {
        resolveSignOut();
        await deferredSignOut;
      });
      expect(screen.getByTestId("current-path").textContent).toBe("/");
    } finally {
      if (!settled) {
        await act(async () => {
          resolveSignOut?.();
          await deferredSignOut;
        });
      }
    }
  });

  // CM-12E
  it("clears previous error on retry and navigates to '/' after retry succeeds", async () => {
    const user = userEvent.setup();
    let resolveRetry;
    let settled = false;
    const deferredRetry = new Promise((resolve) => {
      resolveRetry = () => {
        settled = true;
        resolve();
      };
    });

    mockSignOut
      .mockRejectedValueOnce(new Error("temporary outage"))
      .mockImplementationOnce(() => deferredRetry);

    renderMenu({
      uid: "u1",
      displayName: "Jane Doe",
      email: "jane@example.test",
      photoURL: null,
    });

    try {
      await user.click(screen.getByRole("button", { name: "Jane" }));
      await user.click(screen.getByRole("button", { name: "Sign out" }));

      expect(screen.getByRole("alert")).toHaveTextContent(
        "Unable to sign out. Please try again.",
      );
      expect(screen.getByTestId("current-path").textContent).toBe("/ai");

      await user.click(screen.getByRole("button", { name: "Sign out" }));

      expect(mockSignOut).toHaveBeenCalledTimes(2);
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Signing out..." })).toBeDisabled();

      await act(async () => {
        resolveRetry();
        await deferredRetry;
      });

      expect(screen.getByTestId("current-path").textContent).toBe("/");
      expect(screen.getByText("Home Destination")).toBeInTheDocument();
    } finally {
      if (!settled) {
        await act(async () => {
          resolveRetry?.();
          await deferredRetry;
        });
      }
    }
  });

  // CM-12F
  it("preserves pending disabled state when closing and reopening dropdown", async () => {
    const user = userEvent.setup();
    let resolveSignOut;
    let settled = false;
    const deferredSignOut = new Promise((resolve) => {
      resolveSignOut = () => {
        settled = true;
        resolve();
      };
    });
    mockSignOut.mockImplementationOnce(() => deferredSignOut);

    renderMenu({
      uid: "u1",
      displayName: "Jane Doe",
      email: "jane@example.test",
      photoURL: null,
    });

    try {
      const trigger = screen.getByRole("button", { name: "Jane" });
      await user.click(trigger);
      await user.click(screen.getByRole("button", { name: "Sign out" }));

      expect(screen.getByRole("button", { name: "Signing out..." })).toBeDisabled();

      // Close via outside mousedown, then reopen
      fireEvent.mouseDown(screen.getByTestId("outside-area"));
      expect(screen.queryByRole("button", { name: /signing out/i })).not.toBeInTheDocument();

      await user.click(trigger);
      expect(screen.getByRole("button", { name: "Signing out..." })).toBeDisabled();

      await act(async () => {
        resolveSignOut();
        await deferredSignOut;
      });
    } finally {
      if (!settled) {
        await act(async () => {
          resolveSignOut?.();
          await deferredSignOut;
        });
      }
    }
  });

  // CM-12G
  it("retains sign-out error when failure occurs while closed without reopening automatically", async () => {
    const user = userEvent.setup();
    let rejectSignOut;
    let settled = false;
    const deferredSignOut = new Promise((_, reject) => {
      rejectSignOut = (err) => {
        settled = true;
        reject(err);
      };
    });
    mockSignOut.mockImplementationOnce(() => deferredSignOut);

    renderMenu({
      uid: "u1",
      displayName: "Jane Doe",
      email: "jane@example.test",
      photoURL: null,
    });

    try {
      const trigger = screen.getByRole("button", { name: "Jane" });
      await user.click(trigger);
      await user.click(screen.getByRole("button", { name: "Sign out" }));

      // Close dropdown while signOut is pending
      fireEvent.mouseDown(screen.getByTestId("outside-area"));
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();

      await act(async () => {
        rejectSignOut(new Error("failed while closed"));
        try {
          await deferredSignOut;
        } catch {
          // Handled inside component
        }
      });

      // Dropdown remains closed automatically
      expect(screen.queryByRole("button", { name: /sign out/i })).not.toBeInTheDocument();
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();

      // Reopening shows retained error and enabled retry button
      await user.click(trigger);
      expect(screen.getByRole("alert")).toHaveTextContent(
        "Unable to sign out. Please try again.",
      );
      expect(screen.getByRole("button", { name: "Sign out" })).not.toBeDisabled();
    } finally {
      if (!settled) {
        await act(async () => {
          rejectSignOut?.(new Error("cleanup"));
          try {
            await deferredSignOut;
          } catch {
            // Cleanup
          }
        });
      }
    }
  });

  // CM-12H
  it("preserves pending sign-out ownership across same-user rerenders and photoURL changes", async () => {
    const user = userEvent.setup();
    let resolveSignOut;
    let settled = false;
    const deferredSignOut = new Promise((resolve) => {
      resolveSignOut = () => {
        settled = true;
        resolve();
      };
    });
    mockSignOut.mockImplementationOnce(() => deferredSignOut);

    const { rerenderUser } = renderMenu({
      uid: "u1",
      displayName: "Jane Doe",
      email: "jane@example.test",
      photoURL: "https://cdn.example.test/p1.jpg",
    });

    try {
      await user.click(screen.getByRole("button", { name: /jane/i }));
      await user.click(screen.getByRole("button", { name: "Sign out" }));
      expect(screen.getByRole("button", { name: "Signing out..." })).toBeDisabled();

      rerenderUser({
        uid: "u1",
        displayName: "Jane Doe",
        email: "jane@example.test",
        photoURL: "https://cdn.example.test/p2.jpg",
      });

      expect(screen.getByRole("button", { name: "Signing out..." })).toBeDisabled();

      await act(async () => {
        resolveSignOut();
        await deferredSignOut;
      });

      expect(screen.getByTestId("current-path").textContent).toBe("/");
    } finally {
      if (!settled) {
        await act(async () => {
          resolveSignOut?.();
          await deferredSignOut;
        });
      }
    }
  });

  // CM-12I
  it("navigates to '/' when normal user -> null occurs before signOut resolves while mounted", async () => {
    const user = userEvent.setup();
    let resolveSignOut;
    let settled = false;
    const deferredSignOut = new Promise((resolve) => {
      resolveSignOut = () => {
        settled = true;
        resolve();
      };
    });
    mockSignOut.mockImplementationOnce(() => deferredSignOut);

    const { rerenderUser } = renderMenu({
      uid: "uA",
      displayName: "Alice Alpha",
      email: "alice@example.test",
      photoURL: null,
    });

    try {
      await user.click(screen.getByRole("button", { name: "Alice" }));
      await user.click(screen.getByRole("button", { name: "Sign out" }));

      rerenderUser(null);
      expect(screen.queryByRole("button")).not.toBeInTheDocument();

      await act(async () => {
        resolveSignOut();
        await deferredSignOut;
      });

      expect(screen.getByTestId("current-path").textContent).toBe("/");
      expect(screen.getByText("Home Destination")).toBeInTheDocument();
    } finally {
      if (!settled) {
        await act(async () => {
          resolveSignOut?.();
          await deferredSignOut;
        });
      }
    }
  });

  // Simulated route-guard interaction (test harness simulation, not App.jsx production Firebase)
  it("does not override a simulated route-guard redirect to /sign-in after CustomUserMenu unmounts", async () => {
    const user = userEvent.setup();
    let resolveSignOut;
    let settled = false;
    const deferredSignOut = new Promise((resolve) => {
      resolveSignOut = () => {
        settled = true;
        resolve();
      };
    });
    mockSignOut.mockImplementationOnce(() => deferredSignOut);

    function SimulatedProtectedRoute({ currentUser, children }) {
      const location = useLocation();
      if (!currentUser) {
        return <Navigate to="/sign-in" state={{ from: location }} replace />;
      }
      return children;
    }

    function SimulatedProtectedHarness({ currentUser }) {
      return (
        <MemoryRouter initialEntries={["/ai"]}>
          <LocationDisplay />
          <Routes>
            <Route path="/" element={<div>Home Destination</div>} />
            <Route path="/sign-in" element={<div>Simulated SignIn Page</div>} />
            <Route
              path="/ai"
              element={
                <SimulatedProtectedRoute currentUser={currentUser}>
                  <CustomUserMenu user={currentUser} />
                </SimulatedProtectedRoute>
              }
            />
          </Routes>
        </MemoryRouter>
      );
    }

    const userA = {
      uid: "uA",
      displayName: "Alice Alpha",
      email: "alice@example.test",
      photoURL: null,
    };
    const { rerender } = render(<SimulatedProtectedHarness currentUser={userA} />);

    try {
      expect(screen.getByTestId("current-path").textContent).toBe("/ai");

      await user.click(screen.getByRole("button", { name: "Alice" }));
      await user.click(screen.getByRole("button", { name: "Sign out" }));

      rerender(<SimulatedProtectedHarness currentUser={null} />);
      expect(screen.queryByRole("button")).not.toBeInTheDocument();
      expect(screen.getByTestId("current-path").textContent).toBe("/sign-in");
      expect(screen.getByText("Simulated SignIn Page")).toBeInTheDocument();

      await act(async () => {
        resolveSignOut();
        await deferredSignOut;
      });

      expect(screen.getByTestId("current-path").textContent).toBe("/sign-in");
      expect(screen.queryByText("Home Destination")).not.toBeInTheDocument();
    } finally {
      if (!settled) {
        await act(async () => {
          resolveSignOut?.();
          await deferredSignOut;
        });
      }
    }
  });

  // CM-12J + Step 13D (Account A -> B while pending; pending UI, duplicate guard, and release)
  it("ignores stale User A resolution for User B, keeps pending UI while locked, and releases guard once settled", async () => {
    const user = userEvent.setup();
    let resolveA;
    let settledA = false;
    const deferredA = new Promise((resolve) => {
      resolveA = () => {
        settledA = true;
        resolve();
      };
    });
    let resolveB;
    let settledB = false;
    const deferredB = new Promise((resolve) => {
      resolveB = () => {
        settledB = true;
        resolve();
      };
    });

    mockSignOut
      .mockImplementationOnce(() => deferredA)
      .mockImplementationOnce(() => deferredB);

    const { rerenderUser } = renderMenu({
      uid: "uA",
      displayName: "Alice Alpha",
      email: "alice@example.test",
      photoURL: null,
    });

    try {
      await user.click(screen.getByRole("button", { name: "Alice" }));
      await user.click(screen.getByRole("button", { name: "Sign out" }));

      // Switch to User B while User A's signOut is still in flight
      rerenderUser({
        uid: "uB",
        displayName: "Bob Beta",
        email: "bob@example.test",
        photoURL: null,
      });

      // Dropdown resets closed for User B
      expect(screen.queryByRole("button", { name: /sign/i })).not.toBeInTheDocument();

      // Reopening User B's dropdown reflects the active in-flight lock
      await user.click(screen.getByRole("button", { name: "Bob" }));
      const bobPendingBtn = screen.getByRole("button", { name: "Signing out..." });
      expect(bobPendingBtn).toBeDisabled();

      await user.click(bobPendingBtn);
      expect(mockSignOut).toHaveBeenCalledTimes(1);

      // Old User A promise resolves -> must NOT navigate User B, and clears pending lock
      await act(async () => {
        resolveA();
        await deferredA;
      });

      expect(screen.getByTestId("current-path").textContent).toBe("/ai");
      expect(screen.getByText("Bob")).toBeInTheDocument();
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();

      const bobEnabledBtn = screen.getByRole("button", { name: "Sign out" });
      expect(bobEnabledBtn).not.toBeDisabled();

      // Now guard is released -> User B can initiate sign-out cleanly
      await user.click(bobEnabledBtn);
      expect(mockSignOut).toHaveBeenCalledTimes(2);
      expect(screen.getByRole("button", { name: "Signing out..." })).toBeDisabled();

      await act(async () => {
        resolveB();
        await deferredB;
      });
      expect(screen.getByTestId("current-path").textContent).toBe("/");
    } finally {
      if (!settledA) {
        await act(async () => {
          resolveA?.();
          await deferredA;
        });
      }
      if (!settledB) {
        await act(async () => {
          resolveB?.();
          await deferredB;
        });
      }
    }
  });

  // CM-12J (stale rejection for User B)
  it("ignores stale User A rejection when User B is authenticated and clears pending lock for User B", async () => {
    const user = userEvent.setup();
    let rejectA;
    let settledA = false;
    const deferredA = new Promise((_, reject) => {
      rejectA = (err) => {
        settledA = true;
        reject(err);
      };
    });
    mockSignOut
      .mockImplementationOnce(() => deferredA)
      .mockResolvedValueOnce(undefined);

    const { rerenderUser } = renderMenu({
      uid: "uA",
      displayName: "Alice Alpha",
      email: "alice@example.test",
      photoURL: null,
    });

    try {
      await user.click(screen.getByRole("button", { name: "Alice" }));
      await user.click(screen.getByRole("button", { name: "Sign out" }));

      rerenderUser({
        uid: "uB",
        displayName: "Bob Beta",
        email: "bob@example.test",
        photoURL: null,
      });

      await user.click(screen.getByRole("button", { name: "Bob" }));
      expect(screen.getByRole("button", { name: "Signing out..." })).toBeDisabled();

      await act(async () => {
        rejectA(new Error("old user A failure"));
        try {
          await deferredA;
        } catch {
          // Handled inside component
        }
      });

      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      expect(screen.getByTestId("current-path").textContent).toBe("/ai");
      const bobEnabledBtn = screen.getByRole("button", { name: "Sign out" });
      expect(bobEnabledBtn).not.toBeDisabled();

      await user.click(bobEnabledBtn);
      expect(mockSignOut).toHaveBeenCalledTimes(2);
      await waitFor(() => {
        expect(screen.getByTestId("current-path").textContent).toBe("/");
      });
    } finally {
      if (!settledA) {
        await act(async () => {
          rejectA?.(new Error("cleanup"));
          try {
            await deferredA;
          } catch {
            // Cleanup
          }
        });
      }
    }
  });

  // Step 13A: A -> null -> A (stale resolution)
  it("ignores stale A completion across A -> null -> A reauthentication and preserves pending UI until settled", async () => {
    const user = userEvent.setup();
    let resolveA;
    let settled = false;
    const deferredA = new Promise((resolve) => {
      resolveA = () => {
        settled = true;
        resolve();
      };
    });
    mockSignOut
      .mockImplementationOnce(() => deferredA)
      .mockResolvedValueOnce(undefined);

    const userA = {
      uid: "uA",
      displayName: "Alice Alpha",
      email: "alice@example.test",
      photoURL: null,
    };
    const { rerenderUser } = renderMenu(userA);

    try {
      await user.click(screen.getByRole("button", { name: "Alice" }));
      await user.click(screen.getByRole("button", { name: "Sign out" }));

      rerenderUser(null);
      rerenderUser(userA);

      await user.click(screen.getByRole("button", { name: "Alice" }));
      expect(screen.getByRole("button", { name: "Signing out..." })).toBeDisabled();
      expect(mockSignOut).toHaveBeenCalledTimes(1);

      await act(async () => {
        resolveA();
        await deferredA;
      });

      expect(screen.getByTestId("current-path").textContent).toBe("/ai");
      expect(screen.getByText("Alice")).toBeInTheDocument();
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();

      // Guard released -> new session A can sign out cleanly
      const enabledBtn = screen.getByRole("button", { name: "Sign out" });
      expect(enabledBtn).not.toBeDisabled();
      await user.click(enabledBtn);
      expect(mockSignOut).toHaveBeenCalledTimes(2);
      await waitFor(() => {
        expect(screen.getByTestId("current-path").textContent).toBe("/");
      });
    } finally {
      if (!settled) {
        await act(async () => {
          resolveA?.();
          await deferredA;
        });
      }
    }
  });

  // Step 13B: A -> null -> A (stale rejection)
  it("ignores stale A rejection across A -> null -> A reauthentication and clears pending UI on settlement", async () => {
    const user = userEvent.setup();
    let rejectA;
    let settled = false;
    const deferredA = new Promise((_, reject) => {
      rejectA = (err) => {
        settled = true;
        reject(err);
      };
    });
    mockSignOut.mockImplementationOnce(() => deferredA);

    const userA = {
      uid: "uA",
      displayName: "Alice Alpha",
      email: "alice@example.test",
      photoURL: null,
    };
    const { rerenderUser } = renderMenu(userA);

    try {
      await user.click(screen.getByRole("button", { name: "Alice" }));
      await user.click(screen.getByRole("button", { name: "Sign out" }));

      rerenderUser(null);
      rerenderUser(userA);

      await user.click(screen.getByRole("button", { name: "Alice" }));
      expect(screen.getByRole("button", { name: "Signing out..." })).toBeDisabled();

      await act(async () => {
        rejectA(new Error("stale reauth failure"));
        try {
          await deferredA;
        } catch {
          // Handled inside component
        }
      });

      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      expect(screen.getByTestId("current-path").textContent).toBe("/ai");
      expect(screen.getByRole("button", { name: "Sign out" })).not.toBeDisabled();
    } finally {
      if (!settled) {
        await act(async () => {
          rejectA?.(new Error("cleanup"));
          try {
            await deferredA;
          } catch {
            // Cleanup
          }
        });
      }
    }
  });

  // Step 13C: A -> B -> A
  it("does not let an old A operation regain ownership across A -> B -> A and preserves pending UI until settled", async () => {
    const user = userEvent.setup();
    let resolveA;
    let settled = false;
    const deferredA = new Promise((resolve) => {
      resolveA = () => {
        settled = true;
        resolve();
      };
    });
    mockSignOut.mockImplementationOnce(() => deferredA);

    const userA = {
      uid: "uA",
      displayName: "Alice Alpha",
      email: "alice@example.test",
      photoURL: null,
    };
    const userB = {
      uid: "uB",
      displayName: "Bob Beta",
      email: "bob@example.test",
      photoURL: null,
    };

    const { rerenderUser } = renderMenu(userA);

    try {
      await user.click(screen.getByRole("button", { name: "Alice" }));
      await user.click(screen.getByRole("button", { name: "Sign out" }));

      rerenderUser(userB);
      rerenderUser(userA);

      await user.click(screen.getByRole("button", { name: "Alice" }));
      expect(screen.getByRole("button", { name: "Signing out..." })).toBeDisabled();

      await act(async () => {
        resolveA();
        await deferredA;
      });

      expect(screen.getByTestId("current-path").textContent).toBe("/ai");
      expect(screen.getByText("Alice")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Sign out" })).not.toBeDisabled();
    } finally {
      if (!settled) {
        await act(async () => {
          resolveA?.();
          await deferredA;
        });
      }
    }
  });

  // CM-12K (unmount while pending: resolve and reject with observable route assertion)
  it("ignores pending signOut resolution and rejection after component unmount", async () => {
    const user = userEvent.setup();
    function UnmountHarness({ showMenu, menuUser }) {
      return (
        <MemoryRouter initialEntries={["/ai"]}>
          {showMenu && <CustomUserMenu user={menuUser} />}
          <LocationDisplay />
          <Routes>
            <Route path="/" element={<div>Home Destination</div>} />
            <Route path="/ai" element={<div>Dashboard Destination</div>} />
          </Routes>
        </MemoryRouter>
      );
    }

    let resolveOp;
    let settled1 = false;
    const deferredResolve = new Promise((resolve) => {
      resolveOp = () => {
        settled1 = true;
        resolve();
      };
    });
    mockSignOut.mockImplementationOnce(() => deferredResolve);

    const user1 = {
      uid: "u1",
      displayName: "Jane Doe",
      email: "jane@example.test",
      photoURL: null,
    };
    const first = render(<UnmountHarness showMenu menuUser={user1} />);

    try {
      await user.click(screen.getByRole("button", { name: "Jane" }));
      await user.click(screen.getByRole("button", { name: "Sign out" }));
      first.rerender(<UnmountHarness showMenu={false} menuUser={user1} />);
      expect(screen.queryByRole("button")).not.toBeInTheDocument();

      await act(async () => {
        resolveOp();
        await deferredResolve;
      });

      expect(screen.getByTestId("current-path").textContent).toBe("/ai");
      expect(screen.queryByText("Home Destination")).not.toBeInTheDocument();
    } finally {
      first.unmount();
      if (!settled1) {
        await act(async () => {
          resolveOp?.();
          await deferredResolve;
        });
      }
    }

    let rejectOp;
    let settled2 = false;
    const deferredReject = new Promise((_, reject) => {
      rejectOp = (err) => {
        settled2 = true;
        reject(err);
      };
    });
    mockSignOut.mockImplementationOnce(() => deferredReject);

    const user2 = {
      uid: "u2",
      displayName: "John Doe",
      email: "john@example.test",
      photoURL: null,
    };
    const second = render(<UnmountHarness showMenu menuUser={user2} />);

    try {
      await user.click(screen.getByRole("button", { name: "John" }));
      await user.click(screen.getByRole("button", { name: "Sign out" }));
      second.rerender(<UnmountHarness showMenu={false} menuUser={user2} />);
      expect(screen.queryByRole("button")).not.toBeInTheDocument();

      await act(async () => {
        rejectOp(new Error("unmounted failure"));
        try {
          await deferredReject;
        } catch {
          // Handled inside component
        }
      });

      expect(screen.getByTestId("current-path").textContent).toBe("/ai");
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    } finally {
      second.unmount();
      if (!settled2) {
        await act(async () => {
          rejectOp?.(new Error("cleanup"));
          try {
            await deferredReject;
          } catch {
            // Cleanup
          }
        });
      }
    }
  });

  // Step 14: Dropdown lifecycle & error clearing across transitions
  it("resets open dropdown and error across account/null transitions while preserving same-account state", async () => {
    const user = userEvent.setup();
    mockSignOut.mockRejectedValueOnce(new Error("boom"));

    const userA = {
      uid: "uA",
      displayName: "Alice Alpha",
      email: "alice@example.test",
      photoURL: "https://cdn.example.test/a1.jpg",
    };
    const userB = {
      uid: "uB",
      displayName: "Bob Beta",
      email: "bob@example.test",
      photoURL: "https://cdn.example.test/b1.jpg",
    };

    const { rerenderUser } = renderMenu(userA);
    await user.click(screen.getByRole("button", { name: /alice/i }));
    await user.click(screen.getByRole("button", { name: "Sign out" }));
    expect(screen.getByRole("alert")).toBeInTheDocument();

    // Same-account new object & photoURL update preserve open dropdown and error
    rerenderUser({
      ...userA,
      photoURL: "https://cdn.example.test/a2.jpg",
    });
    expect(screen.getByRole("button", { name: "Sign out" })).toBeInTheDocument();
    expect(screen.getByRole("alert")).toBeInTheDocument();

    // A -> B closes dropdown & clears error
    rerenderUser(userB);
    expect(screen.queryByRole("button", { name: "Sign out" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /bob/i }));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    // B -> null -> B remains closed
    rerenderUser(null);
    rerenderUser(userB);
    expect(screen.queryByRole("button", { name: "Sign out" })).not.toBeInTheDocument();

    // A -> null -> A remains closed
    rerenderUser(userA);
    await user.click(screen.getByRole("button", { name: /alice/i }));
    rerenderUser(null);
    rerenderUser(userA);
    expect(screen.queryByRole("button", { name: "Sign out" })).not.toBeInTheDocument();
  });

  // Step 14: Display-name whitespace extraction
  it.each([
    { label: "single word", displayName: "Alice", expectedTrigger: "Alice" },
    { label: "leading and trailing spaces", displayName: "  Alice Smith  ", expectedTrigger: "Alice" },
    { label: "multiple internal spaces", displayName: "Alice   Smith", expectedTrigger: "Alice" },
    { label: "tab-separated words", displayName: "Alice\tSmith", expectedTrigger: "Alice" },
    { label: "whitespace-only name", displayName: "   \t  ", expectedTrigger: "User" },
    { label: "missing displayName", displayName: undefined, expectedTrigger: "User" },
    { label: "supplementary Unicode name", displayName: "𝕁ohn 𝔻oe", expectedTrigger: "𝕁ohn" },
  ])(
    "extracts accessible trigger label safely for $label",
    ({ displayName, expectedTrigger }) => {
      renderMenu({
        uid: "u1",
        displayName,
        email: "user@example.test",
        photoURL: null,
      });

      const trigger = screen.getByRole("button", { name: expectedTrigger });
      expect(trigger).toHaveTextContent(expectedTrigger);
    },
  );
});
