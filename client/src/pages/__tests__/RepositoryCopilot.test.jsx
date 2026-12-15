import { StrictMode } from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  MemoryRouter,
  Route,
  Routes,
  useLocation,
} from "react-router-dom";

const { mockOnAuthStateChanged, mockSignOut } = vi.hoisted(() => ({
  mockOnAuthStateChanged: vi.fn(),
  mockSignOut: vi.fn(),
}));

vi.mock("firebase/auth", () => ({
  onAuthStateChanged: mockOnAuthStateChanged,
  signOut: mockSignOut,
}));

import { auth } from "../../firebase";
import RepositoryCopilot from "../RepositoryCopilot";

const EXPECTED_API_BASE_URL =
  import.meta.env.VITE_API_BASE_URL || "https://stackpilot-oom6.onrender.com";
const EXPECTED_ENDPOINT = `${EXPECTED_API_BASE_URL}/api/repository-copilot`;

const ROUTE_PATH = "/ai/repository-copilot";
const IDLE_SUBMIT_LABEL = "[ ANALYZE REPOSITORY → ]";
const LOADING_SUBMIT_LABEL = "[ ANALYZING... ]";

const ALLOWED_401_MESSAGES = [
  "Authentication token required. Please sign in.",
  "Firebase token has expired. Please sign in again.",
  "Invalid Firebase token.",
  "Invalid Firebase token: missing UID.",
  "Token verification unavailable.",
];

let initialDocumentTitle = "";
let initialObserverUser = null;
let authObserverCallback = null;
let unsubscribeAuthMock = null;
let queuedFetchHandlers = [];
let unexpectedSuiteFetchCalls = [];
let fetchMock = null;
let pendingDeferred = [];

function LocationDisplay() {
  const location = useLocation();
  return <div data-testid="current-path">{location.pathname}</div>;
}

function RepositoryCopilotHarness({ initialEntry = ROUTE_PATH }) {
  return (
    <MemoryRouter initialEntries={[initialEntry]}>
      <LocationDisplay />
      <Routes>
        <Route path="/" element={<div>Home Destination</div>} />
        <Route path="/ai" element={<div>Dashboard Destination</div>} />
        <Route
          path="/ai/debug-assistant"
          element={<div>Debug Assistant Destination</div>}
        />
        <Route
          path="/ai/code-explain"
          element={<div>Code Explainer Destination</div>}
        />
        <Route
          path="/ai/review-resume"
          element={<div>Review Resume Destination</div>}
        />
        <Route
          path="/ai/neoshell"
          element={<div>NeoShell Destination</div>}
        />
        <Route
          path="/ai/repository-copilot"
          element={<RepositoryCopilot />}
        />
      </Routes>
    </MemoryRouter>
  );
}

function createSyntheticUser(overrides = {}) {
  return {
    uid: "synthetic-uid-rc-001",
    displayName: "Linus Torvalds",
    email: "linus@example.test",
    photoURL: null,
    getIdToken: vi.fn().mockResolvedValue("synthetic-id-token-rc-001"),
    ...overrides,
  };
}

function createValidCopilotPayload(overrides = {}) {
  return {
    overview: "Modular React and FastAPI monorepo architecture.",
    tech_stack: ["React", "FastAPI"],
    important_files: ["client/src/App.jsx", "server/main.py"],
    quick_start: ["npm install", "npm run dev"],
    developer_insights: {
      architecture: "Separated frontend and REST backend.",
      routing: "React Router client routing.",
      state_management: "Component local React state.",
    },
    change_plan: {
      files_to_modify: ["client/src/pages/RepositoryCopilot.jsx"],
      steps: ["Add synchronous submission lock", "Verify test coverage"],
    },
    ...overrides,
  };
}

function createDeferred(fallbackCleanupValue) {
  let resolve;
  let reject;
  let settled = false;
  const promise = new Promise((res, rej) => {
    resolve = (value) => {
      if (!settled) {
        settled = true;
        res(value);
      }
    };
    reject = (reason) => {
      if (!settled) {
        settled = true;
        rej(reason);
      }
    };
  });
  const entry = {
    promise,
    resolve,
    reject,
    isSettled: () => settled,
    safeCleanup: () => {
      if (!settled) {
        resolve(fallbackCleanupValue);
      }
    },
  };
  pendingDeferred.push(entry);
  return entry;
}

function enqueueFetchHandler(run) {
  queuedFetchHandlers.push({ run });
}

function enqueueJsonResponse(body, status = 200) {
  enqueueFetchHandler(
    async () =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
      }),
  );
}

function enqueueTextResponse(text, status = 500, contentType = "text/html") {
  enqueueFetchHandler(
    async () =>
      new Response(text, {
        status,
        headers: { "Content-Type": contentType },
      }),
  );
}

