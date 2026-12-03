import { describe, it, expect } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import NavLogo from "../NavLogo";

function LocationDisplay() {
  const location = useLocation();
  return <div data-testid="current-path">{location.pathname}</div>;
}

describe("NavLogo", () => {
  it("renders the logo image and StackPilot branding", () => {
    render(
      <MemoryRouter>
        <NavLogo />
      </MemoryRouter>,
    );

    const logoImage = screen.getByRole("img", { name: "logo" });
    expect(logoImage).toBeInTheDocument();
    expect(logoImage).toHaveAttribute("src");
    expect(logoImage.getAttribute("src")).not.toBe("");
    expect(screen.getByText("StackPilot")).toBeInTheDocument();
  });

  it("navigates to the home route when clicked from a non-home route", async () => {
    const user = userEvent.setup();

    render(
      <MemoryRouter initialEntries={["/ai/debug-assistant"]}>
        <NavLogo />
        <LocationDisplay />
        <Routes>
          <Route path="/" element={<div>Home Destination</div>} />
          <Route path="/ai/debug-assistant" element={<div>Debug Page</div>} />
        </Routes>
      </MemoryRouter>,
    );

    expect(screen.getByTestId("current-path").textContent).toBe(
      "/ai/debug-assistant",
    );
    expect(screen.getByText("Debug Page")).toBeInTheDocument();

    await user.click(screen.getByText("StackPilot"));

    expect(screen.getByTestId("current-path").textContent).toBe("/");
    expect(screen.getByText("Home Destination")).toBeInTheDocument();
  });
});
