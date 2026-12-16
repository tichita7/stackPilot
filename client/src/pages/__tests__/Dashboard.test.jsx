import { StrictMode } from "react";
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
import Dashboard from "../Dashboard";

const EXPECTED_API_BASE_URL =
  import.meta.env.VITE_API_BASE_URL || "https://stackpilot-oom6.onrender.com";

let initialDocumentTitle = "";
let initialObserverUser = null;
let authObserverCallback = null;
let unsubscribeAuthMock = null;
let queuedFetchHandlers = [];
let fetchMock = null;
let consoleErrorSpy = null;

function LocationDisplay() {
  const location = useLocation();
  return <div data-testid="current-path">{location.pathname}</div>;
}

function DashboardHarness({ initialEntry = "/ai", strict = false }) {
  const content = (
    <MemoryRouter initialEntries={[initialEntry]}>
      <LocationDisplay />
      <Routes>
        <Route path="/" element={<div>Home Destination</div>} />
        <Route path="/ai" element={<Dashboard />} />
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

  return strict ? <StrictMode>{content}</StrictMode> : content;
}

function createSyntheticUser(overrides = {}) {
  return {
    uid: "uid-dash-1",
    displayName: "Ada Lovelace",
    email: "ada@example.test",
    photoURL: null,
    getIdToken: vi.fn().mockResolvedValue("token-dash-1"),
    ...overrides,
  };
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

function createJsonResponse(body, { ok = true, status = 200 } = {}) {
  return {
    ok,
    status,
    json: vi.fn().mockResolvedValue(body),
  };
}

function createValidAnalytics(overrides = {}) {
  return {
    time_series_7d: [
      { day: "Mon", total: 2 },
      { day: "Tue", total: 0 },
      { day: "Wed", total: 5 },
      { day: "Thu", total: 1 },
      { day: "Fri", total: 0 },
      { day: "Sat", total: 3 },
      { day: "Sun", total: 4 },
    ],
    telemetry_stream: [
      {
        tool: "debug-assistant",
        input_summary: "TypeError: undefined property",
        tokens_used: 320,
        created_at: "2026-12-03T10:15:30Z",
      },
      {
        tool: "code-explain",
        input_summary: "",
        tokens_used: 210,
        created_at: "2026-12-03T11:00:00Z",
      },
    ],
    metrics: {
      favorite_assistant: "Debug-Assistant (7 runs)",
      workspace_momentum: "+40% growth vs last cycle",
      streak_count: "3 Days Active",
      avg_latency: "420ms",
      optimization_yield: "94.5%",
    },
    ...overrides,
  };
}

function createEmptyAnalytics() {
  return {
    time_series_7d: [
      { day: "Mon", total: 0 },
      { day: "Tue", total: 0 },
      { day: "Wed", total: 0 },
      { day: "Thu", total: 0 },
      { day: "Fri", total: 0 },
      { day: "Sat", total: 0 },
      { day: "Sun", total: 0 },
    ],
    telemetry_stream: [],
    metrics: {
      favorite_assistant: "None (0 runs)",
      workspace_momentum: "+0% growth vs last cycle",
      streak_count: "0 Days Active",
      avg_latency: "—",
      optimization_yield: "—",
    },
  };
}

function emitAuthState(user) {
  auth.currentUser = user;
  if (authObserverCallback) {
    authObserverCallback(user);
  }
}

function renderDashboard({ user = null, strict = false } = {}) {
  initialObserverUser = user;
  auth.currentUser = user;
  return render(<DashboardHarness strict={strict} />);
}

describe("Dashboard", () => {
  beforeEach(() => {
    initialDocumentTitle = document.title;
    initialObserverUser = null;
    authObserverCallback = null;
    queuedFetchHandlers = [];
    unsubscribeAuthMock = vi.fn();
    mockSignOut.mockResolvedValue(undefined);
    consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    mockOnAuthStateChanged.mockImplementation((_authInstance, callback) => {
      authObserverCallback = callback;
      callback(initialObserverUser);
      return unsubscribeAuthMock;
    });

    fetchMock = vi.fn(async (url, options = {}) => {
      if (queuedFetchHandlers.length > 0) {
        const handler = queuedFetchHandlers.shift();
        return handler(url, options);
      }
      throw new Error(`Unexpected unqueued fetch to ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    document.title = initialDocumentTitle;
  });

  it("sets document title, shows loading state then slow-load message, and clears timer cleanly", async () => {
    vi.useFakeTimers();
    const user = createSyntheticUser();
    const deferredAnalytics = createDeferred();

    queuedFetchHandlers.push(
      () => Promise.resolve(createJsonResponse({ status: "synchronized" })),
      () => deferredAnalytics.promise,
    );

    renderDashboard({ user });

    expect(document.title).toBe("StackPilot - Dashboard");
    expect(screen.getByText("LOADING WORKSPACE...")).toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(8000);
    });

    expect(
      screen.getByText("Backend waking up... (~30s on first load)"),
    ).toBeInTheDocument();

    await act(async () => {
      deferredAnalytics.resolve(createJsonResponse(createValidAnalytics()));
      await Promise.resolve();
    });

    expect(screen.getByText("Workspace Velocity")).toBeInTheDocument();
  });

  it("dispatches authenticated sync-user POST and dashboard-analytics GET with exact URLs, headers, and payloads", async () => {
    const user = createSyntheticUser({
      uid: "uid-exact-99",
      displayName: "Grace Hopper",
      email: "grace@example.test",
      getIdToken: vi.fn().mockResolvedValue("exact-firebase-jwt"),
    });

    queuedFetchHandlers.push(
      () => Promise.resolve(createJsonResponse({ status: "synchronized" })),
      () => Promise.resolve(createJsonResponse(createValidAnalytics())),
    );

    renderDashboard({ user });

    await waitFor(() => {
      expect(screen.getByText("420ms")).toBeInTheDocument();
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);

    const [syncUrl, syncOpts] = fetchMock.mock.calls[0];
    expect(syncUrl).toBe(`${EXPECTED_API_BASE_URL}/api/sync-user`);
    expect(syncOpts.method).toBe("POST");
    expect(syncOpts.headers).toEqual({ "Content-Type": "application/json" });
    expect(JSON.parse(syncOpts.body)).toEqual({
      id_token: "exact-firebase-jwt",
      email: "grace@example.test",
      name: "Grace Hopper",
    });

    const [analyticsUrl, analyticsOpts] = fetchMock.mock.calls[1];
    expect(analyticsUrl).toBe(
      `${EXPECTED_API_BASE_URL}/api/dashboard-analytics/uid-exact-99`,
    );
    expect(analyticsOpts.method ?? "GET").toBe("GET");
    expect(analyticsOpts.headers).toEqual({
      Authorization: "Bearer exact-firebase-jwt",
    });
    expect(analyticsOpts.signal).toBeInstanceOf(AbortSignal);
  });

  it("renders measured metrics, zero values, fallback telemetry text, and empty state accurately", async () => {
    const user = createSyntheticUser();
    const zeroAndMeasured = {
      time_series_7d: [
        { day: "Mon", total: 0 },
        { day: "Tue", total: 4 },
        { day: "Wed", total: 0 },
        { day: "Thu", total: 0 },
        { day: "Fri", total: 0 },
        { day: "Sat", total: 0 },
        { day: "Sun", total: 0 },
      ],
      telemetry_stream: [
        {
          tool: "neoshell",
          input_summary: "OS: linux | Shell: bash | Risk: low",
          created_at: "2026-12-03T10:00:00Z",
        },
        {
          tool: "review-resume",
          input_summary: "",
          created_at: "2026-12-03T10:01:00Z",
        },
      ],
      metrics: {
        favorite_assistant: "Review-Resume (0 runs)",
        workspace_momentum: "+0% growth vs last cycle",
        streak_count: "0 Days Active",
        avg_latency: "0ms",
        optimization_yield: "0%",
      },
    };

    queuedFetchHandlers.push(
      () => Promise.resolve(createJsonResponse({ status: "synchronized" })),
      () => Promise.resolve(createJsonResponse(zeroAndMeasured)),
    );

    renderDashboard({ user });

    await waitFor(() => {
      expect(screen.getByText("0ms")).toBeInTheDocument();
    });

    expect(screen.getByText("0%")).toBeInTheDocument();
    expect(screen.getAllByText("Resume Review").length).toBeGreaterThanOrEqual(2);
    expect(screen.getAllByText("Shell Assistant").length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText("+0%")).toBeInTheDocument();
    expect(
      screen.getByText("Operational payload execution sequence dispatched."),
    ).toBeInTheDocument();
    expect(screen.getByText("4")).toBeInTheDocument();
    expect(screen.getByText("Mon")).toBeInTheDocument();
    expect(screen.getByText("Sun")).toBeInTheDocument();

    // Verify empty state renders cleanly for new user
    queuedFetchHandlers.push(
      () => Promise.resolve(createJsonResponse({ status: "synchronized" })),
      () => Promise.resolve(createJsonResponse(createEmptyAnalytics())),
    );
    const emptyUser = createSyntheticUser({ uid: "uid-empty-2" });
    await act(async () => {
      emitAuthState(emptyUser);
    });

    await waitFor(() => {
      expect(
        screen.getByText("No sessions yet. Use a tool to see activity here."),
      ).toBeInTheDocument();
    });
    expect(screen.getByText("None")).toBeInTheDocument();
    expect(screen.getAllByText("—")).toHaveLength(2);
  });

  it("handles missing, invalid, and expired tokens safely without making network calls for missing/non-string tokens", async () => {
    for (const badToken of [null, undefined, "", "   ", 12345, {}]) {
      const user = createSyntheticUser({
        getIdToken: vi.fn().mockResolvedValue(badToken),
      });

      const { unmount } = renderDashboard({ user });

      await waitFor(() => {
        expect(screen.getByRole("alert")).toBeInTheDocument();
      });

      expect(fetchMock).not.toHaveBeenCalled();
      expect(screen.getByRole("alert").textContent).not.toMatch(/TypeError|null|trim/i);
      unmount();
      fetchMock.mockClear();
    }

    // Expired token -> 401 from backend
    const expiredUser = createSyntheticUser({
      getIdToken: vi.fn().mockResolvedValue("expired-token"),
    });
    queuedFetchHandlers.push(
      () => Promise.resolve(createJsonResponse({}, { ok: false, status: 401 })),
      () =>
        Promise.resolve(
          createJsonResponse(
            { detail: "Firebase token expired: raw internal stack" },
            { ok: false, status: 401 },
          ),
        ),
    );

    renderDashboard({ user: expiredUser });

    await waitFor(() => {
      expect(screen.getByRole("alert")).toBeInTheDocument();
    });
    expect(screen.getByRole("alert").textContent).toMatch(/sign in again|expired|unauthorized/i);
    expect(screen.getByRole("alert").textContent).not.toMatch(/stack|401/i);
  });

  it("handles token retrieval failure and null auth.currentUser safely without leaking raw exceptions", async () => {
    const user = createSyntheticUser({
      getIdToken: vi.fn().mockRejectedValue(new Error("raw firebase sdk secret")),
    });

    renderDashboard({ user });

    await waitFor(() => {
      expect(screen.getByRole("alert")).toBeInTheDocument();
    });
    expect(screen.getByRole("alert").textContent).not.toContain(
      "raw firebase sdk secret",
    );
    expect(fetchMock).not.toHaveBeenCalled();
    expect(consoleErrorSpy).not.toHaveBeenCalled();
  });

  it("rejects malformed analytics payloads safely instead of crashing on render", async () => {
    const malformedPayloads = [
      null,
      {},
      { metrics: null, time_series_7d: [], telemetry_stream: [] },
      { metrics: {}, time_series_7d: [], telemetry_stream: [] },
      {
        metrics: {
          favorite_assistant: 42,
          workspace_momentum: "+0%",
        },
        time_series_7d: [],
        telemetry_stream: [],
      },
      {
        metrics: {
          favorite_assistant: "None (0 runs)",
          workspace_momentum: "+0%",
        },
        time_series_7d: "not-an-array",
        telemetry_stream: [],
      },
      {
        metrics: {
          favorite_assistant: "None (0 runs)",
          workspace_momentum: "+0%",
        },
        time_series_7d: [],
        telemetry_stream: [null],
      },
    ];

    for (const payload of malformedPayloads) {
      const user = createSyntheticUser();
      queuedFetchHandlers.push(
        () => Promise.resolve(createJsonResponse({ status: "synchronized" })),
        () => Promise.resolve(createJsonResponse(payload)),
      );

      const { unmount } = renderDashboard({ user });

      await waitFor(() => {
        expect(screen.getByRole("alert")).toBeInTheDocument();
      });

      expect(screen.getByRole("alert").textContent).toMatch(/invalid|unable to load/i);
      expect(consoleErrorSpy).not.toHaveBeenCalled();
      unmount();
    }
  });

  it("prevents duplicate requests when onAuthStateChanged re-emits the same user UID", async () => {
    const userA1 = createSyntheticUser({ uid: "uid-same", displayName: "Ada" });
    const userA2 = createSyntheticUser({ uid: "uid-same", displayName: "Ada" });

    queuedFetchHandlers.push(
      () => Promise.resolve(createJsonResponse({ status: "synchronized" })),
      () => Promise.resolve(createJsonResponse(createValidAnalytics())),
    );

    renderDashboard({ user: userA1 });

    await waitFor(() => {
      expect(screen.getByText("420ms")).toBeInTheDocument();
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    await act(async () => {
      emitAuthState(userA2);
      await Promise.resolve();
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("aborts stale requests and isolates state when switching accounts", async () => {
    const userA = createSyntheticUser({
      uid: "uid-A",
      displayName: "User A",
      getIdToken: vi.fn().mockResolvedValue("token-A"),
    });
    const userB = createSyntheticUser({
      uid: "uid-B",
      displayName: "User B",
      getIdToken: vi.fn().mockResolvedValue("token-B"),
    });

    const userAAnalyticsDeferred = createDeferred();
    let userASignal = null;

    queuedFetchHandlers.push(
      () => Promise.resolve(createJsonResponse({ status: "synchronized" })),
      (_url, opts) => {
        userASignal = opts.signal;
        return userAAnalyticsDeferred.promise;
      },
      () => Promise.resolve(createJsonResponse({ status: "synchronized" })),
      () =>
        Promise.resolve(
          createJsonResponse(
            createValidAnalytics({
              metrics: {
                favorite_assistant: "Code-Explain (9 runs)",
                workspace_momentum: "New activity",
                streak_count: "1 Day Active",
                avg_latency: "180ms",
                optimization_yield: "100%",
              },
            }),
          ),
        ),
    );

    renderDashboard({ user: userA });

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    await act(async () => {
      emitAuthState(userB);
    });

    expect(userASignal.aborted).toBe(true);

    await waitFor(() => {
      expect(screen.getByText("180ms")).toBeInTheDocument();
    });
    expect(screen.getAllByText("Code Explain").length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText("New activity")).toBeInTheDocument();

    // Even if User A's response resolves late after switch, it must NOT overwrite User B
    await act(async () => {
      userAAnalyticsDeferred.resolve(
        createJsonResponse(
          createValidAnalytics({
            metrics: {
              favorite_assistant: "Debug-Assistant (99 runs)",
              workspace_momentum: "+999% growth",
              streak_count: "99 Days Active",
              avg_latency: "999ms",
              optimization_yield: "12%",
            },
          }),
        ),
      );
      await Promise.resolve();
    });

    expect(screen.queryByText("999ms")).not.toBeInTheDocument();
    expect(screen.getByText("180ms")).toBeInTheDocument();
  });

  it("cancels in-flight requests on unmount and handles React StrictMode cleanly", async () => {
    const user = createSyntheticUser();

    queuedFetchHandlers.push(
      () => Promise.resolve(createJsonResponse({ status: "synchronized" })),
      () => Promise.resolve(createJsonResponse(createValidAnalytics())),
    );

    const { unmount } = renderDashboard({ user, strict: true });

    await waitFor(() => {
      expect(screen.getByText("420ms")).toBeInTheDocument();
    });

    // StrictMode settles cleanly with no console errors; unmounting unsubscribes auth listener
    expect(mockOnAuthStateChanged).toHaveBeenCalled();
    expect(consoleErrorSpy).not.toHaveBeenCalled();

    // Verify unmount cancellation during an active request
    const pendingUser = createSyntheticUser({ uid: "uid-unmount" });
    const pendingDeferred = createDeferred();
    let unmountSignal = null;
    queuedFetchHandlers.push(
      () => Promise.resolve(createJsonResponse({ status: "synchronized" })),
      (_url, opts) => {
        unmountSignal = opts.signal;
        return pendingDeferred.promise;
      },
    );

    unmount();
    const secondMount = renderDashboard({ user: pendingUser });
    await waitFor(() => {
      expect(unmountSignal).not.toBeNull();
    });

    secondMount.unmount();
    expect(unmountSignal.aborted).toBe(true);
    expect(unsubscribeAuthMock).toHaveBeenCalled();

    await act(async () => {
      pendingDeferred.resolve(createJsonResponse(createValidAnalytics()));
      await Promise.resolve();
    });
    expect(consoleErrorSpy).not.toHaveBeenCalled();
  });

  it("navigates to all five AI tools and home cleanly", async () => {
    const routes = [
      ["Repo Copilot", "/ai/repository-copilot"],
      ["Debug Assistant", "/ai/debug-assistant"],
      ["Code Explain", "/ai/code-explain"],
      ["Resume Review", "/ai/review-resume"],
      ["Shell Assistant", "/ai/neoshell"],
    ];

    for (const [buttonLabel, expectedPath] of routes) {
      const user = createSyntheticUser();
      queuedFetchHandlers.push(
        () => Promise.resolve(createJsonResponse({ status: "synchronized" })),
        () => Promise.resolve(createJsonResponse(createEmptyAnalytics())),
      );

      const uiUser = userEvent.setup();
      const { unmount } = renderDashboard({ user });

      await waitFor(() => {
        expect(
          screen.getByRole("button", { name: buttonLabel }),
        ).toBeInTheDocument();
      });

      await uiUser.click(screen.getByRole("button", { name: buttonLabel }));
      expect(screen.getByTestId("current-path")).toHaveTextContent(expectedPath);
      unmount();
    }
  });

  it("handles HTTP 403, 500, invalid JSON, and network fetch failures with safe error alerts", async () => {
    const failureCases = [
      {
        handler: () =>
          Promise.resolve(createJsonResponse({ detail: "secret 403" }, { ok: false, status: 403 })),
        pattern: /access denied/i,
      },
      {
        handler: () =>
          Promise.resolve(createJsonResponse({ detail: "secret 500" }, { ok: false, status: 500 })),
        pattern: /unable to load dashboard analytics/i,
      },
      {
        handler: () =>
          Promise.resolve({
            ok: true,
            status: 200,
            json: vi.fn().mockRejectedValue(new SyntaxError("Unexpected token <")),
          }),
        pattern: /invalid server response/i,
      },
      {
        handler: () => Promise.reject(new TypeError("RAW_NETWORK_SOCKET_FAIL")),
        pattern: /unable to load dashboard analytics/i,
      },
    ];

    for (const { handler, pattern } of failureCases) {
      const user = createSyntheticUser();
      queuedFetchHandlers.push(
        () => Promise.resolve(createJsonResponse({ status: "synchronized" })),
        handler,
      );

      const { unmount } = renderDashboard({ user });

      await waitFor(() => {
        expect(screen.getByRole("alert")).toBeInTheDocument();
      });
      const alertText = screen.getByRole("alert").textContent;
      expect(alertText).toMatch(pattern);
      expect(alertText).not.toMatch(/secret|SyntaxError|RAW_NETWORK_SOCKET_FAIL/i);
      expect(consoleErrorSpy).not.toHaveBeenCalled();
      unmount();
    }
  });

  it("tolerates sync-user failure without blocking analytics and degrades invalid timestamps safely", async () => {
    const user = createSyntheticUser();
    queuedFetchHandlers.push(
      () => Promise.reject(new Error("sync network blip")),
      () =>
        Promise.resolve(
          createJsonResponse(
            createValidAnalytics({
              telemetry_stream: [
                {
                  tool: "code-explain",
                  input_summary: "Inspect timestamp",
                  created_at: "not-a-valid-date",
                },
              ],
            }),
          ),
        ),
    );

    renderDashboard({ user });

    await waitFor(() => {
      expect(screen.getByText("420ms")).toBeInTheDocument();
    });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByText("Inspect timestamp")).toBeInTheDocument();
    expect(screen.queryByText("Invalid Date")).not.toBeInTheDocument();
    expect(consoleErrorSpy).not.toHaveBeenCalled();
  });

  it("blocks fetch dispatch if live auth.currentUser drifts during token resolution and clears state on sign-out", async () => {
    const tokenDeferred = createDeferred();
    const userA = createSyntheticUser({
      uid: "uid-drift-a",
      getIdToken: vi.fn(() => tokenDeferred.promise),
    });

    renderDashboard({ user: userA });

    // Live user disappears before getIdToken resolves
    auth.currentUser = null;
    await act(async () => {
      tokenDeferred.resolve("stale-token");
      await Promise.resolve();
    });

    expect(fetchMock).not.toHaveBeenCalled();

    // Sign back in cleanly, load analytics, then emit null sign-out
    const userB = createSyntheticUser({ uid: "uid-clean-b" });
    queuedFetchHandlers.push(
      () => Promise.resolve(createJsonResponse({ status: "synchronized" })),
      () => Promise.resolve(createJsonResponse(createValidAnalytics())),
    );
    await act(async () => {
      emitAuthState(userB);
    });

    await waitFor(() => {
      expect(screen.getByText("420ms")).toBeInTheDocument();
    });

    await act(async () => {
      emitAuthState(null);
    });

    expect(screen.queryByText("420ms")).not.toBeInTheDocument();
    expect(screen.getByText("No sessions yet. Use a tool to see activity here.")).toBeInTheDocument();
  });

  it("retries once on transient analytics 500 failure and recovers without error banner", async () => {
    const user = createSyntheticUser({ uid: "uid-retry-ok" });
    queuedFetchHandlers.push(
      () => Promise.resolve(createJsonResponse({ status: "synchronized" })),
      () => Promise.resolve(createJsonResponse({ detail: "transient" }, { ok: false, status: 500 })),
      () => Promise.resolve(createJsonResponse(createValidAnalytics())),
    );

    renderDashboard({ user });

    await waitFor(() => {
      expect(screen.getByText("420ms")).toBeInTheDocument();
    });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    const analyticsCalls = fetchMock.mock.calls.filter(([url]) =>
      String(url).includes("/api/dashboard-analytics/"),
    );
    expect(analyticsCalls).toHaveLength(2);
    expect(consoleErrorSpy).not.toHaveBeenCalled();
  });

  it("does not retry non-transient 403 errors and caps transient retries at one attempt", async () => {
    const user = createSyntheticUser({ uid: "uid-retry-cap" });
    queuedFetchHandlers.push(
      () => Promise.resolve(createJsonResponse({ status: "synchronized" })),
      () => Promise.resolve(createJsonResponse({ detail: "err1" }, { ok: false, status: 503 })),
      () => Promise.resolve(createJsonResponse({ detail: "err2" }, { ok: false, status: 503 })),
    );

    const { unmount } = renderDashboard({ user });
    await waitFor(() => {
      expect(screen.getByRole("alert")).toBeInTheDocument();
    });
    expect(
      fetchMock.mock.calls.filter(([url]) => String(url).includes("/api/dashboard-analytics/")),
    ).toHaveLength(2);
    unmount();

    fetchMock.mockClear();
    const user403 = createSyntheticUser({ uid: "uid-403-no-retry" });
    queuedFetchHandlers.push(
      () => Promise.resolve(createJsonResponse({ status: "synchronized" })),
      () => Promise.resolve(createJsonResponse({ detail: "forbidden" }, { ok: false, status: 403 })),
    );
    renderDashboard({ user: user403 });
    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(/access denied/i);
    });
    expect(
      fetchMock.mock.calls.filter(([url]) => String(url).includes("/api/dashboard-analytics/")),
    ).toHaveLength(1);
  });

  it("refreshes analytics every 60s matching AUTO-REFRESH badge and cleans up timer on unmount", async () => {
    vi.useFakeTimers();
    try {
      const user = createSyntheticUser({ uid: "uid-auto-refresh" });
      queuedFetchHandlers.push(
        () => Promise.resolve(createJsonResponse({ status: "synchronized" })),
        () => Promise.resolve(createJsonResponse(createValidAnalytics())),
        () =>
          Promise.resolve(
            createJsonResponse(
              createValidAnalytics({
                metrics: {
                  ...createValidAnalytics().metrics,
                  avg_latency: "315ms",
                },
              }),
            ),
          ),
      );

      const { unmount } = renderDashboard({ user });

      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(screen.getByText("420ms")).toBeInTheDocument();
      expect(screen.getByText("AUTO-REFRESH: 60S")).toBeInTheDocument();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(screen.getByText("315ms")).toBeInTheDocument();
      expect(
        fetchMock.mock.calls.filter(([url]) => String(url).includes("/api/sync-user")),
      ).toHaveLength(1);
      expect(
        fetchMock.mock.calls.filter(([url]) => String(url).includes("/api/dashboard-analytics/")),
      ).toHaveLength(2);

      unmount();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(120_000);
      });
      expect(
        fetchMock.mock.calls.filter(([url]) => String(url).includes("/api/dashboard-analytics/")),
      ).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