function enqueueResponseDouble({ ok, status, json }) {
  enqueueFetchHandler(async () => ({ ok, status, json }));
}

function enqueueFetchRejection(error) {
  enqueueFetchHandler(async () => {
    throw error;
  });
}

function enqueueDeferredFetch(deferred) {
  const spy = vi.fn(() => deferred.promise);
  enqueueFetchHandler(spy);
  return spy;
}

function renderRepositoryCopilot() {
  return render(<RepositoryCopilotHarness />);
}

function renderAuthenticatedCopilot(userOverrides = {}) {
  const syntheticUser = createSyntheticUser(userOverrides);
  initialObserverUser = syntheticUser;
  auth.currentUser = syntheticUser;
  const rendered = renderRepositoryCopilot();
  return { ...rendered, syntheticUser };
}

function emitAuthUser(nextUser, { syncCurrentUser = true } = {}) {
  if (syncCurrentUser) {
    auth.currentUser = nextUser;
  }
  act(() => {
    if (authObserverCallback) {
      authObserverCallback(nextUser);
    }
  });
}

async function fillAndSubmitRepo(user, repoUrl, goalText) {
  const urlInput = screen.getByRole("textbox", { name: "Repository URL" });
  await user.clear(urlInput);
  if (repoUrl.length > 0) {
    await user.type(urlInput, repoUrl);
  }
  if (goalText !== undefined) {
    const goalInput = screen.getByRole("textbox", { name: "Analysis goal" });
    await user.clear(goalInput);
    if (goalText.length > 0) {
      await user.type(goalInput, goalText);
    }
  }
  await user.click(screen.getByRole("button", { name: IDLE_SUBMIT_LABEL }));
}

