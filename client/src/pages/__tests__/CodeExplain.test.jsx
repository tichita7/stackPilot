import { StrictMode } from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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
import CodeExplain from "../CodeExplain";

// Module-level expression matches CodeExplain.jsx:8; testing both branches
// independently without vi.resetModules() (dual-React risk) is a known limitation.
const EXPECTED_API_BASE_URL =
  import.meta.env.VITE_API_BASE_URL || "https://stackpilot-oom6.onrender.com";
const EXPECTED_ENDPOINT = `${EXPECTED_API_BASE_URL}/api/code-explain`;

const CODE_PLACEHOLDER = "// Paste your raw code here...";
const IDLE_SUBMIT_LABEL = "[ EXPLAIN CODE → ]";
const LOADING_SUBMIT_LABEL = "[ COMPILING... ]";
const ROUTE_PATH = "/ai/code-explain";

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

function CodeExplainHarness({ initialEntry = ROUTE_PATH }) {
  return (
    <MemoryRouter initialEntries={[initialEntry]}>
      <LocationDisplay />
      <Routes>
        <Route path="/" element={<div>Home Destination</div>} />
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
          path="/ai/review-resume"
          element={<div>Review Resume Destination</div>}
        />
        <Route
          path="/ai/neoshell"
          element={<div>NeoShell Destination</div>}
        />
        <Route path="/ai/code-explain" element={<CodeExplain />} />
      </Routes>
    </MemoryRouter>
  );
}

function createSyntheticUser(overrides = {}) {
  return {
    uid: "synthetic-uid-ce-001",
    displayName: "Grace Hopper",
    email: "grace@example.test",
    photoURL: null,
    getIdToken: vi.fn().mockResolvedValue("synthetic-id-token-ce-001"),
    ...overrides,
  };
}

