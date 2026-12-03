import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";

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
    const deferredSignOut = new Promise((resolve) => {
      resolveSignOut = resolve;
    });
    mockSignOut.mockImplementationOnce(() => deferredSignOut);

    renderMenu({
      uid: "u1",
      displayName: "Jane Doe",
      email: "jane@example.test",
      photoURL: null,
    });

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
  });

  // CM-13
  it("removes the registered document mousedown listener cleanly on unmount", async () => {
    const user = userEvent.setup();
    const addSpy = vi.spyOn(document, "addEventListener");
    const removeSpy = vi.spyOn(document, "removeEventListener");

    const { unmount } = renderMenu({
      uid: "u1",
      displayName: "Jane Doe",
      email: "jane@example.test",
      photoURL: null,
    });

    const mousedownCalls = addSpy.mock.calls.filter(
      ([eventName]) => eventName === "mousedown",
    );
    expect(mousedownCalls.length).toBeGreaterThanOrEqual(1);
    const registeredHandlers = mousedownCalls.map(([, handler]) => handler);

    await user.click(screen.getByRole("button", { name: "Jane" }));
    expect(screen.getByRole("button", { name: "Sign out" })).toBeInTheDocument();

    unmount();

    for (const handler of registeredHandlers) {
      expect(removeSpy).toHaveBeenCalledWith("mousedown", handler);
    }

    expect(() => fireEvent.mouseDown(document.body)).not.toThrow();
  });
});