describe("RepositoryCopilot", () => {
  beforeEach(() => {
    initialDocumentTitle = document.title;
    initialObserverUser = null;
    authObserverCallback = null;
    unsubscribeAuthMock = vi.fn();
    pendingDeferred = [];
    queuedFetchHandlers = [];
    unexpectedSuiteFetchCalls = [];

    mockOnAuthStateChanged.mockImplementation((_authObj, callback) => {
      authObserverCallback = callback;
      callback(initialObserverUser);
      return unsubscribeAuthMock;
    });
    mockSignOut.mockResolvedValue(undefined);

    fetchMock = vi.fn(async (input, init = {}) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input && typeof input.url === "string"
              ? input.url
              : String(input);
      const method = String(
        init?.method || (typeof input === "object" && input?.method) || "GET",
      ).toUpperCase();

      if (url !== EXPECTED_ENDPOINT || method !== "POST") {
        unexpectedSuiteFetchCalls.push(`${method} ${url}`);
        return Promise.reject(
          new Error(`Unexpected fetch target in RepositoryCopilot suite: ${method} ${url}`),
        );
      }
      if (queuedFetchHandlers.length === 0) {
        unexpectedSuiteFetchCalls.push(`${method} ${url} (empty queue)`);
        return Promise.reject(
          new Error(`Unexpected fetch request in RepositoryCopilot suite: ${method} ${url}`),
        );
      }
      const nextEntry = queuedFetchHandlers.shift();
      return nextEntry.run(input, init);
    });
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(async (context) => {
    let deferredCleanupError = null;
    try {
      const activeDeferreds = [];
      while (pendingDeferred.length > 0) {
        const entry = pendingDeferred.pop();
        if (!entry.isSettled()) {
          activeDeferreds.push(entry);
        }
      }
      if (activeDeferreds.length > 0) {
        await act(async () => {
          for (const entry of activeDeferreds) {
            entry.safeCleanup();
          }
          await Promise.allSettled(activeDeferreds.map((e) => e.promise));
          await Promise.resolve();
        });
      }
    } catch (err) {
      deferredCleanupError = err;
    } finally {
      document.title = initialDocumentTitle;
    }

    if (deferredCleanupError) throw deferredCleanupError;
    if (unexpectedSuiteFetchCalls.length > 0) {
      throw new Error(
        `Unexpected fetch call(s): ${unexpectedSuiteFetchCalls.join(", ")}`,
      );
    }
    if (context?.task?.result?.state !== "fail" && queuedFetchHandlers.length > 0) {
      throw new Error(
        `Suite still had ${queuedFetchHandlers.length} unconsumed fetch handler(s)`,
      );
    }
  });

  it("renders initial UI, accessible controls, goal chips, and omits user menu when signed out", async () => {
    const user = userEvent.setup();
    renderRepositoryCopilot();

    expect(document.title).toBe("StackPilot - Repository Copilot");
    expect(screen.getByRole("heading", { level: 1, name: /repository copilot/i })).toBeInTheDocument();

    const urlInput = screen.getByRole("textbox", { name: "Repository URL" });
    const goalInput = screen.getByRole("textbox", { name: "Analysis goal" });
    expect(urlInput).toBeRequired();
    expect(goalInput).not.toBeRequired();
    expect(screen.getByRole("button", { name: IDLE_SUBMIT_LABEL })).toBeEnabled();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /linus/i })).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Find Auth Flow" }));
    expect(goalInput).toHaveValue("Find Auth Flow");
  });

  it("subscribes to Firebase auth observer, shows user menu on sign-in, and unsubscribes on unmount", () => {
    const { unmount } = renderRepositoryCopilot();

    expect(mockOnAuthStateChanged).toHaveBeenCalledTimes(1);
    expect(mockOnAuthStateChanged).toHaveBeenCalledWith(auth, expect.any(Function));

    emitAuthUser(createSyntheticUser({ displayName: "Ada Lovelace" }));
    expect(screen.getByRole("button", { name: /ada/i })).toBeInTheDocument();

    unmount();
    expect(unsubscribeAuthMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    { buttonName: "Dashboard", expectedPath: "/ai", expectedText: "Dashboard Destination" },
    { buttonName: "Debug Assistant", expectedPath: "/ai/debug-assistant", expectedText: "Debug Assistant Destination" },
    { buttonName: "Code Explainer", expectedPath: "/ai/code-explain", expectedText: "Code Explainer Destination" },
    { buttonName: "Review Resume", expectedPath: "/ai/review-resume", expectedText: "Review Resume Destination" },
    { buttonName: "NeoShell", expectedPath: "/ai/neoshell", expectedText: "NeoShell Destination" },
  ])("navigates to $expectedPath when clicking $buttonName", async ({ buttonName, expectedPath, expectedText }) => {
    const user = userEvent.setup();
    renderRepositoryCopilot();

    await user.click(screen.getByRole("button", { name: buttonName }));
    expect(screen.getByTestId("current-path").textContent).toBe(expectedPath);
    expect(screen.getByText(expectedText)).toBeInTheDocument();
  });

  it("navigates home when clicking NavLogo branding", async () => {
    const user = userEvent.setup();
    renderRepositoryCopilot();

    await user.click(screen.getByText("StackPilot"));
    expect(screen.getByTestId("current-path").textContent).toBe("/");
    expect(screen.getByText("Home Destination")).toBeInTheDocument();
  });

  it("validates blank and whitespace repository URLs, clears stale results, and preserves backend URL format contract", async () => {
    const user = userEvent.setup();
    const { syntheticUser } = renderAuthenticatedCopilot();

    // Native click with empty URL triggers no request
    await user.click(screen.getByRole("button", { name: IDLE_SUBMIT_LABEL }));
    expect(syntheticUser.getIdToken).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();

    // Valid first run creates result
    enqueueJsonResponse(createValidCopilotPayload({ overview: "First repo overview." }));
    await fillAndSubmitRepo(user, "https://github.com/facebook/react", "Map core");
    expect(await screen.findByText("First repo overview.")).toBeInTheDocument();

    // Whitespace URL clears stale result, announces alert, and calls zero auth/fetch
    await fillAndSubmitRepo(user, "   \t\n ");
    expect(screen.queryByText("First repo overview.")).not.toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Error: Repository URL is required.",
    );
    expect(syntheticUser.getIdToken).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Non-empty non-GitHub URL is forwarded to backend (no over-restrictive client regex)
    enqueueJsonResponse(
      { detail: "Invalid GitHub repository location format. Use https://github.com/owner/repo" },
      400,
    );
    await fillAndSubmitRepo(user, "https://gitlab.com/org/repo", "");
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Error: Invalid GitHub repository location format. Use https://github.com/owner/repo",
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({
      repo_url: "https://gitlab.com/org/repo",
      goal: "",
      id_token: "synthetic-id-token-rc-001",
    });
  });

  it("sends exact POST JSON payload preserving untrimmed url and goal", async () => {
    const user = userEvent.setup();
    const getIdToken = vi.fn().mockResolvedValue("  synthetic-rc-token  ");
    renderAuthenticatedCopilot({ getIdToken });

    enqueueJsonResponse(createValidCopilotPayload());
    await fillAndSubmitRepo(user, "  https://github.com/vercel/next.js  ", "  Trace app router  ");
    expect(await screen.findByText("Project Architecture Summary")).toBeInTheDocument();

    expect(getIdToken).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [reqUrl, reqOpts] = fetchMock.mock.calls[0];
    expect(reqUrl).toBe(EXPECTED_ENDPOINT);
    expect(reqOpts.method).toBe("POST");
    expect(reqOpts.headers).toEqual({ "Content-Type": "application/json" });
    expect(JSON.parse(reqOpts.body)).toEqual({
      repo_url: "  https://github.com/vercel/next.js  ",
      goal: "  Trace app router  ",
      id_token: "  synthetic-rc-token  ",
    });
  });

  it("handles missing user, rejected getIdToken, and invalid token types safely without fetch calls", async () => {
    const user = userEvent.setup();
    renderRepositoryCopilot();

    await fillAndSubmitRepo(user, "https://github.com/facebook/react");
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Error: Authentication required. Please sign in to use this tool.",
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    { label: "rejected getIdToken", impl: () => Promise.reject(new Error("offline")), expected: "Unable to verify your session. Please sign in again." },
    { label: "empty string token", impl: () => Promise.resolve(""), expected: "Authentication required. Please sign in again." },
    { label: "whitespace token", impl: () => Promise.resolve("   "), expected: "Authentication required. Please sign in again." },
    { label: "number token", impl: () => Promise.resolve(999), expected: "Authentication required. Please sign in again." },
    { label: "object token", impl: () => Promise.resolve({}), expected: "Authentication required. Please sign in again." },
    { label: "array token", impl: () => Promise.resolve(["tok"]), expected: "Authentication required. Please sign in again." },
  ])("handles $label safely without calling fetch", async ({ impl, expected }) => {
    const user = userEvent.setup();
    renderAuthenticatedCopilot({ getIdToken: vi.fn(impl) });

    await fillAndSubmitRepo(user, "https://github.com/facebook/react");
    expect(await screen.findByRole("alert")).toHaveTextContent(`Error: ${expected}`);
    expect(screen.queryByText(/trim is not a function/i)).not.toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("prevents synchronous and pending duplicate submissions across token, fetch, and parse phases and ignores active-request blank submit", async () => {
    const user = userEvent.setup();
    const tokenDeferred = createDeferred("sync-rc-tok");
    const getIdToken = vi.fn().mockImplementationOnce(() => tokenDeferred.promise).mockResolvedValue("retry-rc-tok");
    renderAuthenticatedCopilot({ getIdToken });

    await user.type(screen.getByRole("textbox", { name: "Repository URL" }), "https://github.com/a/b");
    const submitBtn = screen.getByRole("button", { name: IDLE_SUBMIT_LABEL });
    const form = submitBtn.closest("form");

    act(() => {
      submitBtn.click();
      submitBtn.click();
      fireEvent.submit(form);
    });
    expect(getIdToken).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: LOADING_SUBMIT_LABEL })).toBeDisabled();

    enqueueJsonResponse({ detail: "GitHub request timed out. Please try again." }, 504);
    await act(async () => {
      tokenDeferred.resolve("sync-rc-tok");
      await tokenDeferred.promise;
    });
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Error: GitHub request timed out. Please try again.",
    );

    const jsonDeferred = createDeferred(createValidCopilotPayload());
    enqueueResponseDouble({ ok: true, status: 200, json: () => jsonDeferred.promise });
    await user.click(screen.getByRole("button", { name: IDLE_SUBMIT_LABEL }));

    const urlInput = screen.getByRole("textbox", { name: "Repository URL" });
    await user.clear(urlInput);
    await user.type(urlInput, "   ");
    act(() => {
      fireEvent.submit(form);
    });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: LOADING_SUBMIT_LABEL })).toBeDisabled();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    await act(async () => {
      jsonDeferred.resolve(createValidCopilotPayload({ overview: "Completed after parse guard." }));
      await jsonDeferred.promise;
    });
    expect(await screen.findByText("Completed after parse guard.")).toBeInTheDocument();
  });

  it.each([
    ...ALLOWED_401_MESSAGES.map((m) => ({ status: 401, body: { detail: ` ${m} ` }, expected: m })),
    { status: 401, body: { detail: "Leak trace" }, expected: "Your session has expired or is invalid. Please sign in again." },
    { status: 503, body: { detail: "Authentication verification temporarily unavailable." }, expected: "Authentication verification temporarily unavailable." },
    { status: 400, body: { detail: "Invalid GitHub repository location format. Use https://github.com/owner/repo" }, expected: "Invalid GitHub repository location format. Use https://github.com/owner/repo" },
    { status: 400, body: { detail: "Arbitrary 400 detail" }, expected: "Invalid GitHub repository location format. Use https://github.com/owner/repo" },
    { status: 403, body: { detail: "GitHub repository access is restricted." }, expected: "GitHub repository access is restricted." },
    { status: 404, body: { detail: "GitHub repository not found or is private." }, expected: "GitHub repository not found or is private." },
    { status: 429, body: { detail: "GitHub request limit reached. Please try again later." }, expected: "GitHub request limit reached. Please try again later." },
    { status: 504, body: { detail: "GitHub request timed out. Please try again." }, expected: "GitHub request timed out. Please try again." },
    { status: 502, body: { detail: "Unable to retrieve valid repository information from GitHub." }, expected: "Unable to retrieve valid repository information from GitHub." },
    { status: 502, body: { detail: "Unable to generate a valid repository analysis. Please try again." }, expected: "Unable to generate a valid repository analysis. Please try again." },
    { status: 502, body: { detail: "Upstream raw HTML" }, expected: "GitHub service temporarily unavailable. Please try again." },
    { status: 500, body: { detail: "Repository analysis failed. Please try again later." }, expected: "Repository analysis failed. Please try again later." },
    { status: 500, body: { detail: "Internal stack trace" }, expected: "Repository analysis service temporarily unavailable." },
    { status: 422, body: { detail: "Validation array" }, expected: "Failed to map repository." },
  ])("maps HTTP $status safely -> $expected", async ({ status, body, expected }) => {
    const user = userEvent.setup();
    renderAuthenticatedCopilot();

    enqueueJsonResponse(body, status);
    await fillAndSubmitRepo(user, "https://github.com/facebook/react");

    expect(await screen.findByRole("alert")).toHaveTextContent(`Error: ${expected}`);
  });

  it.each([
    { label: "TypeError diagnostic", err: new TypeError("connect ECONNREFUSED internal-proxy.local"), leak: /internal-proxy/i },
    { label: "null rejection", err: null, leak: null },
    { label: "string rejection", err: "socket-raw-diagnostic", leak: /socket-raw-diagnostic/i },
    { label: "Error impersonating auth", err: new Error("Authentication token required. Please sign in."), leak: /Authentication token required/i },
  ])("sanitizes unexpected fetch failure ($label)", async ({ err, leak }) => {
    const user = userEvent.setup();
    renderAuthenticatedCopilot();

    enqueueFetchRejection(err);
    await fillAndSubmitRepo(user, "https://github.com/facebook/react");

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Error: Failed to map repository.");
    if (leak) expect(alert.textContent).not.toMatch(leak);
  });

  it("handles HTTP non-JSON error body safely without crashing", async () => {
    const user = userEvent.setup();
    renderAuthenticatedCopilot();

    enqueueTextResponse("<html>Bad Gateway</html>", 502, "text/html");
    await fillAndSubmitRepo(user, "https://github.com/facebook/react");
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Error: GitHub service temporarily unavailable. Please try again.",
    );
  });

  it.each([
    { label: "null 200 payload", setup: () => enqueueJsonResponse(null, 200), expected: "Failed to map repository." },
    { label: "legacy 200 invalid repo error", setup: () => enqueueJsonResponse({ error: "Invalid GitHub repository location format. Use https://github.com/owner/repo" }, 200), expected: "Invalid GitHub repository location format. Use https://github.com/owner/repo" },
    { label: "legacy 200 arbitrary error", setup: () => enqueueJsonResponse({ error: "secret internal err" }, 200), expected: "Failed to map repository." },
    { label: "legacy 200 Analysis failed marker", setup: () => enqueueJsonResponse(createValidCopilotPayload({ overview: "Analysis failed. Token quota." }), 200), expected: "Unable to generate a valid repository analysis. Please try again." },
    { label: "blank overview", setup: () => enqueueJsonResponse(createValidCopilotPayload({ overview: "   " }), 200), expected: "Unable to generate a valid repository analysis. Please try again." },
    { label: "non-string tech_stack element", setup: () => enqueueJsonResponse(createValidCopilotPayload({ tech_stack: [42] }), 200), expected: "Unable to generate a valid repository analysis. Please try again." },
    { label: "non-string important_files element", setup: () => enqueueJsonResponse(createValidCopilotPayload({ important_files: [null] }), 200), expected: "Unable to generate a valid repository analysis. Please try again." },
    { label: "non-string quick_start element", setup: () => enqueueJsonResponse(createValidCopilotPayload({ quick_start: [{}] }), 200), expected: "Unable to generate a valid repository analysis. Please try again." },
    { label: "non-object developer_insights", setup: () => enqueueJsonResponse(createValidCopilotPayload({ developer_insights: [] }), 200), expected: "Unable to generate a valid repository analysis. Please try again." },
    { label: "non-string developer_insights value", setup: () => enqueueJsonResponse(createValidCopilotPayload({ developer_insights: { arch: 123 } }), 200), expected: "Unable to generate a valid repository analysis. Please try again." },
    { label: "missing change_plan.steps", setup: () => enqueueJsonResponse(createValidCopilotPayload({ change_plan: { files_to_modify: [] } }), 200), expected: "Unable to generate a valid repository analysis. Please try again." },
    { label: "non-string change_plan.files_to_modify", setup: () => enqueueJsonResponse(createValidCopilotPayload({ change_plan: { files_to_modify: [false], steps: [] } }), 200), expected: "Unable to generate a valid repository analysis. Please try again." },
    { label: "invalid JSON HTTP 200", setup: () => enqueueTextResponse("broken{", 200, "application/json"), expected: "Failed to map repository." },
  ])("rejects malformed HTTP 200 response ($label)", async ({ setup, expected }) => {
    const user = userEvent.setup();
    renderAuthenticatedCopilot();

    setup();
    await fillAndSubmitRepo(user, "https://github.com/facebook/react");

    expect(await screen.findByRole("alert")).toHaveTextContent(`Error: ${expected}`);
    expect(screen.queryByText("Project Architecture Summary")).not.toBeInTheDocument();
  });

  it("renders empty repository, README-only disclosure, all 6 tabs, and 11+ padded Change Plan steps", async () => {
    const user = userEvent.setup();
    renderAuthenticatedCopilot();

    // Empty repository payload renders empty states cleanly
    enqueueJsonResponse({
      overview: "The repository is empty or has no commits on its default branch.",
      tech_stack: [],
      important_files: [],
      quick_start: ["git clone https://github.com/owner/empty.git"],
      developer_insights: {
        architecture: "No codebase structure detected (empty repository).",
        routing: "N/A",
        state_management: "N/A",
      },
      change_plan: {
        files_to_modify: [],
        steps: ["Initialize repository with a README or initial commit."],
      },
    });
    await fillAndSubmitRepo(user, "https://github.com/owner/empty");
    expect(
      await screen.findByText(/repository is empty or has no commits/i),
    ).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Change Plan" }));
    expect(
      screen.getByText("No specific files targeted for modification."),
    ).toBeInTheDocument();

    enqueueJsonResponse(
      createValidCopilotPayload({
        change_plan: { files_to_modify: [], steps: [] },
      }),
    );
    await fillAndSubmitRepo(user, "https://github.com/owner/empty-steps");
    await user.click(screen.getByRole("button", { name: "Change Plan" }));
    expect(
      screen.getByText(/No actionable steps generated for this goal/i),
    ).toBeInTheDocument();

    // README-only disclosure + 11 steps (checks 01..11 without "010"/"011")
    const elevenSteps = Array.from({ length: 11 }, (_, i) => `Refactor step ${i + 1}`);
    enqueueJsonResponse(
      createValidCopilotPayload({
        overview:
          "CLI tool overview. Note: Analysis is based on repository README documentation and directory structure only; no source code files were inspected.",
        change_plan: {
          files_to_modify: ["README.md", "src/index.js"],
          steps: elevenSteps,
        },
      }),
    );
    await fillAndSubmitRepo(user, "https://github.com/owner/readme-only");
    expect(
      await screen.findByText(/based on repository README documentation/i),
    ).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Tech Stack" }));
    expect(screen.getByText("React")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Insights" }));
    expect(screen.getByText("React Router client routing.")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Files" }));
    expect(screen.getByText(/client\/src\/App\.jsx/)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Quick Start" }));
    expect(screen.getByText(/\$ npm install/)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Change Plan" }));
    expect(screen.getByText("README.md")).toBeInTheDocument();
    expect(screen.getByText("01")).toBeInTheDocument();
    expect(screen.getByText("09")).toBeInTheDocument();
    expect(screen.getByText("10")).toBeInTheDocument();
    expect(screen.getByText("11")).toBeInTheDocument();
    expect(screen.queryByText("010")).not.toBeInTheDocument();
    expect(screen.queryByText("011")).not.toBeInTheDocument();
  });

  it("enforces unmount cancellation across token, fetch, and parse phases cleanly", async () => {
    const consoleErrorSpy = vi.spyOn(console, "error");
    const user = userEvent.setup();

    const tokenDeferred = createDeferred("late-rc-tok");
    const mount1 = renderAuthenticatedCopilot({ getIdToken: vi.fn(() => tokenDeferred.promise) });
    await fillAndSubmitRepo(user, "https://github.com/a/b");
    mount1.unmount();

    await act(async () => {
      tokenDeferred.resolve("late-rc-tok");
      await tokenDeferred.promise;
    });
    expect(fetchMock).not.toHaveBeenCalled();

    const fetchDeferred = createDeferred(new Response(JSON.stringify(createValidCopilotPayload()), { status: 200 }));
    const user2 = createSyntheticUser({ uid: "uid-rc-unmount-2" });
    initialObserverUser = user2;
    auth.currentUser = user2;
    const mount2 = renderRepositoryCopilot();
    enqueueDeferredFetch(fetchDeferred);
    await fillAndSubmitRepo(user, "https://github.com/a/b");
    const signal = fetchMock.mock.calls[0][1].signal;
    expect(signal.aborted).toBe(false);

    mount2.unmount();
    expect(signal.aborted).toBe(true);

    await act(async () => {
      fetchDeferred.resolve(new Response(JSON.stringify(createValidCopilotPayload()), { status: 200 }));
      await fetchDeferred.promise;
    });

    const jsonDeferred = createDeferred(createValidCopilotPayload());
    initialObserverUser = user2;
    auth.currentUser = user2;
    const mount3 = renderRepositoryCopilot();
    enqueueResponseDouble({ ok: true, status: 200, json: () => jsonDeferred.promise });
    await fillAndSubmitRepo(user, "https://github.com/a/b");
    mount3.unmount();

    await act(async () => {
      jsonDeferred.resolve(createValidCopilotPayload({ overview: "Unmounted leak" }));
      await jsonDeferred.promise;
    });
    expect(screen.queryByText("Unmounted leak")).not.toBeInTheDocument();
    expect(consoleErrorSpy).not.toHaveBeenCalled();
  });

  it.each([
    { label: "A -> null", transition: (userA) => { emitAuthUser(null); return userA; }, signedOut: true },
    { label: "A -> B", transition: () => createSyntheticUser({ uid: "uid-rc-b", displayName: "Bob" }), signedOut: false },
    { label: "A -> null -> A", transition: (userA) => { emitAuthUser(null); emitAuthUser(userA); return userA; }, signedOut: false },
    { label: "A -> B -> A", transition: (userA) => { emitAuthUser(createSyntheticUser({ uid: "uid-rc-mid" })); emitAuthUser(userA); return userA; }, signedOut: false },
  ])("clears results, aborts fetch, isolates stale non-aborting responses, and unlocks new session ($label)", async ({ label, transition, signedOut }) => {
    const user = userEvent.setup();
    const userA = createSyntheticUser({ uid: "uid-rc-a", displayName: "Alice" });
    initialObserverUser = userA;
    auth.currentUser = userA;
    renderRepositoryCopilot();

    enqueueJsonResponse(createValidCopilotPayload({ overview: `Sensitive repo ${label}` }));
    await fillAndSubmitRepo(user, "https://github.com/alice/private");
    expect(await screen.findByText(`Sensitive repo ${label}`)).toBeInTheDocument();

    const currentUser = transition(userA);
    if (!signedOut) emitAuthUser(currentUser);
    expect(screen.queryByText(`Sensitive repo ${label}`)).not.toBeInTheDocument();

    if (signedOut) {
      emitAuthUser(userA);
    }

    const oldFetch = createDeferred(new Response(JSON.stringify(createValidCopilotPayload()), { status: 200 }));
    enqueueDeferredFetch(oldFetch);
    await fillAndSubmitRepo(user, "https://github.com/alice/pending");
    const oldSignal = fetchMock.mock.calls[1][1].signal;

    const nextUser = signedOut
      ? (emitAuthUser(null), emitAuthUser(createSyntheticUser({ uid: "uid-rc-relogin" })), auth.currentUser)
      : (() => {
          const next = label === "A -> B" ? createSyntheticUser({ uid: "uid-rc-c" }) : transition(userA);
          emitAuthUser(next);
          return next;
        })();

    expect(oldSignal.aborted).toBe(true);

    const newFetch = createDeferred(new Response(JSON.stringify(createValidCopilotPayload()), { status: 200 }));
    nextUser.getIdToken = vi.fn().mockResolvedValue("new-rc-tok");
    enqueueDeferredFetch(newFetch);
    await fillAndSubmitRepo(user, "https://github.com/next/repo");
    expect(screen.getByRole("button", { name: LOADING_SUBMIT_LABEL })).toBeDisabled();

    await act(async () => {
      oldFetch.reject(new Error("old boom"));
      try { await oldFetch.promise; } catch { /* ignored */ }
    });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: LOADING_SUBMIT_LABEL })).toBeDisabled();

    await act(async () => {
      newFetch.resolve(new Response(JSON.stringify(createValidCopilotPayload({ overview: `Winner ${label}` })), { status: 200 }));
      await newFetch.promise;
    });
    expect(await screen.findByText(`Winner ${label}`)).toBeInTheDocument();
  });

  it("handles same-UID updates, live currentUser drift, delayed/obsolete observers, missing UID, intentional AbortError, and StrictMode", async () => {
    const user = userEvent.setup();

    // Intentional AbortError silently discarded
    const userA = createSyntheticUser({ uid: "uid-rc-shared", email: "shared@example.test" });
    const userB = createSyntheticUser({ uid: "uid-rc-other", email: "shared@example.test" });
    initialObserverUser = userA;
    auth.currentUser = userA;
    const mount1 = renderRepositoryCopilot();

    enqueueFetchHandler((_url, init) => new Promise((_res, rej) => {
      init.signal.addEventListener("abort", () => rej(new DOMException("Aborted", "AbortError")));
    }));
    await fillAndSubmitRepo(user, "https://github.com/a/b");
    await act(async () => {
      emitAuthUser(userB);
      await Promise.resolve();
    });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    // Live UID drift during pending token blocks fetch
    const driftTok = createDeferred("drift-tok");
    userA.getIdToken = vi.fn(() => driftTok.promise);
    emitAuthUser(userA);
    await fillAndSubmitRepo(user, "https://github.com/a/drift");
    auth.currentUser = userB;
    await act(async () => {
      driftTok.resolve("drift-tok");
      await driftTok.promise;
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Same-UID update preserves active request
    userA.getIdToken = vi.fn().mockResolvedValue("tok-same");
    auth.currentUser = userA;
    const sameFetch = createDeferred(new Response(JSON.stringify(createValidCopilotPayload()), { status: 200 }));
    enqueueDeferredFetch(sameFetch);
    await fillAndSubmitRepo(user, "https://github.com/a/same");
    const sameSignal = fetchMock.mock.calls[1][1].signal;
    emitAuthUser({ ...userA, displayName: "Linus Updated" });
    expect(sameSignal.aborted).toBe(false);
    await act(async () => {
      sameFetch.resolve(new Response(JSON.stringify(createValidCopilotPayload({ overview: "Same-UID intact." })), { status: 200 }));
      await sameFetch.promise;
    });
    expect(await screen.findByText("Same-UID intact.")).toBeInTheDocument();
    mount1.unmount();

    // Delayed initial observer mismatch clears pre-observer result; obsolete callback & StrictMode cleanup
    const cbs = [];
    const unsubs = [];
    mockOnAuthStateChanged.mockImplementation((_authObj, cb) => {
      const u = vi.fn();
      cbs.push(cb);
      unsubs.push(u);
      return u;
    });
    auth.currentUser = userA;
    const mount2 = renderRepositoryCopilot();
    enqueueJsonResponse(createValidCopilotPayload({ overview: "Pre-observer repo summary." }));
    await fillAndSubmitRepo(user, "https://github.com/a/preobs");
    expect(await screen.findByText("Pre-observer repo summary.")).toBeInTheDocument();

    act(() => {
      auth.currentUser = userB;
      cbs[0](userB);
    });
    expect(screen.queryByText("Pre-observer repo summary.")).not.toBeInTheDocument();
    mount2.unmount();
    act(() => { cbs[0](null); });

    const noUid = { email: "anon@example.test", getIdToken: vi.fn() };
    mockOnAuthStateChanged.mockImplementation((_authObj, cb) => {
      const u = vi.fn();
      unsubs.push(u);
      cb(noUid);
      return u;
    });
    auth.currentUser = noUid;
    const strictMount = render(
      <StrictMode>
        <RepositoryCopilotHarness />
      </StrictMode>,
    );
    await fillAndSubmitRepo(user, "https://github.com/a/b");
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Error: Authentication required. Please sign in to use this tool.",
    );
    expect(noUid.getIdToken).not.toHaveBeenCalled();
    strictMount.unmount();
    unsubs.forEach((u) => expect(u).toHaveBeenCalledTimes(1));
  });

  it("integrates with CustomUserMenu sign-out and navigates home", async () => {
    const user = userEvent.setup();
    renderAuthenticatedCopilot({ displayName: "Linus Torvalds" });

    await user.click(screen.getByRole("button", { name: /linus/i }));
    await user.click(await screen.findByRole("button", { name: /sign out/i }));

    expect(mockSignOut).toHaveBeenCalledTimes(1);
    expect(mockSignOut).toHaveBeenCalledWith(auth);
    await waitFor(() => {
      expect(screen.getByTestId("current-path").textContent).toBe("/");
    });
    expect(screen.getByText("Home Destination")).toBeInTheDocument();
  });

  it("displays safe backend goal limit, rate limit, and concurrency messages on 413, 429, and 503", async () => {
    const user = userEvent.setup();
    renderAuthenticatedCopilot();

    for (const [status, detail] of [
      [413, "Analysis goal exceeds the maximum allowed length."],
      [429, "Rate limit exceeded. Please wait a moment and try again."],
      [503, "Service is currently busy handling AI requests. Please try again shortly."],
    ]) {
      enqueueJsonResponse({ detail }, status);
      await fillAndSubmitRepo(user, "https://github.com/owner/repo");
      expect(await screen.findByRole("alert")).toHaveTextContent(`Error: ${detail}`);
    }
  });
});