function createValidExplainPayload(overrides = {}) {
  return {
    summary: "Synthetic code summary",
    breakdown: [
      "Synthetic first explanation",
      "Synthetic second explanation",
    ],
    complexity: {
      time: "O(n)",
      space: "O(1)",
    },
    improvements: ["Synthetic optimization"],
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

function enqueueFetchHandler(run, { optional = false } = {}) {
  const entry = { run, optional };
  queuedFetchHandlers.push(entry);
  return entry;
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

function enqueueTextResponse(
  text,
  status = 500,
  contentType = "text/html",
) {
  enqueueFetchHandler(
    async () =>
      new Response(text, {
        status,
        headers: { "Content-Type": contentType },
      }),
  );
}

function enqueueResponseDouble({ ok, status, json }) {
  enqueueFetchHandler(async () => ({
    ok,
    status,
    json,
  }));
}

function enqueueFetchRejection(error) {
  enqueueFetchHandler(async () => {
    throw error;
  });
}

function enqueueDeferredFetch(deferred) {
  const handler = vi.fn(() => deferred.promise);
  enqueueFetchHandler(handler);
  return handler;
}

function renderCodeExplain() {
  return render(<CodeExplainHarness />);
}

function renderAuthenticatedCodeExplain(userOverrides = {}) {
  const syntheticUser = createSyntheticUser(userOverrides);
  initialObserverUser = syntheticUser;
  auth.currentUser = syntheticUser;
  const rendered = renderCodeExplain();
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

async function fillAndSubmitCode(user, codeText, { language } = {}) {
  const codeArea = screen.getByPlaceholderText(CODE_PLACEHOLDER);
  await user.clear(codeArea);
  if (codeText.length > 0) {
    await user.type(codeArea, codeText);
  }
  if (language !== undefined) {
    await user.selectOptions(screen.getByRole("combobox"), language);
  }
  await user.click(screen.getByRole("button", { name: IDLE_SUBMIT_LABEL }));
}

describe("CodeExplain", () => {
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
          new Error(
            `Unexpected fetch target in CodeExplain suite: ${method} ${url}`,
          ),
        );
      }

      if (queuedFetchHandlers.length === 0) {
        unexpectedSuiteFetchCalls.push(`${method} ${url} (empty queue)`);
        return Promise.reject(
          new Error(
            `Unexpected fetch request in CodeExplain suite: ${method} ${url}`,
          ),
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
          await Promise.allSettled(
            activeDeferreds.map((entry) => entry.promise),
          );
          await Promise.resolve();
        });
      }
    } catch (err) {
      deferredCleanupError = err;
    } finally {
      document.title = initialDocumentTitle;
    }

    if (deferredCleanupError) {
      throw deferredCleanupError;
    }
    if (unexpectedSuiteFetchCalls.length > 0) {
      throw new Error(
        `Unexpected fetch call(s) recorded by suite guard: ${unexpectedSuiteFetchCalls.join(", ")}`,
      );
    }
    const unconsumedRequired = queuedFetchHandlers.filter(
      (entry) => !entry.optional,
    );
    if (
      context?.task?.result?.state !== "fail" &&
      unconsumedRequired.length > 0
    ) {
      throw new Error(
        `Suite still had ${unconsumedRequired.length} unconsumed required fetch handler(s)`,
      );
    }
  });

  // CE-01
  it("renders initial UI, 14 language options, document title, and omits user menu when signed out", () => {
    renderCodeExplain();

    expect(document.title).toBe("StackPilot - Code Explain");
    expect(
      screen.getByRole("heading", { level: 1, name: /code explain/i }),
    ).toBeInTheDocument();

    const codeArea = screen.getByPlaceholderText(CODE_PLACEHOLDER);
    expect(codeArea).toBeRequired();
    expect(codeArea).toHaveValue("");

    const languageSelect = screen.getByRole("combobox");
    expect(languageSelect).toHaveValue("");
    const optionValues = within(languageSelect)
      .getAllByRole("option")
      .map((opt) => opt.getAttribute("value"));
    expect(optionValues).toEqual([
      "",
      "JavaScript",
      "TypeScript",
      "React/JSX",
      "Python",
      "Java",
      "C++",
      "C#",
      "Go",
      "Rust",
      "PHP",
      "Ruby",
      "SQL",
      "Swift",
    ]);
    expect(screen.getByRole("option", { name: "React (JSX/TSX)" }).value).toBe(
      "React/JSX",
    );

    const submitButton = screen.getByRole("button", { name: IDLE_SUBMIT_LABEL });
    expect(submitButton).toBeEnabled();
    expect(screen.queryByRole("button", { name: /grace/i })).not.toBeInTheDocument();
    expect(screen.getAllByRole("button")).toHaveLength(6);
  });

  // CE-02
  it("subscribes to Firebase auth observer, shows user menu on sign-in, and unsubscribes on unmount", () => {
    const { unmount } = renderCodeExplain();

    expect(mockOnAuthStateChanged).toHaveBeenCalledTimes(1);
    expect(mockOnAuthStateChanged).toHaveBeenCalledWith(
      auth,
      expect.any(Function),
    );
    expect(screen.queryByRole("button", { name: /grace/i })).not.toBeInTheDocument();

    emitAuthUser(createSyntheticUser());
    expect(screen.getByRole("button", { name: /grace/i })).toBeInTheDocument();

    unmount();
    expect(unsubscribeAuthMock).toHaveBeenCalledTimes(1);
  });

  // CE-03
  it.each([
    {
      label: "Dashboard button",
      triggerText: "Dashboard",
      expectedPath: "/ai",
      expectedDestinationText: "Dashboard Destination",
    },
    {
      label: "Repo Copilot button",
      triggerText: "Repo Copilot",
      expectedPath: "/ai/repository-copilot",
      expectedDestinationText: "Repo CoPilot Destination",
    },
    {
      label: "Debug Assistant button",
      triggerText: "Debug Assistant",
      expectedPath: "/ai/debug-assistant",
      expectedDestinationText: "Debug Assistant Destination",
    },
    {
      label: "Resume Review button",
      triggerText: "Resume Review",
      expectedPath: "/ai/review-resume",
      expectedDestinationText: "Review Resume Destination",
    },
    {
      label: "Shell Assistant button",
      triggerText: "Shell Assistant",
      expectedPath: "/ai/neoshell",
      expectedDestinationText: "NeoShell Destination",
    },
    {
      label: "NavLogo branding",
      triggerText: "StackPilot",
      expectedPath: "/",
      expectedDestinationText: "Home Destination",
    },
  ])(
    "navigates to $expectedPath when clicking $label",
    async ({ triggerText, expectedPath, expectedDestinationText }) => {
      const user = userEvent.setup();
      renderCodeExplain();

      expect(screen.getByTestId("current-path").textContent).toBe(ROUTE_PATH);

      await user.click(screen.getByText(triggerText));

      expect(screen.getByTestId("current-path").textContent).toBe(expectedPath);
      expect(screen.getByText(expectedDestinationText)).toBeInTheDocument();
    },
  );

  // CE-04
  it("blocks empty required code on user click and announces validation error on direct submit without auth or fetch calls", async () => {
    const user = userEvent.setup();
    const { syntheticUser } = renderAuthenticatedCodeExplain();

    const submitButton = screen.getByRole("button", { name: IDLE_SUBMIT_LABEL });
    await user.click(submitButton);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    const codeArea = screen.getByRole("textbox", { name: "Source code" });
    expect(codeArea).toBeRequired();
    const form = codeArea.closest("form");
    expect(form).not.toBeNull();
    fireEvent.submit(form);

    expect(screen.getByRole("alert")).toHaveTextContent(
      "Error: Source code is required.",
    );
    expect(syntheticUser.getIdToken).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(submitButton).toBeEnabled();
    expect(
      screen.queryByRole("button", { name: LOADING_SUBMIT_LABEL }),
    ).not.toBeInTheDocument();
    expect(screen.getByTestId("current-path").textContent).toBe(ROUTE_PATH);
  });

  // CE-05
  it("shows validation alert and skips getIdToken and fetch calls on whitespace-only code without entering loading state", async () => {
    const user = userEvent.setup();
    const { syntheticUser } = renderAuthenticatedCodeExplain();

    await fillAndSubmitCode(user, "   \t\n  ");

    expect(screen.getByRole("alert")).toHaveTextContent(
      "Error: Source code is required.",
    );
    expect(syntheticUser.getIdToken).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(
      screen.getByRole("button", { name: IDLE_SUBMIT_LABEL }),
    ).toBeEnabled();
    expect(
      screen.queryByRole("button", { name: LOADING_SUBMIT_LABEL }),
    ).not.toBeInTheDocument();
    expect(screen.getByTestId("current-path").textContent).toBe(ROUTE_PATH);
  });

  // CE-06
  it("shows exact error and makes no fetch calls when auth.currentUser is missing", async () => {
    const user = userEvent.setup();
    renderCodeExplain();

    await fillAndSubmitCode(user, "const n = 1;");

    expect(
      screen.getByText(
        "Error: Authentication required. Please sign in to use this tool.",
      ),
    ).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(
      screen.getByRole("button", { name: IDLE_SUBMIT_LABEL }),
    ).toBeEnabled();
    expect(screen.queryByText("Executive Summary")).not.toBeInTheDocument();
    expect(mockSignOut).not.toHaveBeenCalled();
    expect(screen.getByTestId("current-path").textContent).toBe(ROUTE_PATH);
  });

  // CE-07
  it("shows exact session verification error and aborts fetch when getIdToken rejects", async () => {
    const user = userEvent.setup();
    const getIdToken = vi
      .fn()
      .mockRejectedValue(new Error("firebase network offline"));
    renderAuthenticatedCodeExplain({ getIdToken });

    await fillAndSubmitCode(user, "const n = 2;");

    expect(getIdToken).toHaveBeenCalledTimes(1);
    expect(getIdToken).toHaveBeenCalledWith();
    expect(
      screen.getByText(
        "Error: Unable to verify your session. Please sign in again.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/offline/i)).not.toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(
      screen.getByRole("button", { name: IDLE_SUBMIT_LABEL }),
    ).toBeEnabled();
    expect(screen.queryByText("Executive Summary")).not.toBeInTheDocument();
    expect(mockSignOut).not.toHaveBeenCalled();
    expect(screen.getByTestId("current-path").textContent).toBe(ROUTE_PATH);
  });

  // Non-Error getIdToken rejections (Step 9)
  it.each([
    {
      label: "null",
      rejectionValue: null,
      leakPattern: null,
    },
    {
      label: "undefined",
      rejectionValue: undefined,
      leakPattern: null,
    },
    {
      label: "raw diagnostic string",
      rejectionValue: "synthetic-auth-trace: endpoint offline",
      leakPattern: /synthetic-auth-trace/i,
    },
    {
      label: "object containing diagnostic message",
      rejectionValue: { message: "synthetic-auth-object-leak" },
      leakPattern: /synthetic-auth-object-leak/i,
    },
  ])(
    "shows safe session error without calling fetch when getIdToken rejects with $label",
    async ({ rejectionValue, leakPattern }) => {
      const user = userEvent.setup();
      const getIdToken = vi.fn().mockRejectedValue(rejectionValue);
      renderAuthenticatedCodeExplain({ getIdToken });

      await fillAndSubmitCode(user, "const n = 2;");

      expect(getIdToken).toHaveBeenCalledTimes(1);
      expect(getIdToken).toHaveBeenCalledWith();
      expect(
        screen.getByText(
          "Error: Unable to verify your session. Please sign in again.",
        ),
      ).toBeInTheDocument();
      if (leakPattern) {
        expect(screen.queryByText(leakPattern)).not.toBeInTheDocument();
      }
      expect(fetchMock).not.toHaveBeenCalled();
      expect(
        screen.getByRole("button", { name: IDLE_SUBMIT_LABEL }),
      ).toBeEnabled();
      expect(screen.queryByText("Executive Summary")).not.toBeInTheDocument();
      expect(mockSignOut).not.toHaveBeenCalled();
      expect(screen.getByTestId("current-path").textContent).toBe(ROUTE_PATH);
    },
  );

  // CE-08
  it.each([
    { label: "empty string", tokenValue: "" },
    { label: "whitespace-only string", tokenValue: "   \t " },
    { label: "truthy number", tokenValue: 12345 },
    { label: "plain object", tokenValue: {} },
    { label: "non-empty array", tokenValue: ["synthetic-token"] },
    { label: "boolean false", tokenValue: false },
    { label: "zero number", tokenValue: 0 },
    { label: "null value", tokenValue: null },
    { label: "undefined value", tokenValue: undefined },
  ])(
    "rejects $label token returned by getIdToken without calling fetch",
    async ({ tokenValue }) => {
      const user = userEvent.setup();
      const getIdToken = vi.fn().mockResolvedValue(tokenValue);
      renderAuthenticatedCodeExplain({ getIdToken });

      await fillAndSubmitCode(user, "const n = 3;");

      expect(getIdToken).toHaveBeenCalledTimes(1);
      expect(getIdToken).toHaveBeenCalledWith();
      expect(
        screen.getByText(
          "Error: Authentication required. Please sign in again.",
        ),
      ).toBeInTheDocument();
      expect(
        screen.queryByText(/trim is not a function/i),
      ).not.toBeInTheDocument();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(
        screen.getByRole("button", { name: IDLE_SUBMIT_LABEL }),
      ).toBeEnabled();
      expect(screen.queryByText("Executive Summary")).not.toBeInTheDocument();
      expect(mockSignOut).not.toHaveBeenCalled();
      expect(screen.getByTestId("current-path").textContent).toBe(ROUTE_PATH);
    },
  );

  // CE-09
  it("clears previous successful result when a subsequent valid submission fails auth", async () => {
    const user = userEvent.setup();
    renderAuthenticatedCodeExplain();

    enqueueJsonResponse(createValidExplainPayload());
    await fillAndSubmitCode(user, "const a = 1;");
    expect(await screen.findByText("Executive Summary")).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    auth.currentUser = null;
    await fillAndSubmitCode(user, "const b = 2;");

    expect(screen.queryByText("Executive Summary")).not.toBeInTheDocument();
    expect(
      screen.getByText(
        "Error: Authentication required. Please sign in to use this tool.",
      ),
    ).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(mockSignOut).not.toHaveBeenCalled();
  });

  // CE-10
  it("sends exact POST payload with default Auto-detect language and exact CodeExplain keys", async () => {
    const user = userEvent.setup();
    const getIdToken = vi.fn().mockResolvedValue("synthetic-token-ce10");
    renderAuthenticatedCodeExplain({ getIdToken });

    enqueueJsonResponse(createValidExplainPayload());
    await fillAndSubmitCode(user, "def fib(n): return n");

    expect(await screen.findByText("Executive Summary")).toBeInTheDocument();
    expect(getIdToken).toHaveBeenCalledTimes(1);
    expect(getIdToken).toHaveBeenCalledWith();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const [requestUrl, requestOptions] = fetchMock.mock.calls[0];
    expect(requestUrl).toBe(EXPECTED_ENDPOINT);
    expect(requestOptions.method).toBe("POST");
    expect(requestOptions.headers).toEqual({
      "Content-Type": "application/json",
    });

    const parsedBody = JSON.parse(requestOptions.body);
    expect(Object.keys(parsedBody).sort()).toEqual([
      "code",
      "id_token",
      "language",
    ]);
    expect(parsedBody).toEqual({
      code: "def fib(n): return n",
      language: "Auto-detect",
      id_token: "synthetic-token-ce10",
    });
  });

  // CE-11
  it("preserves untrimmed source code, whitespace-padded valid token, and sends React/JSX language value", async () => {
    const user = userEvent.setup();
    const getIdToken = vi
      .fn()
      .mockResolvedValue("  synthetic-token-ce11-padded  ");
    renderAuthenticatedCodeExplain({ getIdToken });

    enqueueJsonResponse(createValidExplainPayload());
    await fillAndSubmitCode(user, "  const App = () => <div />;\n", {
      language: "React/JSX",
    });

    expect(await screen.findByText("Executive Summary")).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const parsedBody = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(parsedBody).toEqual({
      code: "  const App = () => <div />;\n",
      language: "React/JSX",
      id_token: "  synthetic-token-ce11-padded  ",
    });
  });

  // CE-12
  describe("loading state and duplicate UI submission protection", () => {
    it("locks UI while getIdToken is pending, blocks repeated clicks, and keeps submitted code after editing", async () => {
      const user = userEvent.setup();
      const tokenDeferred = createDeferred("synthetic-token-ce-late");
      const getIdToken = vi.fn(() => tokenDeferred.promise);
      renderAuthenticatedCodeExplain({ getIdToken });

      enqueueJsonResponse(createValidExplainPayload());

      await fillAndSubmitCode(user, "const initialCode = 1;", {
        language: "JavaScript",
      });

      const loadingButton = screen.getByRole("button", {
        name: LOADING_SUBMIT_LABEL,
      });
      expect(loadingButton).toBeDisabled();
      expect(getIdToken).toHaveBeenCalledTimes(1);
      expect(fetchMock).not.toHaveBeenCalled();

      await user.click(loadingButton);
      await user.click(loadingButton);
      expect(getIdToken).toHaveBeenCalledTimes(1);
      expect(fetchMock).not.toHaveBeenCalled();

      await user.type(
        screen.getByPlaceholderText(CODE_PLACEHOLDER),
        " // edited later",
      );

      await act(async () => {
        tokenDeferred.resolve("synthetic-token-ce12a");
        await tokenDeferred.promise;
      });

      expect(await screen.findByText("Executive Summary")).toBeInTheDocument();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
        code: "const initialCode = 1;",
        language: "JavaScript",
        id_token: "synthetic-token-ce12a",
      });
      expect(
        screen.getByRole("button", { name: IDLE_SUBMIT_LABEL }),
      ).toBeEnabled();
    });

    it("locks UI while fetch is pending, ignores repeated clicks, and restores button on failure", async () => {
      const user = userEvent.setup();
      const fetchDeferred = createDeferred(new Response("{}", { status: 200 }));
      renderAuthenticatedCodeExplain();

      enqueueDeferredFetch(fetchDeferred);
      await fillAndSubmitCode(user, "const pendingFetch = 1;");

      const loadingButton = screen.getByRole("button", {
        name: LOADING_SUBMIT_LABEL,
      });
      expect(loadingButton).toBeDisabled();
      expect(fetchMock).toHaveBeenCalledTimes(1);

      await user.click(loadingButton);
      await user.click(loadingButton);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      await user.type(
        screen.getByPlaceholderText(CODE_PLACEHOLDER),
        " // edited post-dispatch",
      );
      expect(JSON.parse(fetchMock.mock.calls[0][1].body).code).toBe(
        "const pendingFetch = 1;",
      );

      await act(async () => {
        fetchDeferred.resolve(
          new Response(
            JSON.stringify({ detail: "Synthetic upstream failure" }),
            {
              status: 500,
              headers: { "Content-Type": "application/json" },
            },
          ),
        );
        await fetchDeferred.promise;
      });

      expect(
        await screen.findByText(
          "Error: Code explanation service temporarily unavailable.",
        ),
      ).toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: IDLE_SUBMIT_LABEL }),
      ).toBeEnabled();
    });

    it("keeps loading active until response.json() settles and restores UI on resolution", async () => {
      const user = userEvent.setup();
      const jsonDeferred = createDeferred(createValidExplainPayload());
      renderAuthenticatedCodeExplain();

      enqueueResponseDouble({
        ok: true,
        status: 200,
        json: () => jsonDeferred.promise,
      });

      await fillAndSubmitCode(user, "const slowStream = true;");

      const loadingButton = screen.getByRole("button", {
        name: LOADING_SUBMIT_LABEL,
      });
      expect(loadingButton).toBeDisabled();
      await user.click(loadingButton);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      await act(async () => {
        jsonDeferred.resolve(
          createValidExplainPayload({ summary: "Settled after stream." }),
        );
        await jsonDeferred.promise;
      });

      expect(
        await screen.findByText("Settled after stream."),
      ).toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: IDLE_SUBMIT_LABEL }),
      ).toBeEnabled();
    });

    it("blocks synchronous duplicate clicks and form submits before React commits disabled state", async () => {
      const tokenDeferred = createDeferred("synthetic-token-ce-sync-dup");
      const getIdToken = vi.fn(() => tokenDeferred.promise);
      renderAuthenticatedCodeExplain({ getIdToken });

      enqueueJsonResponse(
        createValidExplainPayload({ summary: "Single sync explain result." }),
      );

      fireEvent.change(screen.getByPlaceholderText(CODE_PLACEHOLDER), {
        target: { value: "const syncDup = true;" },
      });

      const submitBtn = screen.getByRole("button", { name: IDLE_SUBMIT_LABEL });
      const form = submitBtn.closest("form");

      act(() => {
        submitBtn.click();
        submitBtn.click();
        fireEvent.submit(form);
      });

      expect(getIdToken).toHaveBeenCalledTimes(1);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(
        screen.getByRole("button", { name: LOADING_SUBMIT_LABEL }),
      ).toBeDisabled();

      await act(async () => {
        tokenDeferred.resolve("synthetic-token-ce-sync-resolved");
        await tokenDeferred.promise;
      });

      expect(
        await screen.findByText("Single sync explain result."),
      ).toBeInTheDocument();
      expect(getIdToken).toHaveBeenCalledTimes(1);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(
        screen.getByRole("button", { name: IDLE_SUBMIT_LABEL }),
      ).toBeEnabled();
    });

    it.each([
      { phase: "token acquisition" },
      { phase: "fetch" },
      { phase: "response parsing" },
    ])(
      "rejects programmatic form resubmissions during pending $phase without clearing state or releasing lock",
      async ({ phase }) => {
        const user = userEvent.setup();
        const tokenDeferred = createDeferred("synthetic-token-ce-phase");
        const fetchDeferred = createDeferred(
          new Response(JSON.stringify(createValidExplainPayload()), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        );
        const jsonDeferred = createDeferred(createValidExplainPayload());

        const getIdToken = vi.fn(() =>
          phase === "token acquisition"
            ? tokenDeferred.promise
            : Promise.resolve("synthetic-token-ce-phase-ok"),
        );
        renderAuthenticatedCodeExplain({ getIdToken });

        if (phase === "token acquisition") {
          enqueueJsonResponse(
            createValidExplainPayload({
              summary: "Settled after token phase.",
            }),
          );
        } else if (phase === "fetch") {
          enqueueDeferredFetch(fetchDeferred);
        } else {
          enqueueResponseDouble({
            ok: true,
            status: 200,
            json: () => jsonDeferred.promise,
          });
        }

        await fillAndSubmitCode(user, `const phase = "${phase}";`);

        const loadingButton = screen.getByRole("button", {
          name: LOADING_SUBMIT_LABEL,
        });
        const form = loadingButton.closest("form");
        expect(loadingButton).toBeDisabled();
        expect(getIdToken).toHaveBeenCalledTimes(1);
        expect(fetchMock).toHaveBeenCalledTimes(
          phase === "token acquisition" ? 0 : 1,
        );

        await user.type(
          screen.getByPlaceholderText(CODE_PLACEHOLDER),
          " // dup",
        );

        act(() => {
          fireEvent.submit(form);
          fireEvent.submit(form);
        });
        await act(async () => {
          await Promise.resolve();
        });

        expect(getIdToken).toHaveBeenCalledTimes(1);
        expect(fetchMock).toHaveBeenCalledTimes(
          phase === "token acquisition" ? 0 : 1,
        );
        expect(
          screen.getByRole("button", { name: LOADING_SUBMIT_LABEL }),
        ).toBeDisabled();
        expect(screen.queryByText(/^Error:/)).not.toBeInTheDocument();

        act(() => {
          fireEvent.submit(form);
        });
        expect(getIdToken).toHaveBeenCalledTimes(1);
        expect(fetchMock).toHaveBeenCalledTimes(
          phase === "token acquisition" ? 0 : 1,
        );

        if (phase === "token acquisition") {
          await act(async () => {
            tokenDeferred.resolve("synthetic-token-ce-phase-settled");
            await tokenDeferred.promise;
          });
          expect(
            await screen.findByText("Settled after token phase."),
          ).toBeInTheDocument();
        } else if (phase === "fetch") {
          await act(async () => {
            fetchDeferred.resolve(
              new Response(
                JSON.stringify(
                  createValidExplainPayload({
                    summary: "Settled after fetch phase.",
                  }),
                ),
                {
                  status: 200,
                  headers: { "Content-Type": "application/json" },
                },
              ),
            );
            await fetchDeferred.promise;
          });
          expect(
            await screen.findByText("Settled after fetch phase."),
          ).toBeInTheDocument();
        } else {
          await act(async () => {
            jsonDeferred.resolve(
              createValidExplainPayload({
                summary: "Settled after json phase.",
              }),
            );
            await jsonDeferred.promise;
          });
          expect(
            await screen.findByText("Settled after json phase."),
          ).toBeInTheDocument();
        }

        expect(getIdToken).toHaveBeenCalledTimes(1);
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(JSON.parse(fetchMock.mock.calls[0][1].body).code).toBe(
          `const phase = "${phase}";`,
        );
        expect(
          screen.getByRole("button", { name: IDLE_SUBMIT_LABEL }),
        ).toBeEnabled();
      },
    );

    it("releases submission lock after successful completion and allows sequential resubmission", async () => {
      const user = userEvent.setup();
      renderAuthenticatedCodeExplain();

      enqueueJsonResponse(
        createValidExplainPayload({ summary: "First explain result." }),
      );
      enqueueJsonResponse(
        createValidExplainPayload({ summary: "Second explain result." }),
      );

      await fillAndSubmitCode(user, "const first = 1;");
      expect(
        await screen.findByText("First explain result."),
      ).toBeInTheDocument();

      await fillAndSubmitCode(user, "const second = 2;");
      expect(
        await screen.findByText("Second explain result."),
      ).toBeInTheDocument();
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(JSON.parse(fetchMock.mock.calls[1][1].body).code).toBe(
        "const second = 2;",
      );
    });

    it.each([
      { label: "missing currentUser", mode: "missing-user" },
      { label: "getIdToken rejection", mode: "token-reject" },
      { label: "non-string token", mode: "invalid-token" },
      { label: "network fetch rejection", mode: "network-reject" },
      { label: "HTTP 500 error", mode: "http-500" },
      { label: "response.json parsing failure", mode: "parse-reject" },
    ])(
      "releases submission lock after $label and succeeds on manual retry",
      async ({ mode }) => {
        const user = userEvent.setup();
        const tokenDeferred = createDeferred("cleanup-token-ce");
        const fetchDeferred = createDeferred(
          new Response(JSON.stringify(createValidExplainPayload()), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        );
        const jsonDeferred = createDeferred(createValidExplainPayload());

        const getIdToken = vi.fn(() => {
          if (mode === "token-reject") {
            return tokenDeferred.promise;
          }
          if (mode === "invalid-token" && getIdToken.mock.calls.length === 1) {
            return Promise.resolve({ token: "not-a-string" });
          }
          return Promise.resolve("synthetic-ce-retry-token");
        });

        const { syntheticUser } = renderAuthenticatedCodeExplain({
          getIdToken,
        });

        if (mode === "missing-user") {
          auth.currentUser = null;
        } else if (
          mode === "network-reject" ||
          mode === "http-500"
        ) {
          enqueueDeferredFetch(fetchDeferred);
        } else if (mode === "parse-reject") {
          enqueueResponseDouble({
            ok: true,
            status: 200,
            json: () => jsonDeferred.promise,
          });
        }

        enqueueJsonResponse(
          createValidExplainPayload({ summary: `Recovered after ${mode}.` }),
        );

        await fillAndSubmitCode(user, `const retry = "${mode}";`);

        if (mode === "token-reject") {
          const form = screen
            .getByRole("button", { name: LOADING_SUBMIT_LABEL })
            .closest("form");
          act(() => {
            fireEvent.submit(form);
          });
          expect(getIdToken).toHaveBeenCalledTimes(1);

          await act(async () => {
            tokenDeferred.reject(new Error("token verification down"));
            try {
              await tokenDeferred.promise;
            } catch {
              // Handled in component
            }
          });
          expect(
            await screen.findByText(
              "Error: Unable to verify your session. Please sign in again.",
            ),
          ).toBeInTheDocument();
        } else if (mode === "network-reject") {
          const form = screen
            .getByRole("button", { name: LOADING_SUBMIT_LABEL })
            .closest("form");
          act(() => {
            fireEvent.submit(form);
          });
          expect(fetchMock).toHaveBeenCalledTimes(1);

          await act(async () => {
            fetchDeferred.reject(new TypeError("Failed to fetch"));
            try {
              await fetchDeferred.promise;
            } catch {
              // Handled in component
            }
          });
          expect(
            await screen.findByText("Error: Backend connection failed."),
          ).toBeInTheDocument();
        } else if (mode === "http-500") {
          const form = screen
            .getByRole("button", { name: LOADING_SUBMIT_LABEL })
            .closest("form");
          act(() => {
            fireEvent.submit(form);
          });
          expect(fetchMock).toHaveBeenCalledTimes(1);

          await act(async () => {
            fetchDeferred.resolve(
              new Response(JSON.stringify({ detail: "Upstream crash" }), {
                status: 500,
                headers: { "Content-Type": "application/json" },
              }),
            );
            await fetchDeferred.promise;
          });
          expect(
            await screen.findByText(
              "Error: Code explanation service temporarily unavailable.",
            ),
          ).toBeInTheDocument();
        } else if (mode === "parse-reject") {
          const form = screen
            .getByRole("button", { name: LOADING_SUBMIT_LABEL })
            .closest("form");
          act(() => {
            fireEvent.submit(form);
          });
          expect(fetchMock).toHaveBeenCalledTimes(1);

          await act(async () => {
            jsonDeferred.reject(new SyntaxError("Unexpected end of JSON"));
            try {
              await jsonDeferred.promise;
            } catch {
              // Handled in component
            }
          });
          expect(
            await screen.findByText("Error: Backend connection failed."),
          ).toBeInTheDocument();
        } else if (mode === "missing-user") {
          expect(
            await screen.findByText(
              "Error: Authentication required. Please sign in to use this tool.",
            ),
          ).toBeInTheDocument();
          auth.currentUser = syntheticUser;
        } else {
          expect(
            await screen.findByText(
              "Error: Authentication required. Please sign in again.",
            ),
          ).toBeInTheDocument();
        }

        if (mode === "token-reject") {
          getIdToken.mockResolvedValue("synthetic-ce-retry-token-ok");
        }

        const retryButton = screen.getByRole("button", {
          name: IDLE_SUBMIT_LABEL,
        });
        expect(retryButton).toBeEnabled();

        await user.click(retryButton);
        expect(
          await screen.findByText(`Recovered after ${mode}.`),
        ).toBeInTheDocument();
      },
    );

    it("keeps empty and whitespace validation intact without acquiring or stranding the submission lock", async () => {
      const user = userEvent.setup();
      const { syntheticUser } = renderAuthenticatedCodeExplain();

      enqueueJsonResponse(
        createValidExplainPayload({ summary: "Succeeded after validation." }),
      );

      const submitBtn = screen.getByRole("button", { name: IDLE_SUBMIT_LABEL });
      const form = submitBtn.closest("form");

      act(() => {
        fireEvent.submit(form);
      });
      expect(screen.getByRole("alert")).toHaveTextContent(
        "Error: Source code is required.",
      );
      await user.type(screen.getByPlaceholderText(CODE_PLACEHOLDER), "   \t ");
      act(() => {
        fireEvent.submit(form);
      });

      expect(screen.getByRole("alert")).toHaveTextContent(
        "Error: Source code is required.",
      );
      expect(syntheticUser.getIdToken).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(submitBtn).toBeEnabled();

      await fillAndSubmitCode(user, "const valid = true;");
      expect(
        await screen.findByText("Succeeded after validation."),
      ).toBeInTheDocument();
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      expect(syntheticUser.getIdToken).toHaveBeenCalledTimes(1);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("clears stale result on blank or whitespace submission without auth/fetch calls and recovers on valid retry", async () => {
      const user = userEvent.setup();
      const { syntheticUser } = renderAuthenticatedCodeExplain();

      enqueueJsonResponse(
        createValidExplainPayload({ summary: "Initial stale explain summary." }),
      );
      await fillAndSubmitCode(user, "const initial = 1;");
      expect(
        await screen.findByText("Initial stale explain summary."),
      ).toBeInTheDocument();

      await fillAndSubmitCode(user, "   \n\t ");
      expect(
        screen.queryByText("Initial stale explain summary."),
      ).not.toBeInTheDocument();
      expect(screen.getByRole("alert")).toHaveTextContent(
        "Error: Source code is required.",
      );
      expect(syntheticUser.getIdToken).toHaveBeenCalledTimes(1);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      enqueueJsonResponse(
        createValidExplainPayload({ summary: "Recovered explain summary." }),
      );
      await fillAndSubmitCode(user, "const recovered = 2;");
      expect(
        await screen.findByText("Recovered explain summary."),
      ).toBeInTheDocument();
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("ignores empty or whitespace submission during an active request without clearing pending state or showing validation alert", async () => {
      const user = userEvent.setup();
      const fetchDeferred = createDeferred(
        new Response(JSON.stringify(createValidExplainPayload()), {
          status: 200,
        }),
      );
      renderAuthenticatedCodeExplain();

      enqueueDeferredFetch(fetchDeferred);
      await fillAndSubmitCode(user, "const active = true;");

      const loadingButton = screen.getByRole("button", {
        name: LOADING_SUBMIT_LABEL,
      });
      const form = loadingButton.closest("form");
      await user.clear(screen.getByRole("textbox", { name: "Source code" }));
      await user.type(
        screen.getByRole("textbox", { name: "Source code" }),
        "   ",
      );

      act(() => {
        fireEvent.submit(form);
      });

      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: LOADING_SUBMIT_LABEL }),
      ).toBeDisabled();
      expect(fetchMock).toHaveBeenCalledTimes(1);

      await act(async () => {
        fetchDeferred.resolve(
          new Response(
            JSON.stringify(
              createValidExplainPayload({ summary: "Pending finished intact." }),
            ),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
        await fetchDeferred.promise;
      });
      expect(
        await screen.findByText("Pending finished intact."),
      ).toBeInTheDocument();
    });

    it("exposes accessible control names and announces validation and API errors with role='alert'", async () => {
      const user = userEvent.setup();
      renderAuthenticatedCodeExplain();

      const languageSelect = screen.getByRole("combobox", {
        name: "Programming language",
      });
      const codeField = screen.getByRole("textbox", {
        name: "Source code",
      });

      expect(languageSelect).toBeInTheDocument();
      expect(codeField).toBeRequired();

      fireEvent.submit(codeField.closest("form"));
      expect(screen.getByRole("alert")).toHaveTextContent(
        "Error: Source code is required.",
      );

      enqueueJsonResponse({ detail: "Upstream error" }, 500);
      await user.selectOptions(languageSelect, "Python");
      await user.type(codeField, "print(1)");
      await user.click(screen.getByRole("button", { name: IDLE_SUBMIT_LABEL }));

      expect(await screen.findByRole("alert")).toHaveTextContent(
        "Error: Code explanation service temporarily unavailable.",
      );
    });
  });

  // CE-13
  it.each([
    ...ALLOWED_401_MESSAGES.map((msg) => ({
      rawDetail: msg,
      expectedMessage: msg,
      caseLabel: msg,
    })),
    {
      rawDetail: "  Firebase token has expired. Please sign in again.  ",
      expectedMessage: "Firebase token has expired. Please sign in again.",
      caseLabel: "trimmed allowlisted detail",
    },
  ])(
    "HTTP 401 passes through allowlisted detail: $caseLabel",
    async ({ rawDetail, expectedMessage }) => {
      const user = userEvent.setup();
      renderAuthenticatedCodeExplain();

      enqueueJsonResponse({ detail: rawDetail }, 401);
      await fillAndSubmitCode(user, "x = 1;");

      expect(
        await screen.findByText(`Error: ${expectedMessage}`),
      ).toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: IDLE_SUBMIT_LABEL }),
      ).toBeEnabled();
      expect(screen.queryByText("Executive Summary")).not.toBeInTheDocument();
      expect(mockSignOut).not.toHaveBeenCalled();
    },
  );

  // CE-14
  it("HTTP 401 hides unrecognized diagnostic details with safe fallback", async () => {
    const user = userEvent.setup();
    renderAuthenticatedCodeExplain();

    enqueueJsonResponse(
      { detail: "Internal verifier trace: key-id-ce401" },
      401,
    );
    await fillAndSubmitCode(user, "x = 1;");

    expect(
      await screen.findByText(
        "Error: Your session has expired or is invalid. Please sign in again.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/key-id-ce401/i)).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: IDLE_SUBMIT_LABEL }),
    ).toBeEnabled();
    expect(screen.queryByText("Executive Summary")).not.toBeInTheDocument();
    expect(mockSignOut).not.toHaveBeenCalled();
  });

  // CE-15
  it.each([
    {
      caseLabel: "exact recognized 503 detail",
      rawDetail: "Authentication verification temporarily unavailable.",
      expectedError: "Authentication verification temporarily unavailable.",
    },
    {
      caseLabel: "unrecognized 503 detail",
      rawDetail: "Upstream gateway overloaded",
      expectedError: "Backend connection failed.",
    },
    {
      caseLabel: "whitespace-padded 503 detail fails strict equality",
      rawDetail: "  Authentication verification temporarily unavailable.  ",
      expectedError: "Backend connection failed.",
    },
  ])(
    "HTTP 503 handling for $caseLabel",
    async ({ rawDetail, expectedError }) => {
      const user = userEvent.setup();
      renderAuthenticatedCodeExplain();

      enqueueJsonResponse({ detail: rawDetail }, 503);
      await fillAndSubmitCode(user, "x = 1;");

      expect(
        await screen.findByText(`Error: ${expectedError}`),
      ).toBeInTheDocument();
      expect(
        screen.queryByText(/gateway overloaded/i),
      ).not.toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: IDLE_SUBMIT_LABEL }),
      ).toBeEnabled();
      expect(screen.queryByText("Executive Summary")).not.toBeInTheDocument();
    },
  );

  // CE-16
  it("HTTP 400 always displays safe source code message and suppresses arbitrary detail", async () => {
    const user = userEvent.setup();
    renderAuthenticatedCodeExplain();

    enqueueJsonResponse({ detail: "Synthetic internal validator panic" }, 400);
    await fillAndSubmitCode(user, "x = 1;");

    expect(
      await screen.findByText("Error: Source code is required."),
    ).toBeInTheDocument();
    expect(screen.queryByText(/validator panic/i)).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: IDLE_SUBMIT_LABEL }),
    ).toBeEnabled();
  });

  // CE-17
  it("HTTP 502 always displays safe explanation generation failure message", async () => {
    const user = userEvent.setup();
    renderAuthenticatedCodeExplain();

    enqueueJsonResponse({ detail: "Raw Groq JSON mismatch stack" }, 502);
    await fillAndSubmitCode(user, "x = 1;");

    expect(
      await screen.findByText(
        "Error: Unable to generate a valid code explanation. Please try again.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Groq JSON/i)).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: IDLE_SUBMIT_LABEL }),
    ).toBeEnabled();
  });

  // CE-18
  it("HTTP 500 always displays safe code explanation service unavailable message", async () => {
    const user = userEvent.setup();
    renderAuthenticatedCodeExplain();

    enqueueJsonResponse({ detail: "Internal server exception ce500" }, 500);
    await fillAndSubmitCode(user, "x = 1;");

    expect(
      await screen.findByText(
        "Error: Code explanation service temporarily unavailable.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/ce500/i)).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: IDLE_SUBMIT_LABEL }),
    ).toBeEnabled();
  });

  // CE-19
  it.each([403, 404, 422, 429, 504])(
    "HTTP %i falls back to Backend connection failed without exposing body",
    async (statusCode) => {
      const user = userEvent.setup();
      renderAuthenticatedCodeExplain();

      enqueueJsonResponse(
        { detail: `Raw detail for status ${statusCode}` },
        statusCode,
      );
      await fillAndSubmitCode(user, "x = 1;");

      expect(
        await screen.findByText("Error: Backend connection failed."),
      ).toBeInTheDocument();
      expect(screen.queryByText(/Raw detail for/i)).not.toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: IDLE_SUBMIT_LABEL }),
      ).toBeEnabled();
      expect(screen.queryByText("Executive Summary")).not.toBeInTheDocument();
    },
  );

  // Unsafe HTTP error bodies matrix (Step 12)
  it.each([
    {
      label: "null JSON body on 401",
      setupResponse: () => enqueueJsonResponse(null, 401),
      expectedError:
        "Error: Your session has expired or is invalid. Please sign in again.",
    },
    {
      label: "empty object on 401",
      setupResponse: () => enqueueJsonResponse({}, 401),
      expectedError:
        "Error: Your session has expired or is invalid. Please sign in again.",
    },
    {
      label: "non-string detail array on 422",
      setupResponse: () =>
        enqueueJsonResponse({ detail: [{ msg: "field required" }] }, 422),
      expectedError: "Error: Backend connection failed.",
    },
    {
      label: "empty detail string on 401",
      setupResponse: () => enqueueJsonResponse({ detail: "" }, 401),
      expectedError:
        "Error: Your session has expired or is invalid. Please sign in again.",
    },
    {
      label: "whitespace-only detail on 503",
      setupResponse: () => enqueueJsonResponse({ detail: "   " }, 503),
      expectedError: "Error: Backend connection failed.",
    },
    {
      label: "synthetic stack trace on 500",
      setupResponse: () =>
        enqueueJsonResponse(
          { detail: "Traceback (most recent call last): KeyError" },
          500,
        ),
      expectedError:
        "Error: Code explanation service temporarily unavailable.",
    },
    {
      label: "HTML gateway error page on 502",
      setupResponse: () =>
        enqueueTextResponse("<html><body>Bad Gateway</body></html>", 502),
      expectedError:
        "Error: Unable to generate a valid code explanation. Please try again.",
    },
    {
      label: "invalid JSON body on 500",
      setupResponse: () =>
        enqueueTextResponse("{not-valid-json", 500, "application/json"),
      expectedError:
        "Error: Code explanation service temporarily unavailable.",
    },
    {
      label: "rejected response.json() on 401",
      setupResponse: () =>
        enqueueResponseDouble({
          ok: false,
          status: 401,
          json: () => Promise.reject(new Error("Synthetic parser fault")),
        }),
      expectedError:
        "Error: Your session has expired or is invalid. Please sign in again.",
    },
    {
      label: "rejected response.json() with object on 502",
      setupResponse: () =>
        enqueueResponseDouble({
          ok: false,
          status: 502,
          json: () =>
            Promise.reject({ message: "Synthetic parser object leak" }),
        }),
      expectedError:
        "Error: Unable to generate a valid code explanation. Please try again.",
    },
  ])(
    "safely handles unsafe HTTP error body: $label",
    async ({ setupResponse, expectedError }) => {
      const user = userEvent.setup();
      renderAuthenticatedCodeExplain();

      setupResponse();
      await fillAndSubmitCode(user, "x = 1;");

      expect(await screen.findByText(expectedError)).toBeInTheDocument();
      expect(screen.queryByText(/Traceback/i)).not.toBeInTheDocument();
      expect(screen.queryByText(/Bad Gateway/i)).not.toBeInTheDocument();
      expect(
        screen.queryByText(/Synthetic parser/i),
      ).not.toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: IDLE_SUBMIT_LABEL }),
      ).toBeEnabled();
      expect(screen.queryByText("Executive Summary")).not.toBeInTheDocument();
    },
  );

  // CE-20
  it("renders exact safe fallback without leaking network exception text and allows manual retry", async () => {
    const user = userEvent.setup();
    renderAuthenticatedCodeExplain();

    enqueueFetchRejection(
      new Error("Simulated network disconnect https://internal.invalid"),
    );
    await fillAndSubmitCode(user, "const netTest = 1;");

    expect(
      await screen.findByText("Error: Backend connection failed."),
    ).toBeInTheDocument();
    expect(
      screen.queryByText(/Simulated network disconnect/i),
    ).not.toBeInTheDocument();
    expect(screen.queryByText(/internal\.invalid/i)).not.toBeInTheDocument();
    expect(screen.queryByText("Executive Summary")).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: IDLE_SUBMIT_LABEL }),
    ).toBeEnabled();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    enqueueJsonResponse(createValidExplainPayload());
    await user.click(screen.getByRole("button", { name: IDLE_SUBMIT_LABEL }));

    expect(await screen.findByText("Executive Summary")).toBeInTheDocument();
    expect(screen.queryByText(/^Error:/)).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: IDLE_SUBMIT_LABEL }),
    ).toBeEnabled();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  // Unexpected fetch rejection matrix (Step 10)
  it.each([
    {
      label: "TypeError with synthetic internal URL and diagnostic",
      rejectionValue: new TypeError(
        "Failed to fetch https://upstream.internal.test/v1/explain?trace=1",
      ),
      leakPattern: /upstream\.internal\.test/i,
    },
    {
      label: "DOMException AbortError",
      rejectionValue: new DOMException(
        "Synthetic abort diagnostic text",
        "AbortError",
      ),
      leakPattern: /Synthetic abort diagnostic text/i,
    },
    {
      label: "raw string containing diagnostics",
      rejectionValue: "raw-network-diagnostic-string",
      leakPattern: /raw-network-diagnostic-string/i,
    },
    {
      label: "null rejection",
      rejectionValue: null,
      leakPattern: null,
    },
    {
      label: "undefined rejection",
      rejectionValue: undefined,
      leakPattern: null,
    },
    {
      label: "plain object without message",
      rejectionValue: { code: "ECONNRESET" },
      leakPattern: /ECONNRESET/i,
    },
    {
      label: "object with message containing synthetic diagnostics",
      rejectionValue: { message: "synthetic-upstream-object-diagnostic" },
      leakPattern: /synthetic-upstream-object-diagnostic/i,
    },
    {
      label: "ordinary Error impersonating an approved backend message",
      rejectionValue: new Error("Authentication token required. Please sign in."),
      leakPattern: /Authentication token required\. Please sign in\./i,
    },
  ])(
    "maps unexpected fetch rejection ($label) to exact safe fallback",
    async ({ rejectionValue, leakPattern }) => {
      const user = userEvent.setup();
      renderAuthenticatedCodeExplain();

      enqueueFetchRejection(rejectionValue);
      await fillAndSubmitCode(user, "const rejectCase = 1;");

      expect(
        await screen.findByText("Error: Backend connection failed."),
      ).toBeInTheDocument();
      if (leakPattern) {
        expect(screen.queryByText(leakPattern)).not.toBeInTheDocument();
      }
      expect(screen.queryByText("Executive Summary")).not.toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: IDLE_SUBMIT_LABEL }),
      ).toBeEnabled();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(mockSignOut).not.toHaveBeenCalled();
      expect(screen.getByTestId("current-path").textContent).toBe(ROUTE_PATH);
    },
  );

  // Recovery after null fetch rejection (Step 11)
  it("recovers cleanly from a null fetch rejection on subsequent manual retry", async () => {
    const user = userEvent.setup();
    renderAuthenticatedCodeExplain();

    enqueueFetchRejection(null);
    await fillAndSubmitCode(user, "const recover = 1;");

    expect(
      await screen.findByText("Error: Backend connection failed."),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: IDLE_SUBMIT_LABEL }),
    ).toBeEnabled();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    enqueueJsonResponse(createValidExplainPayload());
    await user.click(screen.getByRole("button", { name: IDLE_SUBMIT_LABEL }));

    expect(await screen.findByText("Executive Summary")).toBeInTheDocument();
    expect(screen.queryByText(/^Error:/)).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: IDLE_SUBMIT_LABEL }),
    ).toBeEnabled();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  // CE-21
  it("cleans up auth listener, blocks post-unmount fetch, and aborts active fetch cleanly on unmount", async () => {
    const consoleErrorSpy = vi.spyOn(console, "error");
    const user = userEvent.setup();

    // Case A: unmount while getIdToken() is pending -> zero post-unmount fetch dispatch
    const tokenDeferred = createDeferred("late-token-after-unmount");
    const firstMount = renderAuthenticatedCodeExplain({
      getIdToken: vi.fn(() => tokenDeferred.promise),
    });
    await fillAndSubmitCode(user, "x = 1;");
    expect(fetchMock).not.toHaveBeenCalled();

    firstMount.unmount();
    expect(unsubscribeAuthMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      tokenDeferred.resolve("late-token-after-unmount");
      await tokenDeferred.promise;
    });
    expect(fetchMock).not.toHaveBeenCalled();

    // Case B: unmount while fetch() is pending -> AbortSignal becomes aborted
    unsubscribeAuthMock = vi.fn();
    mockOnAuthStateChanged.mockImplementation((_authObj, callback) => {
      authObserverCallback = callback;
      callback(initialObserverUser);
      return unsubscribeAuthMock;
    });

    const fetchDeferred = createDeferred(
      new Response(JSON.stringify(createValidExplainPayload()), { status: 200 }),
    );
    const secondUser = createSyntheticUser({ uid: "uid-ce21-b" });
    initialObserverUser = secondUser;
    auth.currentUser = secondUser;
    const secondMount = renderCodeExplain();

    const caseBDeferredSpy = enqueueDeferredFetch(fetchDeferred);
    await fillAndSubmitCode(user, "y = 2;");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(caseBDeferredSpy).toHaveBeenCalledTimes(1);
    const [, requestOptions] = fetchMock.mock.calls[0];
    expect(requestOptions.signal).toBeInstanceOf(AbortSignal);
    expect(requestOptions.signal.aborted).toBe(false);
    expect(
      screen.getByRole("button", { name: LOADING_SUBMIT_LABEL }),
    ).toBeDisabled();

    secondMount.unmount();
    expect(unsubscribeAuthMock).toHaveBeenCalledTimes(1);
    expect(requestOptions.signal.aborted).toBe(true);

    await act(async () => {
      fetchDeferred.resolve(
        new Response(JSON.stringify(createValidExplainPayload()), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
      await fetchDeferred.promise;
    });

    expect(queuedFetchHandlers).toHaveLength(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(consoleErrorSpy).not.toHaveBeenCalled();
  });

  describe("request lifecycle, session ownership, and cancellation", () => {
    it("ignores stale response.json and error parsing settlements after unmount", async () => {
      const consoleErrorSpy = vi.spyOn(console, "error");
      const user = userEvent.setup();

      const okJsonDeferred = createDeferred(createValidExplainPayload());
      const firstMount = renderAuthenticatedCodeExplain();
      enqueueResponseDouble({
        ok: true,
        status: 200,
        json: () => okJsonDeferred.promise,
      });

      await fillAndSubmitCode(user, "const unmountParse = 1;");
      firstMount.unmount();

      await act(async () => {
        okJsonDeferred.resolve(
          createValidExplainPayload({ summary: "Late stale explain result" }),
        );
        await okJsonDeferred.promise;
      });
      expect(
        screen.queryByText("Late stale explain result"),
      ).not.toBeInTheDocument();

      const errJsonDeferred = createDeferred({ detail: "late error detail" });
      const secondUser = createSyntheticUser({ uid: "uid-ce-parse-unmount-2" });
      initialObserverUser = secondUser;
      auth.currentUser = secondUser;
      const secondMount = renderCodeExplain();
      enqueueResponseDouble({
        ok: false,
        status: 500,
        json: () => errJsonDeferred.promise,
      });

      await fillAndSubmitCode(user, "const unmountErrParse = 2;");
      secondMount.unmount();

      await act(async () => {
        errJsonDeferred.reject(new SyntaxError("late parse failure"));
        try {
          await errJsonDeferred.promise;
        } catch {
          // Settled after unmount
        }
      });

      expect(screen.queryByText(/^Error:/)).not.toBeInTheDocument();
      expect(consoleErrorSpy).not.toHaveBeenCalled();
    });

    it("silently discards intentional AbortError on cancellation while preserving safe error on genuine AbortError failure", async () => {
      const user = userEvent.setup();
      renderAuthenticatedCodeExplain();

      enqueueFetchRejection(
        new DOMException("Genuine transport abort", "AbortError"),
      );
      await fillAndSubmitCode(user, "const genuineAbort = true;");
      expect(
        await screen.findByText("Error: Backend connection failed."),
      ).toBeInTheDocument();

      enqueueFetchHandler((_url, init) => {
        return new Promise((_resolve, reject) => {
          init.signal.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      });

      await fillAndSubmitCode(user, "const intentionalCancel = true;");
      const userB = createSyntheticUser({ uid: "uid-ce-abort-b" });
      await act(async () => {
        emitAuthUser(userB);
        await Promise.resolve();
      });

      expect(screen.queryByText(/^Error:/)).not.toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: IDLE_SUBMIT_LABEL }),
      ).toBeEnabled();
    });

    it("preserves active request and displayed result across same-UID profile updates", async () => {
      const user = userEvent.setup();
      const fetchDeferred = createDeferred(
        new Response(JSON.stringify(createValidExplainPayload()), { status: 200 }),
      );
      const { syntheticUser } = renderAuthenticatedCodeExplain({
        uid: "uid-ce-same-profile",
        displayName: "Grace Old",
      });

      enqueueDeferredFetch(fetchDeferred);
      await fillAndSubmitCode(user, "const profileKeep = 1;");

      const [, reqOptions] = fetchMock.mock.calls[0];
      expect(reqOptions.signal.aborted).toBe(false);

      emitAuthUser({
        ...syntheticUser,
        displayName: "Grace Updated",
        photoURL: "https://cdn.example.test/grace-new.jpg",
      });

      expect(reqOptions.signal.aborted).toBe(false);
      expect(
        screen.getByRole("button", { name: LOADING_SUBMIT_LABEL }),
      ).toBeDisabled();

      await act(async () => {
        fetchDeferred.resolve(
          new Response(
            JSON.stringify(
              createValidExplainPayload({
                summary: "Completed across same-UID update.",
              }),
            ),
            {
              status: 200,
              headers: { "Content-Type": "application/json" },
            },
          ),
        );
        await fetchDeferred.promise;
      });

      expect(
        await screen.findByText("Completed across same-UID update."),
      ).toBeInTheDocument();

      emitAuthUser({
        ...syntheticUser,
        displayName: "Grace Final",
      });
      expect(
        screen.getByText("Completed across same-UID update."),
      ).toBeInTheDocument();
    });

    it.each([
      { label: "A -> null", mode: "to-null" },
      { label: "A -> B", mode: "to-other" },
      { label: "A -> null -> A", mode: "null-reauth" },
      { label: "A -> B -> A", mode: "switch-reauth" },
    ])(
      "clears prior session results/errors, aborts active fetch, and ignores stale non-aborting settlement across $label",
      async ({ label, mode }) => {
        const user = userEvent.setup();
        const userA = createSyntheticUser({
          uid: "uid-ce-trans-a",
          displayName: "Alice Alpha",
        });
        let stepCounter = 0;
        const triggerTransition = (currentUser) => {
          stepCounter += 1;
          if (mode === "to-null") {
            emitAuthUser(null);
            return null;
          }
          if (mode === "to-other") {
            const next = createSyntheticUser({
              uid: `uid-ce-trans-other-${stepCounter}`,
              displayName: `Bob ${stepCounter}`,
            });
            emitAuthUser(next);
            return next;
          }
          if (mode === "null-reauth") {
            emitAuthUser(null);
            emitAuthUser(currentUser);
            return currentUser;
          }
          emitAuthUser(
            createSyntheticUser({
              uid: `uid-ce-trans-mid-${stepCounter}`,
              displayName: "Bob Mid",
            }),
          );
          emitAuthUser(currentUser);
          return currentUser;
        };

        initialObserverUser = userA;
        auth.currentUser = userA;
        renderCodeExplain();

        enqueueJsonResponse(
          createValidExplainPayload({ summary: `Sensitive summary ${label}` }),
        );
        await fillAndSubmitCode(user, "const firstReq = 1;");
        expect(
          await screen.findByText(`Sensitive summary ${label}`),
        ).toBeInTheDocument();

        let activeUser = triggerTransition(userA);
        expect(
          screen.queryByText(`Sensitive summary ${label}`),
        ).not.toBeInTheDocument();

        if (!activeUser) {
          activeUser = userA;
          emitAuthUser(userA);
        }

        const staleTokenDeferred = createDeferred("stale-ce-token-unused");
        activeUser.getIdToken = vi
          .fn()
          .mockImplementationOnce(() => staleTokenDeferred.promise);

        await fillAndSubmitCode(user, "const pendingToken = 2;");
        expect(fetchMock).toHaveBeenCalledTimes(1);

        activeUser = triggerTransition(activeUser);

        await act(async () => {
          staleTokenDeferred.resolve("late-invalidated-ce-token");
          await staleTokenDeferred.promise;
        });
        expect(fetchMock).toHaveBeenCalledTimes(1);

        if (!activeUser) {
          activeUser = userA;
          emitAuthUser(userA);
        }
        activeUser.getIdToken = vi.fn().mockResolvedValue("fresh-ce-token-1");

        const ignoredAbortFetch = createDeferred(
          new Response(JSON.stringify(createValidExplainPayload()), {
            status: 200,
          }),
        );
        enqueueDeferredFetch(ignoredAbortFetch);
        await fillAndSubmitCode(user, "const pendingFetchNoAbort = 3;");
        expect(fetchMock).toHaveBeenCalledTimes(2);
        const [, pendingReqOptions] = fetchMock.mock.calls[1];
        expect(pendingReqOptions.signal.aborted).toBe(false);

        triggerTransition(activeUser);
        expect(pendingReqOptions.signal.aborted).toBe(true);
        expect(
          screen.getByRole("button", { name: IDLE_SUBMIT_LABEL }),
        ).toBeEnabled();

        await act(async () => {
          ignoredAbortFetch.resolve(
            new Response(
              JSON.stringify(
                createValidExplainPayload({ summary: `Stale leak ${label}` }),
              ),
              {
                status: 200,
                headers: { "Content-Type": "application/json" },
              },
            ),
          );
          await ignoredAbortFetch.promise;
        });

        expect(
          screen.queryByText(`Stale leak ${label}`),
        ).not.toBeInTheDocument();
        expect(screen.queryByText(/^Error:/)).not.toBeInTheDocument();
      },
    );

    it.each([
      {
        label: "A -> B",
        transitionToSecond: () =>
          createSyntheticUser({
            uid: "uid-ce-conc-b",
            displayName: "Bob Conc",
          }),
      },
      {
        label: "A -> null -> A",
        transitionToSecond: (userA) => {
          emitAuthUser(null);
          return userA;
        },
      },
      {
        label: "A -> B -> A",
        transitionToSecond: (userA) => {
          emitAuthUser(
            createSyntheticUser({ uid: "uid-ce-conc-mid", displayName: "Mid" }),
          );
          return userA;
        },
      },
    ])(
      "allows new session to submit while old request ignores abort and prevents old finally from releasing new lock ($label)",
      async ({ label, transitionToSecond }) => {
        const user = userEvent.setup();
        const userA = createSyntheticUser({
          uid: "uid-ce-conc-a",
          displayName: "Alice Conc",
        });
        initialObserverUser = userA;
        auth.currentUser = userA;
        renderCodeExplain();

        const oldFetchDeferred = createDeferred(
          new Response(JSON.stringify(createValidExplainPayload()), {
            status: 200,
          }),
        );
        enqueueDeferredFetch(oldFetchDeferred);

        await fillAndSubmitCode(user, `const oldSess = "${label}";`);
        expect(fetchMock).toHaveBeenCalledTimes(1);

        const nextUser = transitionToSecond(userA);
        emitAuthUser(nextUser);

        const newFetchDeferred = createDeferred(
          new Response(JSON.stringify(createValidExplainPayload()), {
            status: 200,
          }),
        );
        nextUser.getIdToken = vi.fn().mockResolvedValue("new-ce-session-token");
        enqueueDeferredFetch(newFetchDeferred);

        await fillAndSubmitCode(user, `const newSess = "${label}";`);
        expect(fetchMock).toHaveBeenCalledTimes(2);
        const loadingBtn = screen.getByRole("button", {
          name: LOADING_SUBMIT_LABEL,
        });
        expect(loadingBtn).toBeDisabled();

        await act(async () => {
          oldFetchDeferred.reject(new Error("old session exploded"));
          try {
            await oldFetchDeferred.promise;
          } catch {
            // Ignored as stale
          }
        });

        expect(
          screen.getByRole("button", { name: LOADING_SUBMIT_LABEL }),
        ).toBeDisabled();
        expect(screen.queryByText(/^Error:/)).not.toBeInTheDocument();

        const form = loadingBtn.closest("form");
        act(() => {
          fireEvent.submit(form);
        });
        expect(fetchMock).toHaveBeenCalledTimes(2);

        await act(async () => {
          newFetchDeferred.resolve(
            new Response(
              JSON.stringify(
                createValidExplainPayload({
                  summary: `New session winner ${label}`,
                }),
              ),
              {
                status: 200,
                headers: { "Content-Type": "application/json" },
              },
            ),
          );
          await newFetchDeferred.promise;
        });

        expect(
          await screen.findByText(`New session winner ${label}`),
        ).toBeInTheDocument();
        expect(
          screen.getByRole("button", { name: IDLE_SUBMIT_LABEL }),
        ).toBeEnabled();
      },
    );

    it("handles delayed initial auth observer notification cleanly and supports React StrictMode setup/cleanup", async () => {
      const user = userEvent.setup();

      let delayedObserver = null;
      const delayedUnsub = vi.fn();
      mockOnAuthStateChanged.mockImplementationOnce((_authObj, cb) => {
        delayedObserver = cb;
        return delayedUnsub;
      });
      const initialUser = createSyntheticUser({ uid: "uid-ce-delayed-init" });
      auth.currentUser = initialUser;
      const firstMount = renderCodeExplain();

      const fetchDeferred = createDeferred(
        new Response(JSON.stringify(createValidExplainPayload()), {
          status: 200,
        }),
      );
      enqueueDeferredFetch(fetchDeferred);
      await fillAndSubmitCode(user, "const beforeInitialObserver = true;");
      const [, reqOpts] = fetchMock.mock.calls[0];

      act(() => {
        delayedObserver(initialUser);
      });
      expect(reqOpts.signal.aborted).toBe(false);

      await act(async () => {
        fetchDeferred.resolve(
          new Response(
            JSON.stringify(
              createValidExplainPayload({ summary: "Delayed observer safe." }),
            ),
            {
              status: 200,
              headers: { "Content-Type": "application/json" },
            },
          ),
        );
        await fetchDeferred.promise;
      });
      expect(
        await screen.findByText("Delayed observer safe."),
      ).toBeInTheDocument();
      firstMount.unmount();
      expect(delayedUnsub).toHaveBeenCalledTimes(1);

      const strictUnsubSpies = [];
      mockOnAuthStateChanged.mockImplementation((_authObj, cb) => {
        const unsub = vi.fn();
        strictUnsubSpies.push(unsub);
        cb(initialUser);
        return unsub;
      });

      const strictMount = render(
        <StrictMode>
          <CodeExplainHarness />
        </StrictMode>,
      );

      enqueueJsonResponse(
        createValidExplainPayload({ summary: "StrictMode explain works." }),
      );
      await fillAndSubmitCode(user, "const strictMode = 1;");
      expect(
        await screen.findByText("StrictMode explain works."),
      ).toBeInTheDocument();

      strictMount.unmount();
      expect(strictUnsubSpies.length).toBeGreaterThanOrEqual(2);
      strictUnsubSpies.forEach((spy) => expect(spy).toHaveBeenCalledTimes(1));
    });

    it("blocks fetch dispatch and stale updates when live auth.currentUser UID drifts during pending token or fetch before observer fires", async () => {
      const user = userEvent.setup();
      const tokenDeferred = createDeferred("stale-ce-drift-token");
      const userA = createSyntheticUser({
        uid: "uid-ce-live-drift-a",
        getIdToken: vi.fn(() => tokenDeferred.promise),
      });
      const userB = createSyntheticUser({ uid: "uid-ce-live-drift-b" });

      initialObserverUser = userA;
      auth.currentUser = userA;
      renderCodeExplain();

      await fillAndSubmitCode(user, "const driftToken = true;");
      auth.currentUser = userB;

      await act(async () => {
        tokenDeferred.resolve("token-for-a-after-drift");
        await tokenDeferred.promise;
      });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: IDLE_SUBMIT_LABEL }),
      ).toBeEnabled();

      const fetchDeferred = createDeferred(
        new Response(JSON.stringify(createValidExplainPayload()), {
          status: 200,
        }),
      );
      userA.getIdToken = vi.fn().mockResolvedValue("token-ce-drift-fetch");
      auth.currentUser = userA;
      enqueueDeferredFetch(fetchDeferred);

      await fillAndSubmitCode(user, "const driftFetch = true;");
      expect(fetchMock).toHaveBeenCalledTimes(1);
      auth.currentUser = userB;

      await act(async () => {
        fetchDeferred.resolve(
          new Response(
            JSON.stringify(
              createValidExplainPayload({ summary: "Leaked after UID drift" }),
            ),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
        await fetchDeferred.promise;
      });

      expect(
        screen.queryByText("Leaked after UID drift"),
      ).not.toBeInTheDocument();
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });

    it("ignores obsolete onAuthStateChanged callbacks after unmount or remount cleanup", async () => {
      const user = userEvent.setup();
      const recordedCallbacks = [];
      const userA = createSyntheticUser({
        uid: "uid-ce-obs-a",
        displayName: "Grace Obsolete",
      });
      const userB = createSyntheticUser({
        uid: "uid-ce-obs-b",
        displayName: "Bob Attacker",
      });

      mockOnAuthStateChanged.mockImplementation((_authObj, cb) => {
        recordedCallbacks.push(cb);
        cb(userA);
        return vi.fn();
      });

      initialObserverUser = userA;
      auth.currentUser = userA;
      const mount1 = renderCodeExplain();
      mount1.unmount();

      const obsoleteCallback = recordedCallbacks[0];
      expect(typeof obsoleteCallback).toBe("function");

      act(() => {
        obsoleteCallback(userB);
      });

      const mount2 = render(
        <StrictMode>
          <CodeExplainHarness />
        </StrictMode>,
      );

      enqueueJsonResponse(
        createValidExplainPayload({ summary: "Active mount explain result." }),
      );
      await fillAndSubmitCode(user, "const activeMount = 1;");
      expect(
        await screen.findByText("Active mount explain result."),
      ).toBeInTheDocument();

      const earlierStrictCb = recordedCallbacks[1];
      act(() => {
        earlierStrictCb(userB);
        earlierStrictCb(null);
      });

      expect(
        screen.getByText("Active mount explain result."),
      ).toBeInTheDocument();
      mount2.unmount();
    });

    it("clears prior pre-observer result and cancels active requests when delayed initial observer delivers mismatched UID or null", async () => {
      const user = userEvent.setup();
      let delayedCb = null;
      mockOnAuthStateChanged.mockImplementationOnce((_authObj, cb) => {
        delayedCb = cb;
        return vi.fn();
      });

      const userA = createSyntheticUser({ uid: "uid-ce-preobs-a" });
      const userB = createSyntheticUser({ uid: "uid-ce-preobs-b" });
      auth.currentUser = userA;
      const firstMount = renderCodeExplain();

      enqueueJsonResponse(
        createValidExplainPayload({ summary: "Pre-observer User A summary." }),
      );
      await fillAndSubmitCode(user, "const preObserver = 1;");
      expect(
        await screen.findByText("Pre-observer User A summary."),
      ).toBeInTheDocument();

      act(() => {
        auth.currentUser = userB;
        delayedCb(userB);
      });
      expect(
        screen.queryByText("Pre-observer User A summary."),
      ).not.toBeInTheDocument();
      firstMount.unmount();

      let secondDelayedCb = null;
      mockOnAuthStateChanged.mockImplementationOnce((_authObj, cb) => {
        secondDelayedCb = cb;
        return vi.fn();
      });
      auth.currentUser = userA;
      renderCodeExplain();
      const pendingFetch = createDeferred(
        new Response(JSON.stringify(createValidExplainPayload()), {
          status: 200,
        }),
      );
      enqueueDeferredFetch(pendingFetch);

      await fillAndSubmitCode(user, "const pendingBeforeNull = 1;");
      await waitFor(() => {
        expect(fetchMock).toHaveBeenCalledTimes(2);
      });
      const activeSignal = fetchMock.mock.calls[1][1].signal;
      expect(activeSignal.aborted).toBe(false);

      act(() => {
        auth.currentUser = null;
        secondDelayedCb(null);
      });
      expect(activeSignal.aborted).toBe(true);
    });

    it("rejects users missing Firebase UID despite shared email or anonymous fields and isolates distinct UIDs sharing an email", async () => {
      const user = userEvent.setup();
      const noUidUser = {
        displayName: "No UID",
        email: "shared@example.test",
        getIdToken: vi.fn().mockResolvedValue("unused-token"),
      };
      initialObserverUser = noUidUser;
      auth.currentUser = noUidUser;
      const { unmount } = renderCodeExplain();

      await fillAndSubmitCode(user, "const missingUid = 1;");
      expect(screen.getByRole("alert")).toHaveTextContent(
        "Error: Authentication required. Please sign in to use this tool.",
      );
      expect(noUidUser.getIdToken).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
      unmount();

      const userA = createSyntheticUser({
        uid: "uid-ce-shared-email-1",
        email: "shared@example.test",
      });
      const userB = createSyntheticUser({
        uid: "uid-ce-shared-email-2",
        email: "shared@example.test",
      });
      initialObserverUser = userA;
      auth.currentUser = userA;
      renderCodeExplain();

      const fetchDeferred = createDeferred(
        new Response(JSON.stringify(createValidExplainPayload()), {
          status: 200,
        }),
      );
      enqueueDeferredFetch(fetchDeferred);
      await fillAndSubmitCode(user, "const sharedEmailIso = 1;");
      const signalA = fetchMock.mock.calls[0][1].signal;
      expect(signalA.aborted).toBe(false);

      emitAuthUser(userB);
      expect(signalA.aborted).toBe(true);

      await act(async () => {
        fetchDeferred.resolve(
          new Response(
            JSON.stringify(
              createValidExplainPayload({
                summary: "Shared email stale leak.",
              }),
            ),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
        await fetchDeferred.promise;
      });
      expect(
        screen.queryByText("Shared email stale leak."),
      ).not.toBeInTheDocument();
    });
  });

  // CE-22
  it.each([
    {
      label: "null payload",
      setupResponse: () => enqueueJsonResponse(null, 200),
      expectedError: "Error: Backend connection failed.",
    },
    {
      label: "array payload",
      setupResponse: () => enqueueJsonResponse(["unexpected"], 200),
      expectedError: "Error: Backend connection failed.",
    },
    {
      label: "string payload",
      setupResponse: () => enqueueJsonResponse("unexpected-string", 200),
      expectedError: "Error: Backend connection failed.",
    },
    {
      label: "number payload",
      setupResponse: () => enqueueJsonResponse(42, 200),
      expectedError: "Error: Backend connection failed.",
    },
    {
      label: "invalid JSON HTTP 200 body",
      setupResponse: () =>
        enqueueTextResponse("not json", 200, "application/json"),
      expectedError: "Error: Backend connection failed.",
    },
    {
      label: "rejected response.json() with null on HTTP 200",
      setupResponse: () =>
        enqueueResponseDouble({
          ok: true,
          status: 200,
          json: () => Promise.reject(null),
        }),
      expectedError: "Error: Backend connection failed.",
    },
    {
      label: "empty object payload",
      setupResponse: () => enqueueJsonResponse({}, 200),
      expectedError:
        "Error: Unable to generate a valid code explanation. Please try again.",
    },
  ])(
    "rejects invalid top-level HTTP 200 body: $label",
    async ({ setupResponse, expectedError }) => {
      const user = userEvent.setup();
      renderAuthenticatedCodeExplain();

      setupResponse();
      await fillAndSubmitCode(user, "x = 1;");

      expect(await screen.findByText(expectedError)).toBeInTheDocument();
      expect(screen.queryByText("Executive Summary")).not.toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: IDLE_SUBMIT_LABEL }),
      ).toBeEnabled();
    },
  );

  // CE-23
  it.each([
    "Unable to compile structural breakdown",
    "  Unable to compile structural breakdown  ",
  ])(
    "rejects legacy summary failure marker (%s)",
    async (sentinelSummary) => {
      const user = userEvent.setup();
      renderAuthenticatedCodeExplain();

      enqueueJsonResponse(
        createValidExplainPayload({ summary: sentinelSummary }),
        200,
      );
      await fillAndSubmitCode(user, "x = 1;");

      expect(
        await screen.findByText(
          "Error: Unable to generate a valid code explanation. Please try again.",
        ),
      ).toBeInTheDocument();
      expect(screen.queryByText("Executive Summary")).not.toBeInTheDocument();
    },
  );

  // CE-24
  it.each([
    {
      label: "missing summary",
      patch: (p) => {
        delete p.summary;
      },
    },
    {
      label: "non-string summary",
      patch: (p) => {
        p.summary = 123;
      },
    },
    {
      label: "empty summary",
      patch: (p) => {
        p.summary = "";
      },
    },
    {
      label: "whitespace-only summary",
      patch: (p) => {
        p.summary = "   \t  ";
      },
    },
    {
      label: "missing breakdown",
      patch: (p) => {
        delete p.breakdown;
      },
    },
    {
      label: "non-array breakdown",
      patch: (p) => {
        p.breakdown = "step 1";
      },
    },
    {
      label: "breakdown with non-string element",
      patch: (p) => {
        p.breakdown = ["step 1", 99];
      },
    },
    {
      label: "missing improvements",
      patch: (p) => {
        delete p.improvements;
      },
    },
    {
      label: "non-array improvements",
      patch: (p) => {
        p.improvements = { tip: "refactor" };
      },
    },
    {
      label: "improvements with non-string element",
      patch: (p) => {
        p.improvements = ["tip 1", null];
      },
    },
  ])(
    "rejects invalid summary, breakdown, or improvements: $label",
    async ({ patch }) => {
      const user = userEvent.setup();
      renderAuthenticatedCodeExplain();

      const payload = createValidExplainPayload();
      patch(payload);
      enqueueJsonResponse(payload, 200);
      await fillAndSubmitCode(user, "x = 1;");

      expect(
        await screen.findByText(
          "Error: Unable to generate a valid code explanation. Please try again.",
        ),
      ).toBeInTheDocument();
      expect(screen.queryByText("Executive Summary")).not.toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: IDLE_SUBMIT_LABEL }),
      ).toBeEnabled();
    },
  );

  // CE-25
  it.each([
    {
      label: "missing complexity",
      patch: (p) => {
        delete p.complexity;
      },
    },
    {
      label: "null complexity",
      patch: (p) => {
        p.complexity = null;
      },
    },
    {
      label: "array complexity",
      patch: (p) => {
        p.complexity = ["O(n)", "O(1)"];
      },
    },
    {
      label: "string complexity",
      patch: (p) => {
        p.complexity = "O(n)";
      },
    },
    {
      label: "missing complexity.time",
      patch: (p) => {
        delete p.complexity.time;
      },
    },
    {
      label: "missing complexity.space",
      patch: (p) => {
        delete p.complexity.space;
      },
    },
    {
      label: "non-string complexity.time",
      patch: (p) => {
        p.complexity.time = 10;
      },
    },
    {
      label: "non-string complexity.space",
      patch: (p) => {
        p.complexity.space = null;
      },
    },
  ])(
    "rejects invalid complexity structure: $label",
    async ({ patch }) => {
      const user = userEvent.setup();
      renderAuthenticatedCodeExplain();

      const payload = createValidExplainPayload();
      patch(payload);
      enqueueJsonResponse(payload, 200);
      await fillAndSubmitCode(user, "x = 1;");

      expect(
        await screen.findByText(
          "Error: Unable to generate a valid code explanation. Please try again.",
        ),
      ).toBeInTheDocument();
      expect(screen.queryByText("Executive Summary")).not.toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: IDLE_SUBMIT_LABEL }),
      ).toBeEnabled();
    },
  );

  // CE-26
  it("clears stale valid result when subsequent HTTP 200 payload is malformed and allows retry", async () => {
    const user = userEvent.setup();
    renderAuthenticatedCodeExplain();

    enqueueJsonResponse(
      createValidExplainPayload({ summary: "First clean summary." }),
      200,
    );
    await fillAndSubmitCode(user, "x = 1;");
    expect(
      await screen.findByText("First clean summary."),
    ).toBeInTheDocument();

    enqueueJsonResponse(
      createValidExplainPayload({ complexity: "bad-string" }),
      200,
    );
    await fillAndSubmitCode(user, "x = 2;");

    expect(
      await screen.findByText(
        "Error: Unable to generate a valid code explanation. Please try again.",
      ),
    ).toBeInTheDocument();
    expect(
      screen.queryByText("First clean summary."),
    ).not.toBeInTheDocument();
    expect(screen.queryByText("Executive Summary")).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: IDLE_SUBMIT_LABEL }),
    ).toBeEnabled();
  });

  // CE-27
  it("renders Overview, Step-by-Step, Complexity, and Improvements tabs safely and unmounts inactive panels", async () => {
    const user = userEvent.setup();
    const { container } = renderAuthenticatedCodeExplain();

    const payload = createValidExplainPayload({
      summary: "Synthetic code summary with <script>alert(1)</script> marker",
      breakdown: [
        "Synthetic first explanation",
        "Synthetic second explanation",
      ],
      complexity: {
        time: "O(n)",
        space: "O(1)",
      },
      improvements: ["Synthetic optimization for <b>loops</b>"],
      extraMetadata: { model: "synthetic", tokens: 180 },
    });
    enqueueJsonResponse(payload, 200);

    await fillAndSubmitCode(user, "const list = new Array(2);");

    // Default Overview tab
    expect(await screen.findByText("Executive Summary")).toBeInTheDocument();
    expect(
      screen.getByText(
        "Synthetic code summary with <script>alert(1)</script> marker",
      ),
    ).toBeInTheDocument();
    expect(container.querySelector("script")).toBeNull();
    expect(
      screen.queryByText("Step-by-Step Execution"),
    ).not.toBeInTheDocument();
    expect(screen.queryByText("Big-O Analysis")).not.toBeInTheDocument();
    expect(
      screen.queryByText("Refactoring Suggestions"),
    ).not.toBeInTheDocument();

    // Tab 2: Step-by-Step
    await user.click(screen.getByRole("button", { name: "Step-by-Step" }));
    expect(screen.getByText("Step-by-Step Execution")).toBeInTheDocument();
    expect(screen.getByText("01")).toBeInTheDocument();
    expect(screen.getByText("Synthetic first explanation")).toBeInTheDocument();
    expect(screen.getByText("02")).toBeInTheDocument();
    expect(
      screen.getByText("Synthetic second explanation"),
    ).toBeInTheDocument();
    expect(screen.queryByText("Executive Summary")).not.toBeInTheDocument();

    // Tab 3: Complexity
    await user.click(screen.getByRole("button", { name: "Complexity" }));
    expect(screen.getByText("Big-O Analysis")).toBeInTheDocument();
    expect(screen.getByText("Time Complexity")).toBeInTheDocument();
    expect(screen.getByText("O(n)")).toBeInTheDocument();
    expect(screen.getByText("Space Complexity")).toBeInTheDocument();
    expect(screen.getByText("O(1)")).toBeInTheDocument();
    expect(
      screen.queryByText("Step-by-Step Execution"),
    ).not.toBeInTheDocument();

    // Tab 4: Improvements
    await user.click(screen.getByRole("button", { name: "Improvements" }));
    expect(screen.getByText("Refactoring Suggestions")).toBeInTheDocument();
    expect(
      screen.getByText("Synthetic optimization for <b>loops</b>"),
    ).toBeInTheDocument();
    expect(container.querySelector("b")).toBeNull();
    expect(screen.queryByText("Big-O Analysis")).not.toBeInTheDocument();
  });

  // CE-28
  it("renders O(?) complexity fallback for empty strings, valid empty arrays, and ordered multi-step breakdown", async () => {
    const user = userEvent.setup();
    renderAuthenticatedCodeExplain();

    // Part A: empty complexity strings + empty breakdown/improvements arrays
    enqueueJsonResponse({
      summary: "Incomplete snippet summary",
      breakdown: [],
      complexity: { time: "", space: "" },
      improvements: [],
    });
    await fillAndSubmitCode(user, "const incomplete =");

    expect(
      await screen.findByText("Incomplete snippet summary"),
    ).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Step-by-Step" }));
    expect(screen.getByText("Step-by-Step Execution")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Complexity" }));
    expect(screen.getAllByText("O(?)")).toHaveLength(2);

    await user.click(screen.getByRole("button", { name: "Improvements" }));
    expect(screen.getByText("Refactoring Suggestions")).toBeInTheDocument();

    // Part B: 11+ breakdown items render exact two-digit padded step numbers (01..11, not "010"/"011")
    const elevenSteps = Array.from(
      { length: 11 },
      (_, idx) => `Ordered step item ${idx + 1}`,
    );
    enqueueJsonResponse(
      createValidExplainPayload({
        summary: "Eleven-step algorithm",
        breakdown: elevenSteps,
      }),
    );
    await fillAndSubmitCode(user, "const steps = 11;");

    expect(await screen.findByText("Eleven-step algorithm")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Step-by-Step" }));
    expect(screen.getByText("01")).toBeInTheDocument();
    expect(screen.getByText("09")).toBeInTheDocument();
    expect(screen.getByText("10")).toBeInTheDocument();
    expect(screen.getByText("11")).toBeInTheDocument();
    expect(screen.queryByText("010")).not.toBeInTheDocument();
    expect(screen.queryByText("011")).not.toBeInTheDocument();

    const stepElements = screen.getAllByText(/Ordered step item \d+/);
    expect(stepElements.map((el) => el.textContent)).toEqual(elevenSteps);
  });

  // CE-29
  it("recovers sequentially across auth, malformed-200, HTTP-500, and network failures to valid result", async () => {
    const user = userEvent.setup();
    renderCodeExplain();

    // 1. Auth failure -> sign in
    await fillAndSubmitCode(user, "const r = 1;");
    expect(
      screen.getByText(
        "Error: Authentication required. Please sign in to use this tool.",
      ),
    ).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();

    emitAuthUser(createSyntheticUser());

    // 2. Malformed HTTP 200 -> clears on retry
    enqueueJsonResponse(createValidExplainPayload({ summary: "   " }), 200);
    await user.click(screen.getByRole("button", { name: IDLE_SUBMIT_LABEL }));
    expect(
      await screen.findByText(
        "Error: Unable to generate a valid code explanation. Please try again.",
      ),
    ).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // 3. HTTP 500 -> network rejection -> success
    enqueueJsonResponse({ detail: "Temporary 500" }, 500);
    await user.click(screen.getByRole("button", { name: IDLE_SUBMIT_LABEL }));
    expect(
      await screen.findByText(
        "Error: Code explanation service temporarily unavailable.",
      ),
    ).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    enqueueFetchRejection(new Error("Transient socket drop"));
    await user.click(screen.getByRole("button", { name: IDLE_SUBMIT_LABEL }));
    expect(await screen.findByText(/^Error:/)).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(3);

    enqueueJsonResponse(
      createValidExplainPayload({ summary: "Recovered on fourth network call." }),
      200,
    );
    await user.click(screen.getByRole("button", { name: IDLE_SUBMIT_LABEL }));
    expect(
      await screen.findByText("Recovered on fourth network call."),
    ).toBeInTheDocument();
    expect(screen.queryByText(/^Error:/)).not.toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  // CE-30
  it("clears prior result on resubmission start, resets active tab to Overview on new success, and clears on failure", async () => {
    const user = userEvent.setup();
    renderAuthenticatedCodeExplain();

    enqueueJsonResponse(
      createValidExplainPayload({
        summary: "First algorithm summary",
        complexity: { time: "O(n^2)", space: "O(n)" },
      }),
      200,
    );
    await fillAndSubmitCode(user, "const first = 1;");
    expect(
      await screen.findByText("First algorithm summary"),
    ).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Complexity" }));
    expect(screen.getByText("O(n^2)")).toBeInTheDocument();

    const secondFetchDeferred = createDeferred(
      new Response(JSON.stringify(createValidExplainPayload()), { status: 200 }),
    );
    enqueueDeferredFetch(secondFetchDeferred);

    await fillAndSubmitCode(user, "const second = 2;");
    expect(screen.queryByText("O(n^2)")).not.toBeInTheDocument();
    expect(screen.queryByText("Big-O Analysis")).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: LOADING_SUBMIT_LABEL }),
    ).toBeDisabled();

    await act(async () => {
      secondFetchDeferred.resolve(
        new Response(
          JSON.stringify(
            createValidExplainPayload({
              summary: "Second algorithm summary",
              complexity: { time: "O(1)", space: "O(1)" },
            }),
          ),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        ),
      );
      await secondFetchDeferred.promise;
    });

    expect(await screen.findByText("Executive Summary")).toBeInTheDocument();
    expect(screen.getByText("Second algorithm summary")).toBeInTheDocument();
    expect(
      screen.queryByText("First algorithm summary"),
    ).not.toBeInTheDocument();
    expect(screen.queryByText("Big-O Analysis")).not.toBeInTheDocument();

    enqueueJsonResponse({ detail: "Bad gateway on third call" }, 502);
    await fillAndSubmitCode(user, "const third = 3;");

    expect(
      await screen.findByText(
        "Error: Unable to generate a valid code explanation. Please try again.",
      ),
    ).toBeInTheDocument();
    expect(
      screen.queryByText("Second algorithm summary"),
    ).not.toBeInTheDocument();
    expect(screen.queryByText("Executive Summary")).not.toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  // CE-31
  it("integrates with real CustomUserMenu sign-out inside CodeExplain and navigates home", async () => {
    const user = userEvent.setup();
    renderAuthenticatedCodeExplain({ displayName: "Grace Hopper" });

    const menuTrigger = screen.getByRole("button", { name: /grace/i });
    await user.click(menuTrigger);

    const signOutButton = await screen.findByRole("button", {
      name: /sign out/i,
    });
    await user.click(signOutButton);

    expect(mockSignOut).toHaveBeenCalledTimes(1);
    expect(mockSignOut).toHaveBeenCalledWith(auth);
    await waitFor(() => {
      expect(screen.getByTestId("current-path").textContent).toBe("/");
    });
    expect(screen.getByText("Home Destination")).toBeInTheDocument();
  });

  it("displays safe backend resource limit, rate limit, and concurrency messages on 413, 429, and 503", async () => {
    const user = userEvent.setup();
    renderAuthenticatedCodeExplain();

    for (const [status, detail] of [
      [413, "Source code exceeds the maximum allowed length."],
      [429, "Rate limit exceeded. Please wait a moment and try again."],
      [503, "Service is currently busy handling AI requests. Please try again shortly."],
    ]) {
      enqueueJsonResponse({ detail }, status);
      await fillAndSubmitCode(user, "const ok = true;");
      expect(await screen.findByText(`Error: ${detail}`)).toBeInTheDocument();
    }
  });
});
