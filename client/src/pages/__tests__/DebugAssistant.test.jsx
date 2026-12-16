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
import DebugAssistant from "../DebugAssistant";

// Module-level expression matches DebugAssistant.jsx:8; testing both branches
// independently without vi.resetModules() (dual-React risk) is a known limitation.
const EXPECTED_API_BASE_URL =
  import.meta.env.VITE_API_BASE_URL || "https://stackpilot-oom6.onrender.com";
const EXPECTED_ENDPOINT = `${EXPECTED_API_BASE_URL}/api/debug-assistant`;

const ERROR_PLACEHOLDER =
  "Error log string prompt summary (e.g. TypeError: cannot read...)";
const CODE_PLACEHOLDER = "// Paste the underlying script code context here...";
const IDLE_SUBMIT_LABEL = "[ REPAIR RUNTIME ERROR → ]";
const LOADING_SUBMIT_LABEL = "[ RUNNING DIAGNOSTICS... ]";
const UNAUTHORIZED_ROUTE_PATH = "/ai/debug-assistant";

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

function DebugAssistantHarness({ initialEntry = UNAUTHORIZED_ROUTE_PATH }) {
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
        <Route
          path="/ai/debug-assistant"
          element={<DebugAssistant />}
        />
      </Routes>
    </MemoryRouter>
  );
}

function createSyntheticUser(overrides = {}) {
  return {
    uid: "synthetic-uid-da-001",
    displayName: "Ada Lovelace",
    email: "ada@example.test",
    photoURL: null,
    getIdToken: vi.fn().mockResolvedValue("synthetic-id-token-001"),
    ...overrides,
  };
}

function createValidDebugPayload(overrides = {}) {
  return {
    confidence: 94,
    rootCause: "Attempted property access on an undefined session payload.",
    technicalExplanation: [
      "The response object arrived without a nested profile property.",
      "Execution threw TypeError before defensive validation.",
    ],
    fixedCode: "const userName = payload?.profile?.name ?? 'Guest';",
    prevention: [
      "Validate API payloads before dereferencing nested objects.",
      "Add unit tests covering nullish server payloads.",
    ],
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

function renderDebugAssistant() {
  return render(<DebugAssistantHarness />);
}

function renderAuthenticatedDebugAssistant(userOverrides = {}) {
  const syntheticUser = createSyntheticUser(userOverrides);
  initialObserverUser = syntheticUser;
  auth.currentUser = syntheticUser;
  const rendered = renderDebugAssistant();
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

async function fillAndSubmitError(user, errorText, { codeText, language } = {}) {
  const errorInput = screen.getByPlaceholderText(ERROR_PLACEHOLDER);
  await user.clear(errorInput);
  if (errorText.length > 0) {
    await user.type(errorInput, errorText);
  }
  if (codeText !== undefined) {
    const codeArea = screen.getByPlaceholderText(CODE_PLACEHOLDER);
    await user.clear(codeArea);
    if (codeText.length > 0) {
      await user.type(codeArea, codeText);
    }
  }
  if (language !== undefined) {
    await user.selectOptions(screen.getByRole("combobox"), language);
  }
  await user.click(screen.getByRole("button", { name: IDLE_SUBMIT_LABEL }));
}

describe("DebugAssistant", () => {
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
            `Unexpected fetch target in DebugAssistant suite: ${method} ${url}`,
          ),
        );
      }

      if (queuedFetchHandlers.length === 0) {
        unexpectedSuiteFetchCalls.push(`${method} ${url} (empty queue)`);
        return Promise.reject(
          new Error(
            `Unexpected fetch request in DebugAssistant suite: ${method} ${url}`,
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

  // DA-01
  it("renders initial UI, options, document title, and omits user menu when signed out", () => {
    renderDebugAssistant();

    expect(document.title).toBe("StackPilot - Debug Assistant");
    expect(
      screen.getByRole("heading", { level: 1, name: /debug assistant/i }),
    ).toBeInTheDocument();

    const errorInput = screen.getByPlaceholderText(ERROR_PLACEHOLDER);
    expect(errorInput).toBeRequired();
    expect(errorInput).toHaveValue("");

    const codeInput = screen.getByPlaceholderText(CODE_PLACEHOLDER);
    expect(codeInput).not.toBeRequired();
    expect(codeInput).toHaveValue("");

    const languageSelect = screen.getByRole("combobox");
    expect(languageSelect).toHaveValue("");
    const optionValues = within(languageSelect)
      .getAllByRole("option")
      .map((opt) => opt.getAttribute("value"));
    expect(optionValues).toEqual([
      "",
      "JavaScript",
      "TypeScript",
      "Python",
      "Java",
      "C++",
      "Rust",
      "Go",
      "SQL",
    ]);

    const submitButton = screen.getByRole("button", { name: IDLE_SUBMIT_LABEL });
    expect(submitButton).toBeEnabled();
    expect(screen.queryByRole("button", { name: /ada/i })).not.toBeInTheDocument();
    expect(screen.getAllByRole("button")).toHaveLength(6);
  });

  // DA-02
  it("subscribes to Firebase auth observer, shows user menu on sign-in, and unsubscribes on unmount", () => {
    const { unmount } = renderDebugAssistant();

    expect(mockOnAuthStateChanged).toHaveBeenCalledTimes(1);
    expect(mockOnAuthStateChanged).toHaveBeenCalledWith(
      auth,
      expect.any(Function),
    );
    expect(screen.queryByRole("button", { name: /ada/i })).not.toBeInTheDocument();

    emitAuthUser(createSyntheticUser());
    expect(screen.getByRole("button", { name: /ada/i })).toBeInTheDocument();

    unmount();
    expect(unsubscribeAuthMock).toHaveBeenCalledTimes(1);
  });

  // DA-03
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
      label: "Code Explain button",
      triggerText: "Code Explain",
      expectedPath: "/ai/code-explain",
      expectedDestinationText: "Code Explain Destination",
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
      renderDebugAssistant();

      expect(screen.getByTestId("current-path").textContent).toBe(
        UNAUTHORIZED_ROUTE_PATH,
      );

      await user.click(screen.getByText(triggerText));

      expect(screen.getByTestId("current-path").textContent).toBe(expectedPath);
      expect(screen.getByText(expectedDestinationText)).toBeInTheDocument();
    },
  );

  // DA-04
  it("blocks empty required input on user click and announces validation error on direct submit without auth or network calls", async () => {
    const user = userEvent.setup();
    const { syntheticUser } = renderAuthenticatedDebugAssistant();

    const submitButton = screen.getByRole("button", { name: IDLE_SUBMIT_LABEL });
    await user.click(submitButton);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    const errorInput = screen.getByRole("textbox", {
      name: "Error description",
    });
    expect(errorInput).toBeRequired();
    const form = errorInput.closest("form");
    expect(form).not.toBeNull();
    fireEvent.submit(form);

    expect(screen.getByRole("alert")).toHaveTextContent(
      "Telemetry Fault: Error description is required.",
    );
    expect(syntheticUser.getIdToken).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(submitButton).toBeEnabled();
    expect(
      screen.queryByRole("button", { name: LOADING_SUBMIT_LABEL }),
    ).not.toBeInTheDocument();
    expect(screen.getByTestId("current-path").textContent).toBe(
      UNAUTHORIZED_ROUTE_PATH,
    );
  });

  // DA-05
  it("shows validation alert and skips getIdToken and fetch calls on whitespace-only error input without entering loading state", async () => {
    const user = userEvent.setup();
    const { syntheticUser } = renderAuthenticatedDebugAssistant();

    await fillAndSubmitError(user, "   \t\n  ");

    expect(screen.getByRole("alert")).toHaveTextContent(
      "Telemetry Fault: Error description is required.",
    );
    expect(syntheticUser.getIdToken).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(
      screen.getByRole("button", { name: IDLE_SUBMIT_LABEL }),
    ).toBeEnabled();
    expect(
      screen.queryByRole("button", { name: LOADING_SUBMIT_LABEL }),
    ).not.toBeInTheDocument();
    expect(screen.getByTestId("current-path").textContent).toBe(
      UNAUTHORIZED_ROUTE_PATH,
    );
  });

  // DA-06
  it("shows exact error and makes no fetch calls when auth.currentUser is missing", async () => {
    const user = userEvent.setup();
    // Deliberately keep UI user null and auth.currentUser null
    renderDebugAssistant();

    await fillAndSubmitError(user, "NullPointerException");

    expect(
      screen.getByText(
        "Telemetry Fault: Authentication required. Please sign in to use this tool.",
      ),
    ).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(
      screen.getByRole("button", { name: IDLE_SUBMIT_LABEL }),
    ).toBeEnabled();
    expect(screen.queryByText("Root Cause Analysis")).not.toBeInTheDocument();
    expect(mockSignOut).not.toHaveBeenCalled();
    expect(screen.getByTestId("current-path").textContent).toBe(
      UNAUTHORIZED_ROUTE_PATH,
    );
  });

  // DA-07
  it("shows exact session verification error and aborts fetch when getIdToken rejects", async () => {
    const user = userEvent.setup();
    const getIdToken = vi
      .fn()
      .mockRejectedValue(new Error("firebase token refresh offline"));
    renderAuthenticatedDebugAssistant({ getIdToken });

    await fillAndSubmitError(user, "RangeError: invalid array length");

    expect(getIdToken).toHaveBeenCalledTimes(1);
    expect(getIdToken).toHaveBeenCalledWith();
    expect(
      screen.getByText(
        "Telemetry Fault: Unable to verify your session. Please sign in again.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/offline/i)).not.toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(
      screen.getByRole("button", { name: IDLE_SUBMIT_LABEL }),
    ).toBeEnabled();
    expect(screen.queryByText("Root Cause Analysis")).not.toBeInTheDocument();
    expect(mockSignOut).not.toHaveBeenCalled();
    expect(screen.getByTestId("current-path").textContent).toBe(
      UNAUTHORIZED_ROUTE_PATH,
    );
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
      renderAuthenticatedDebugAssistant({ getIdToken });

      await fillAndSubmitError(user, "Token non-Error rejection");

      expect(getIdToken).toHaveBeenCalledTimes(1);
      expect(getIdToken).toHaveBeenCalledWith();
      expect(
        screen.getByText(
          "Telemetry Fault: Unable to verify your session. Please sign in again.",
        ),
      ).toBeInTheDocument();
      if (leakPattern) {
        expect(screen.queryByText(leakPattern)).not.toBeInTheDocument();
      }
      expect(fetchMock).not.toHaveBeenCalled();
      expect(
        screen.getByRole("button", { name: IDLE_SUBMIT_LABEL }),
      ).toBeEnabled();
      expect(screen.queryByText("Root Cause Analysis")).not.toBeInTheDocument();
      expect(mockSignOut).not.toHaveBeenCalled();
      expect(screen.getByTestId("current-path").textContent).toBe(
        UNAUTHORIZED_ROUTE_PATH,
      );
    },
  );

  // DA-08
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
      renderAuthenticatedDebugAssistant({ getIdToken });

      await fillAndSubmitError(user, "SyntaxError: unexpected token");

      expect(getIdToken).toHaveBeenCalledTimes(1);
      expect(getIdToken).toHaveBeenCalledWith();
      expect(
        screen.getByText(
          "Telemetry Fault: Authentication required. Please sign in again.",
        ),
      ).toBeInTheDocument();
      expect(
        screen.queryByText(/trim is not a function/i),
      ).not.toBeInTheDocument();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(
        screen.getByRole("button", { name: IDLE_SUBMIT_LABEL }),
      ).toBeEnabled();
      expect(screen.queryByText("Root Cause Analysis")).not.toBeInTheDocument();
      expect(mockSignOut).not.toHaveBeenCalled();
      expect(screen.getByTestId("current-path").textContent).toBe(
        UNAUTHORIZED_ROUTE_PATH,
      );
    },
  );

  // DA-09
  it("clears previous successful result when a subsequent valid submission fails auth", async () => {
    const user = userEvent.setup();
    renderAuthenticatedDebugAssistant();

    enqueueJsonResponse(createValidDebugPayload());
    await fillAndSubmitError(user, "TypeError: first error");
    expect(await screen.findByText("Root Cause Analysis")).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Deliberate test of existing handleAnalyze reliance on auth.currentUser
    auth.currentUser = null;
    await fillAndSubmitError(user, "TypeError: second error");

    expect(screen.queryByText("Root Cause Analysis")).not.toBeInTheDocument();
    expect(
      screen.getByText(
        "Telemetry Fault: Authentication required. Please sign in to use this tool.",
      ),
    ).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(mockSignOut).not.toHaveBeenCalled();
  });

  // DA-10
  it("sends exact POST payload with default Auto-detect language and optional empty code", async () => {
    const user = userEvent.setup();
    const getIdToken = vi.fn().mockResolvedValue("synthetic-token-da10");
    renderAuthenticatedDebugAssistant({ getIdToken });

    enqueueJsonResponse(createValidDebugPayload());
    await fillAndSubmitError(user, "TypeError: Cannot read properties of undefined");

    expect(await screen.findByText("Root Cause Analysis")).toBeInTheDocument();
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
      "error",
      "id_token",
      "language",
    ]);
    expect(parsedBody).toEqual({
      code: "",
      error: "TypeError: Cannot read properties of undefined",
      language: "Auto-detect",
      id_token: "synthetic-token-da10",
    });
    expect(queuedFetchHandlers).toHaveLength(0);
  });

  // DA-11
  it("preserves untrimmed inputs, whitespace-padded valid token, and sends explicit language in JSON", async () => {
    const user = userEvent.setup();
    const getIdToken = vi
      .fn()
      .mockResolvedValue("  synthetic-token-da11-padded  ");
    renderAuthenticatedDebugAssistant({ getIdToken });

    enqueueJsonResponse(createValidDebugPayload());
    await fillAndSubmitError(user, "  ReferenceError: item is not defined  ", {
      codeText: "  console.log(item);\n",
      language: "TypeScript",
    });

    expect(await screen.findByText("Root Cause Analysis")).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const parsedBody = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(parsedBody).toEqual({
      code: "  console.log(item);\n",
      error: "  ReferenceError: item is not defined  ",
      language: "TypeScript",
      id_token: "  synthetic-token-da11-padded  ",
    });
  });

  // DA-12
  describe("loading state and duplicate UI submission protection", () => {
    it("locks UI while getIdToken is pending, blocks repeated clicks, and keeps submitted payload after editing", async () => {
      const user = userEvent.setup();
      const tokenDeferred = createDeferred("synthetic-token-late");
      const getIdToken = vi.fn(() => tokenDeferred.promise);
      renderAuthenticatedDebugAssistant({ getIdToken });

      enqueueJsonResponse(createValidDebugPayload());

      await fillAndSubmitError(user, "Initial pending error", {
        codeText: "initialCall();",
        language: "JavaScript",
      });

      const loadingButton = screen.getByRole("button", {
        name: LOADING_SUBMIT_LABEL,
      });
      expect(loadingButton).toBeDisabled();
      expect(getIdToken).toHaveBeenCalledTimes(1);
      expect(fetchMock).not.toHaveBeenCalled();

      // Repeated clicks while pending must not re-invoke auth or fetch
      await user.click(loadingButton);
      await user.click(loadingButton);
      expect(getIdToken).toHaveBeenCalledTimes(1);
      expect(fetchMock).not.toHaveBeenCalled();

      // Editing fields while awaiting getIdToken does not corrupt closure payload
      await user.type(
        screen.getByPlaceholderText(ERROR_PLACEHOLDER),
        " edited later",
      );

      await act(async () => {
        tokenDeferred.resolve("synthetic-token-da12a");
        await tokenDeferred.promise;
      });

      expect(
        await screen.findByText("Root Cause Analysis"),
      ).toBeInTheDocument();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
        code: "initialCall();",
        error: "Initial pending error",
        language: "JavaScript",
        id_token: "synthetic-token-da12a",
      });
      expect(
        screen.getByRole("button", { name: IDLE_SUBMIT_LABEL }),
      ).toBeEnabled();
    });

    it("locks UI while fetch is pending, ignores repeated clicks, and restores button on failure", async () => {
      const user = userEvent.setup();
      const fetchDeferred = createDeferred(
        new Response("{}", { status: 200 }),
      );
      renderAuthenticatedDebugAssistant();

      enqueueDeferredFetch(fetchDeferred);
      await fillAndSubmitError(user, "Fetch pending error");

      const loadingButton = screen.getByRole("button", {
        name: LOADING_SUBMIT_LABEL,
      });
      expect(loadingButton).toBeDisabled();
      expect(fetchMock).toHaveBeenCalledTimes(1);

      await user.click(loadingButton);
      await user.click(loadingButton);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Edit input after fetch was dispatched and confirm sent body stayed intact
      await user.type(
        screen.getByPlaceholderText(ERROR_PLACEHOLDER),
        " + post-dispatch edit",
      );
      expect(JSON.parse(fetchMock.mock.calls[0][1].body).error).toBe(
        "Fetch pending error",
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
          "Telemetry Fault: Debug analysis service temporarily unavailable.",
        ),
      ).toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: IDLE_SUBMIT_LABEL }),
      ).toBeEnabled();
    });

    it("keeps loading active until response.json() settles and restores UI on resolution", async () => {
      const user = userEvent.setup();
      const jsonDeferred = createDeferred(createValidDebugPayload());
      renderAuthenticatedDebugAssistant();

      enqueueResponseDouble({
        ok: true,
        status: 200,
        json: () => jsonDeferred.promise,
      });

      await fillAndSubmitError(user, "Slow json stream error");

      const loadingButton = screen.getByRole("button", {
        name: LOADING_SUBMIT_LABEL,
      });
      expect(loadingButton).toBeDisabled();
      await user.click(loadingButton);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      await act(async () => {
        jsonDeferred.resolve(
          createValidDebugPayload({ rootCause: "Settled after json stream." }),
        );
        await jsonDeferred.promise;
      });

      expect(
        await screen.findByText("Settled after json stream."),
      ).toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: IDLE_SUBMIT_LABEL }),
      ).toBeEnabled();
    });

    it("blocks synchronous duplicate clicks and form submits before React commits disabled state", async () => {
      const tokenDeferred = createDeferred("synthetic-token-sync-dup");
      const getIdToken = vi.fn(() => tokenDeferred.promise);
      renderAuthenticatedDebugAssistant({ getIdToken });

      enqueueJsonResponse(
        createValidDebugPayload({ rootCause: "Single sync execution result." }),
      );

      fireEvent.change(screen.getByPlaceholderText(ERROR_PLACEHOLDER), {
        target: { value: "Synchronous duplicate trigger" },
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
        tokenDeferred.resolve("synthetic-token-sync-resolved");
        await tokenDeferred.promise;
      });

      expect(
        await screen.findByText("Single sync execution result."),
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
        const tokenDeferred = createDeferred("synthetic-token-phase");
        const fetchDeferred = createDeferred(
          new Response(JSON.stringify(createValidDebugPayload()), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        );
        const jsonDeferred = createDeferred(createValidDebugPayload());

        const getIdToken = vi.fn(() =>
          phase === "token acquisition"
            ? tokenDeferred.promise
            : Promise.resolve("synthetic-token-phase-ok"),
        );
        renderAuthenticatedDebugAssistant({ getIdToken });

        if (phase === "token acquisition") {
          enqueueJsonResponse(
            createValidDebugPayload({ rootCause: "Settled after token phase." }),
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

        await fillAndSubmitError(user, `Initial ${phase} error`);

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
          screen.getByPlaceholderText(ERROR_PLACEHOLDER),
          " + duplicate edit",
        );

        // Two programmatic duplicate submits + microtask drain must not bypass or release lock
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
        expect(screen.queryByText(/Telemetry Fault:/)).not.toBeInTheDocument();

        // A third attempt confirms the earlier rejected duplicate did not release the active lock
        act(() => {
          fireEvent.submit(form);
        });
        expect(getIdToken).toHaveBeenCalledTimes(1);
        expect(fetchMock).toHaveBeenCalledTimes(
          phase === "token acquisition" ? 0 : 1,
        );

        if (phase === "token acquisition") {
          await act(async () => {
            tokenDeferred.resolve("synthetic-token-phase-settled");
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
                  createValidDebugPayload({
                    rootCause: "Settled after fetch phase.",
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
              createValidDebugPayload({
                rootCause: "Settled after json phase.",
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
        expect(JSON.parse(fetchMock.mock.calls[0][1].body).error).toBe(
          `Initial ${phase} error`,
        );
        expect(
          screen.getByRole("button", { name: IDLE_SUBMIT_LABEL }),
        ).toBeEnabled();
      },
    );

    it("releases submission lock after successful completion and allows sequential resubmission", async () => {
      const user = userEvent.setup();
      renderAuthenticatedDebugAssistant();

      enqueueJsonResponse(
        createValidDebugPayload({ rootCause: "First completed diagnosis." }),
      );
      enqueueJsonResponse(
        createValidDebugPayload({ rootCause: "Second completed diagnosis." }),
      );

      await fillAndSubmitError(user, "First error input");
      expect(
        await screen.findByText("First completed diagnosis."),
      ).toBeInTheDocument();

      await fillAndSubmitError(user, "Second error input");
      expect(
        await screen.findByText("Second completed diagnosis."),
      ).toBeInTheDocument();
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(JSON.parse(fetchMock.mock.calls[1][1].body).error).toBe(
        "Second error input",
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
        const tokenDeferred = createDeferred("cleanup-token");
        const fetchDeferred = createDeferred(
          new Response(JSON.stringify(createValidDebugPayload()), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        );
        const jsonDeferred = createDeferred(createValidDebugPayload());

        const getIdToken = vi.fn(() => {
          if (mode === "token-reject") {
            return tokenDeferred.promise;
          }
          if (mode === "invalid-token" && getIdToken.mock.calls.length === 1) {
            return Promise.resolve(12345);
          }
          return Promise.resolve("synthetic-retry-token");
        });

        const { syntheticUser } = renderAuthenticatedDebugAssistant({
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
          createValidDebugPayload({ rootCause: `Recovered after ${mode}.` }),
        );

        await fillAndSubmitError(user, `Trigger ${mode}`);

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
              "Telemetry Fault: Unable to verify your session. Please sign in again.",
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
            await screen.findByText(
              "Telemetry Fault: Telemetry validation diagnostic failure.",
            ),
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
              "Telemetry Fault: Debug analysis service temporarily unavailable.",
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
            await screen.findByText(
              "Telemetry Fault: Telemetry validation diagnostic failure.",
            ),
          ).toBeInTheDocument();
        } else if (mode === "missing-user") {
          expect(
            await screen.findByText(
              "Telemetry Fault: Authentication required. Please sign in to use this tool.",
            ),
          ).toBeInTheDocument();
          auth.currentUser = syntheticUser;
        } else {
          expect(
            await screen.findByText(
              "Telemetry Fault: Authentication required. Please sign in again.",
            ),
          ).toBeInTheDocument();
        }

        if (mode === "token-reject") {
          getIdToken.mockResolvedValue("synthetic-retry-token-ok");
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
      const { syntheticUser } = renderAuthenticatedDebugAssistant();

      enqueueJsonResponse(
        createValidDebugPayload({ rootCause: "Succeeded after validation." }),
      );

      const submitBtn = screen.getByRole("button", { name: IDLE_SUBMIT_LABEL });
      const form = submitBtn.closest("form");

      act(() => {
        fireEvent.submit(form);
      });
      expect(screen.getByRole("alert")).toHaveTextContent(
        "Telemetry Fault: Error description is required.",
      );
      await user.type(screen.getByPlaceholderText(ERROR_PLACEHOLDER), "   \t ");
      act(() => {
        fireEvent.submit(form);
      });

      expect(screen.getByRole("alert")).toHaveTextContent(
        "Telemetry Fault: Error description is required.",
      );
      expect(syntheticUser.getIdToken).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(submitBtn).toBeEnabled();

      await fillAndSubmitError(user, "Valid error after whitespace");
      expect(
        await screen.findByText("Succeeded after validation."),
      ).toBeInTheDocument();
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      expect(syntheticUser.getIdToken).toHaveBeenCalledTimes(1);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("clears stale result on blank or whitespace submission without auth/fetch calls and recovers on valid retry", async () => {
      const user = userEvent.setup();
      const { syntheticUser } = renderAuthenticatedDebugAssistant();

      enqueueJsonResponse(
        createValidDebugPayload({ rootCause: "Initial stale root cause." }),
      );
      await fillAndSubmitError(user, "Initial valid error");
      expect(
        await screen.findByText("Initial stale root cause."),
      ).toBeInTheDocument();

      await fillAndSubmitError(user, "   \n\t ");
      expect(
        screen.queryByText("Initial stale root cause."),
      ).not.toBeInTheDocument();
      expect(screen.getByRole("alert")).toHaveTextContent(
        "Telemetry Fault: Error description is required.",
      );
      expect(syntheticUser.getIdToken).toHaveBeenCalledTimes(1);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      enqueueJsonResponse(
        createValidDebugPayload({ rootCause: "Recovered valid root cause." }),
      );
      await fillAndSubmitError(user, "Recovered valid error");
      expect(
        await screen.findByText("Recovered valid root cause."),
      ).toBeInTheDocument();
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("ignores empty or whitespace submission during an active request without clearing pending state or showing validation alert", async () => {
      const user = userEvent.setup();
      const fetchDeferred = createDeferred(
        new Response(JSON.stringify(createValidDebugPayload()), { status: 200 }),
      );
      renderAuthenticatedDebugAssistant();

      enqueueDeferredFetch(fetchDeferred);
      await fillAndSubmitError(user, "Active request error");

      const loadingButton = screen.getByRole("button", {
        name: LOADING_SUBMIT_LABEL,
      });
      const form = loadingButton.closest("form");
      await user.clear(
        screen.getByRole("textbox", { name: "Error description" }),
      );
      await user.type(
        screen.getByRole("textbox", { name: "Error description" }),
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
              createValidDebugPayload({ rootCause: "Pending finished intact." }),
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
      renderAuthenticatedDebugAssistant();

      const errorField = screen.getByRole("textbox", {
        name: "Error description",
      });
      const languageSelect = screen.getByRole("combobox", {
        name: "Programming language",
      });
      const codeField = screen.getByRole("textbox", {
        name: "Code context",
      });

      expect(errorField).toBeRequired();
      expect(languageSelect).toBeInTheDocument();
      expect(codeField).not.toBeRequired();

      fireEvent.submit(errorField.closest("form"));
      expect(screen.getByRole("alert")).toHaveTextContent(
        "Telemetry Fault: Error description is required.",
      );

      enqueueJsonResponse({ detail: "Upstream error" }, 500);
      await user.selectOptions(languageSelect, "TypeScript");
      await user.type(codeField, "const x: number = 1;");
      await user.type(errorField, "TypeError: invalid access");
      await user.click(screen.getByRole("button", { name: IDLE_SUBMIT_LABEL }));

      expect(await screen.findByRole("alert")).toHaveTextContent(
        "Telemetry Fault: Debug analysis service temporarily unavailable.",
      );
    });
  });

  // DA-13
  it.each([
    ...ALLOWED_401_MESSAGES.map((msg) => ({
      rawDetail: msg,
      expectedMessage: msg,
      caseLabel: msg,
    })),
    {
      rawDetail: "  Invalid Firebase token.  ",
      expectedMessage: "Invalid Firebase token.",
      caseLabel: "trimmed allowlisted detail",
    },
  ])(
    "HTTP 401 passes through allowlisted detail: $caseLabel",
    async ({ rawDetail, expectedMessage }) => {
      const user = userEvent.setup();
      renderAuthenticatedDebugAssistant();

      enqueueJsonResponse({ detail: rawDetail }, 401);
      await fillAndSubmitError(user, "Crash during auth");

      expect(
        await screen.findByText(`Telemetry Fault: ${expectedMessage}`),
      ).toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: IDLE_SUBMIT_LABEL }),
      ).toBeEnabled();
      expect(screen.queryByText("Root Cause Analysis")).not.toBeInTheDocument();
    },
  );

  // DA-14
  it("HTTP 401 hides unrecognized diagnostic details with safe fallback", async () => {
    const user = userEvent.setup();
    renderAuthenticatedDebugAssistant();

    enqueueJsonResponse(
      { detail: "Internal verifier trace: key-id-9981 failed" },
      401,
    );
    await fillAndSubmitError(user, "Crash during auth");

    expect(
      await screen.findByText(
        "Telemetry Fault: Your session has expired or is invalid. Please sign in again.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/key-id-9981/i)).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: IDLE_SUBMIT_LABEL }),
    ).toBeEnabled();
    expect(screen.queryByText("Root Cause Analysis")).not.toBeInTheDocument();
  });

  // DA-15
  it.each([
    {
      caseLabel: "exact recognized 503 detail",
      rawDetail: "Authentication verification temporarily unavailable.",
      expectedError: "Authentication verification temporarily unavailable.",
    },
    {
      caseLabel: "unrecognized 503 detail",
      rawDetail: "Redis backend maintenance window",
      expectedError: "Telemetry validation diagnostic failure.",
    },
    {
      caseLabel: "whitespace-padded 503 detail fails strict equality",
      rawDetail: "  Authentication verification temporarily unavailable.  ",
      expectedError: "Telemetry validation diagnostic failure.",
    },
  ])(
    "HTTP 503 handling for $caseLabel",
    async ({ rawDetail, expectedError }) => {
      const user = userEvent.setup();
      renderAuthenticatedDebugAssistant();

      enqueueJsonResponse({ detail: rawDetail }, 503);
      await fillAndSubmitError(user, "Crash on 503");

      expect(
        await screen.findByText(`Telemetry Fault: ${expectedError}`),
      ).toBeInTheDocument();
      expect(screen.queryByText(/Redis backend/i)).not.toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: IDLE_SUBMIT_LABEL }),
      ).toBeEnabled();
      expect(screen.queryByText("Root Cause Analysis")).not.toBeInTheDocument();
    },
  );

  // DA-16
  it("HTTP 400 always displays safe error description message and suppresses arbitrary detail", async () => {
    const user = userEvent.setup();
    renderAuthenticatedDebugAssistant();

    enqueueJsonResponse({ detail: "Synthetic SQL trace leak" }, 400);
    await fillAndSubmitError(user, "Crash on 400");

    expect(
      await screen.findByText(
        "Telemetry Fault: Error description is required.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/SQL trace leak/i)).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: IDLE_SUBMIT_LABEL }),
    ).toBeEnabled();
  });

  // DA-17
  it("HTTP 502 always displays safe debug generation failure message", async () => {
    const user = userEvent.setup();
    renderAuthenticatedDebugAssistant();

    enqueueJsonResponse({ detail: "Raw Groq JSON parse stack" }, 502);
    await fillAndSubmitError(user, "Crash on 502");

    expect(
      await screen.findByText(
        "Telemetry Fault: Unable to generate a valid debug analysis. Please try again.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Groq JSON/i)).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: IDLE_SUBMIT_LABEL }),
    ).toBeEnabled();
  });

  // DA-18
  it("HTTP 500 always displays safe debug service unavailable message", async () => {
    const user = userEvent.setup();
    renderAuthenticatedDebugAssistant();

    enqueueJsonResponse({ detail: "Internal server exception xyz" }, 500);
    await fillAndSubmitError(user, "Crash on 500");

    expect(
      await screen.findByText(
        "Telemetry Fault: Debug analysis service temporarily unavailable.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/exception xyz/i)).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: IDLE_SUBMIT_LABEL }),
    ).toBeEnabled();
  });

  // DA-19
  it.each([403, 404, 422, 429, 504])(
    "HTTP %i falls back to generic diagnostic failure without exposing body",
    async (statusCode) => {
      const user = userEvent.setup();
      renderAuthenticatedDebugAssistant();

      enqueueJsonResponse(
        { detail: `Raw detail for status ${statusCode}` },
        statusCode,
      );
      await fillAndSubmitError(user, `Crash on ${statusCode}`);

      expect(
        await screen.findByText(
          "Telemetry Fault: Telemetry validation diagnostic failure.",
        ),
      ).toBeInTheDocument();
      expect(screen.queryByText(/Raw detail for/i)).not.toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: IDLE_SUBMIT_LABEL }),
      ).toBeEnabled();
      expect(screen.queryByText("Root Cause Analysis")).not.toBeInTheDocument();
    },
  );

  // Unsafe HTTP error bodies matrix (Step 11)
  it.each([
    {
      label: "null JSON body on 401",
      setupResponse: () => enqueueJsonResponse(null, 401),
      expectedError:
        "Telemetry Fault: Your session has expired or is invalid. Please sign in again.",
    },
    {
      label: "empty object on 401",
      setupResponse: () => enqueueJsonResponse({}, 401),
      expectedError:
        "Telemetry Fault: Your session has expired or is invalid. Please sign in again.",
    },
    {
      label: "non-string detail array on 422",
      setupResponse: () =>
        enqueueJsonResponse({ detail: [{ msg: "field required" }] }, 422),
      expectedError:
        "Telemetry Fault: Telemetry validation diagnostic failure.",
    },
    {
      label: "empty detail string on 401",
      setupResponse: () => enqueueJsonResponse({ detail: "" }, 401),
      expectedError:
        "Telemetry Fault: Your session has expired or is invalid. Please sign in again.",
    },
    {
      label: "whitespace-only detail on 503",
      setupResponse: () => enqueueJsonResponse({ detail: "   " }, 503),
      expectedError:
        "Telemetry Fault: Telemetry validation diagnostic failure.",
    },
    {
      label: "synthetic stack trace on 500",
      setupResponse: () =>
        enqueueJsonResponse(
          { detail: "Traceback (most recent call last): RuntimeError" },
          500,
        ),
      expectedError:
        "Telemetry Fault: Debug analysis service temporarily unavailable.",
    },
    {
      label: "HTML gateway error page on 502",
      setupResponse: () =>
        enqueueTextResponse("<html><body>Bad Gateway</body></html>", 502),
      expectedError:
        "Telemetry Fault: Unable to generate a valid debug analysis. Please try again.",
    },
    {
      label: "invalid JSON body on 500",
      setupResponse: () =>
        enqueueTextResponse("{not-valid-json", 500, "application/json"),
      expectedError:
        "Telemetry Fault: Debug analysis service temporarily unavailable.",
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
        "Telemetry Fault: Your session has expired or is invalid. Please sign in again.",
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
        "Telemetry Fault: Unable to generate a valid debug analysis. Please try again.",
    },
  ])(
    "safely handles unsafe HTTP error body: $label",
    async ({ setupResponse, expectedError }) => {
      const user = userEvent.setup();
      renderAuthenticatedDebugAssistant();

      setupResponse();
      await fillAndSubmitError(user, "Trigger unsafe error body");

      expect(await screen.findByText(expectedError)).toBeInTheDocument();
      expect(screen.queryByText(/Traceback/i)).not.toBeInTheDocument();
      expect(screen.queryByText(/Bad Gateway/i)).not.toBeInTheDocument();
      expect(
        screen.queryByText(/Synthetic parser/i),
      ).not.toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: IDLE_SUBMIT_LABEL }),
      ).toBeEnabled();
      expect(screen.queryByText("Root Cause Analysis")).not.toBeInTheDocument();
    },
  );

  // DA-20
  it("renders exact safe fallback without leaking network exception text and allows manual retry", async () => {
    const user = userEvent.setup();
    renderAuthenticatedDebugAssistant();

    enqueueFetchRejection(
      new Error("Simulated internal socket failure https://internal.invalid"),
    );
    await fillAndSubmitError(user, "Network drop error");

    expect(
      await screen.findByText(
        "Telemetry Fault: Telemetry validation diagnostic failure.",
      ),
    ).toBeInTheDocument();
    expect(
      screen.queryByText(/Simulated internal socket failure/i),
    ).not.toBeInTheDocument();
    expect(screen.queryByText(/internal\.invalid/i)).not.toBeInTheDocument();
    expect(screen.queryByText("Root Cause Analysis")).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: IDLE_SUBMIT_LABEL }),
    ).toBeEnabled();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Retry clears previous error and succeeds cleanly without extra fetches
    enqueueJsonResponse(createValidDebugPayload());
    await user.click(screen.getByRole("button", { name: IDLE_SUBMIT_LABEL }));

    expect(await screen.findByText("Root Cause Analysis")).toBeInTheDocument();
    expect(screen.queryByText(/Telemetry Fault:/)).not.toBeInTheDocument();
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
        "Failed to fetch https://upstream.internal.test/v1/debug?trace=1",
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
      renderAuthenticatedDebugAssistant();

      enqueueFetchRejection(rejectionValue);
      await fillAndSubmitError(user, "Unexpected fetch rejection case");

      expect(
        await screen.findByText(
          "Telemetry Fault: Telemetry validation diagnostic failure.",
        ),
      ).toBeInTheDocument();
      if (leakPattern) {
        expect(screen.queryByText(leakPattern)).not.toBeInTheDocument();
      }
      expect(screen.queryByText("Root Cause Analysis")).not.toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: IDLE_SUBMIT_LABEL }),
      ).toBeEnabled();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(mockSignOut).not.toHaveBeenCalled();
      expect(screen.getByTestId("current-path").textContent).toBe(
        UNAUTHORIZED_ROUTE_PATH,
      );
    },
  );

  // Recovery after null fetch rejection (Step 11)
  it("recovers cleanly from a null fetch rejection on subsequent manual retry", async () => {
    const user = userEvent.setup();
    renderAuthenticatedDebugAssistant();

    enqueueFetchRejection(null);
    await fillAndSubmitError(user, "Null rejection recovery");

    expect(
      await screen.findByText(
        "Telemetry Fault: Telemetry validation diagnostic failure.",
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: IDLE_SUBMIT_LABEL }),
    ).toBeEnabled();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    enqueueJsonResponse(createValidDebugPayload());
    await user.click(screen.getByRole("button", { name: IDLE_SUBMIT_LABEL }));

    expect(await screen.findByText("Root Cause Analysis")).toBeInTheDocument();
    expect(screen.queryByText(/Telemetry Fault:/)).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: IDLE_SUBMIT_LABEL }),
    ).toBeEnabled();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  // DA-21
  it("cleans up auth listener, blocks post-unmount fetch, and aborts active fetch cleanly on unmount", async () => {
    const consoleErrorSpy = vi.spyOn(console, "error");
    const user = userEvent.setup();

    // Case A: unmount while getIdToken() is pending -> zero post-unmount fetch dispatch
    const tokenDeferred = createDeferred("late-token-after-unmount");
    const unauthMount = renderAuthenticatedDebugAssistant({
      getIdToken: vi.fn(() => tokenDeferred.promise),
    });
    await fillAndSubmitError(user, "Pending auth unmount");
    expect(fetchMock).not.toHaveBeenCalled();

    unauthMount.unmount();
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
      new Response(JSON.stringify(createValidDebugPayload()), { status: 200 }),
    );
    const secondUser = createSyntheticUser({ uid: "uid-da21-b" });
    initialObserverUser = secondUser;
    auth.currentUser = secondUser;
    const secondMount = renderDebugAssistant();

    const caseBDeferredSpy = enqueueDeferredFetch(fetchDeferred);
    await fillAndSubmitError(user, "Pending fetch unmount");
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
        new Response(JSON.stringify(createValidDebugPayload()), {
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

      const okJsonDeferred = createDeferred(createValidDebugPayload());
      const firstMount = renderAuthenticatedDebugAssistant();
      enqueueResponseDouble({
        ok: true,
        status: 200,
        json: () => okJsonDeferred.promise,
      });

      await fillAndSubmitError(user, "Unmount during 200 parse");
      firstMount.unmount();

      await act(async () => {
        okJsonDeferred.resolve(
          createValidDebugPayload({ rootCause: "Late stale parsed result" }),
        );
        await okJsonDeferred.promise;
      });
      expect(
        screen.queryByText("Late stale parsed result"),
      ).not.toBeInTheDocument();

      const errJsonDeferred = createDeferred({ detail: "late error detail" });
      const secondUser = createSyntheticUser({ uid: "uid-parse-unmount-2" });
      initialObserverUser = secondUser;
      auth.currentUser = secondUser;
      const secondMount = renderDebugAssistant();
      enqueueResponseDouble({
        ok: false,
        status: 500,
        json: () => errJsonDeferred.promise,
      });

      await fillAndSubmitError(user, "Unmount during error parse");
      secondMount.unmount();

      await act(async () => {
        errJsonDeferred.reject(new SyntaxError("late parse failure"));
        try {
          await errJsonDeferred.promise;
        } catch {
          // Settled after unmount
        }
      });

      expect(screen.queryByText(/Telemetry Fault:/)).not.toBeInTheDocument();
      expect(consoleErrorSpy).not.toHaveBeenCalled();
    });

    it("silently discards intentional AbortError on cancellation while preserving safe error on genuine AbortError failure", async () => {
      const user = userEvent.setup();
      renderAuthenticatedDebugAssistant();

      // Genuine external AbortError when not intentionally cancelled shows safe fallback
      enqueueFetchRejection(
        new DOMException("Genuine transport abort", "AbortError"),
      );
      await fillAndSubmitError(user, "Genuine abort failure");
      expect(
        await screen.findByText(
          "Telemetry Fault: Telemetry validation diagnostic failure.",
        ),
      ).toBeInTheDocument();

      // Intentional cancellation when switching A -> B rejects with AbortError -> no error displayed
      enqueueFetchHandler((_url, init) => {
        return new Promise((_resolve, reject) => {
          init.signal.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      });

      await fillAndSubmitError(user, "Cancelled request");
      const userB = createSyntheticUser({ uid: "uid-da-abort-b" });
      await act(async () => {
        emitAuthUser(userB);
        await Promise.resolve();
      });

      expect(screen.queryByText(/Telemetry Fault:/)).not.toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: IDLE_SUBMIT_LABEL }),
      ).toBeEnabled();
    });

    it("preserves active request and displayed result across same-UID profile updates", async () => {
      const user = userEvent.setup();
      const fetchDeferred = createDeferred(
        new Response(JSON.stringify(createValidDebugPayload()), { status: 200 }),
      );
      const { syntheticUser } = renderAuthenticatedDebugAssistant({
        uid: "uid-same-profile",
        displayName: "Ada Old",
      });

      enqueueDeferredFetch(fetchDeferred);
      await fillAndSubmitError(user, "Profile update while pending");

      const [, reqOptions] = fetchMock.mock.calls[0];
      expect(reqOptions.signal.aborted).toBe(false);

      // Same UID with updated profile metadata must NOT abort or invalidate active request
      emitAuthUser({
        ...syntheticUser,
        displayName: "Ada Updated",
        photoURL: "https://cdn.example.test/ada-new.jpg",
      });

      expect(reqOptions.signal.aborted).toBe(false);
      expect(
        screen.getByRole("button", { name: LOADING_SUBMIT_LABEL }),
      ).toBeDisabled();

      await act(async () => {
        fetchDeferred.resolve(
          new Response(
            JSON.stringify(
              createValidDebugPayload({
                rootCause: "Completed across same-UID update.",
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

      // Same-UID update after settlement must preserve displayed result
      emitAuthUser({
        ...syntheticUser,
        displayName: "Ada Final",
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
          uid: "uid-trans-a",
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
              uid: `uid-trans-other-${stepCounter}`,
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
              uid: `uid-trans-mid-${stepCounter}`,
              displayName: "Bob Mid",
            }),
          );
          emitAuthUser(currentUser);
          return currentUser;
        };

        initialObserverUser = userA;
        auth.currentUser = userA;
        renderDebugAssistant();

        // First complete a request so User A has displayed sensitive output, then transition clears it
        enqueueJsonResponse(
          createValidDebugPayload({ rootCause: `Sensitive result ${label}` }),
        );
        await fillAndSubmitError(user, "First request");
        expect(
          await screen.findByText(`Sensitive result ${label}`),
        ).toBeInTheDocument();

        let activeUser = triggerTransition(userA);
        expect(
          screen.queryByText(`Sensitive result ${label}`),
        ).not.toBeInTheDocument();

        // Ensure signed-in user for pending token test
        if (!activeUser) {
          activeUser = userA;
          emitAuthUser(userA);
        }

        // Start request whose token acquisition is pending, then transition
        const staleTokenDeferred = createDeferred("stale-token-unused");
        activeUser.getIdToken = vi
          .fn()
          .mockImplementationOnce(() => staleTokenDeferred.promise);

        await fillAndSubmitError(user, "Pending token before transition");
        expect(fetchMock).toHaveBeenCalledTimes(1);

        activeUser = triggerTransition(activeUser);

        await act(async () => {
          staleTokenDeferred.resolve("late-invalidated-token");
          await staleTokenDeferred.promise;
        });
        // Stale token acquisition MUST NOT dispatch a second fetch
        expect(fetchMock).toHaveBeenCalledTimes(1);

        // Now test pending fetch that ignores AbortSignal
        if (!activeUser) {
          activeUser = userA;
          emitAuthUser(userA);
        }
        activeUser.getIdToken = vi.fn().mockResolvedValue("fresh-token-1");

        const ignoredAbortFetch = createDeferred(
          new Response(JSON.stringify(createValidDebugPayload()), { status: 200 }),
        );
        enqueueDeferredFetch(ignoredAbortFetch);
        await fillAndSubmitError(user, "Pending fetch ignoring abort");
        expect(fetchMock).toHaveBeenCalledTimes(2);
        const [, pendingReqOptions] = fetchMock.mock.calls[1];
        expect(pendingReqOptions.signal.aborted).toBe(false);

        triggerTransition(activeUser);
        expect(pendingReqOptions.signal.aborted).toBe(true);
        expect(
          screen.getByRole("button", { name: IDLE_SUBMIT_LABEL }),
        ).toBeEnabled();

        // Resolving the old non-aborting fetch MUST NOT render old result into the new session
        await act(async () => {
          ignoredAbortFetch.resolve(
            new Response(
              JSON.stringify(
                createValidDebugPayload({ rootCause: `Stale leak ${label}` }),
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
        expect(screen.queryByText(/Telemetry Fault:/)).not.toBeInTheDocument();
      },
    );

    it.each([
      {
        label: "A -> B",
        transitionToSecond: () =>
          createSyntheticUser({ uid: "uid-conc-b", displayName: "Bob Conc" }),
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
            createSyntheticUser({ uid: "uid-conc-mid", displayName: "Mid" }),
          );
          return userA;
        },
      },
    ])(
      "allows new session to submit while old request ignores abort and prevents old finally from releasing new lock ($label)",
      async ({ label, transitionToSecond }) => {
        const user = userEvent.setup();
        const userA = createSyntheticUser({
          uid: "uid-conc-a",
          displayName: "Alice Conc",
        });
        initialObserverUser = userA;
        auth.currentUser = userA;
        renderDebugAssistant();

        const oldFetchDeferred = createDeferred(
          new Response(JSON.stringify(createValidDebugPayload()), { status: 200 }),
        );
        enqueueDeferredFetch(oldFetchDeferred);

        await fillAndSubmitError(user, `Old session request ${label}`);
        expect(fetchMock).toHaveBeenCalledTimes(1);

        const nextUser = transitionToSecond(userA);
        emitAuthUser(nextUser);

        // New session can submit IMMEDIATELY while old request remains pending
        const newFetchDeferred = createDeferred(
          new Response(JSON.stringify(createValidDebugPayload()), { status: 200 }),
        );
        nextUser.getIdToken = vi.fn().mockResolvedValue("new-session-token");
        enqueueDeferredFetch(newFetchDeferred);

        await fillAndSubmitError(user, `New session request ${label}`);
        expect(fetchMock).toHaveBeenCalledTimes(2);
        const loadingBtn = screen.getByRole("button", {
          name: LOADING_SUBMIT_LABEL,
        });
        expect(loadingBtn).toBeDisabled();

        // Settle OLD request with rejection while NEW request is still pending
        await act(async () => {
          oldFetchDeferred.reject(new Error("old session exploded"));
          try {
            await oldFetchDeferred.promise;
          } catch {
            // Ignored as stale
          }
        });

        // Old finally MUST NOT clear new request's loading UI or lock, nor show error
        expect(
          screen.getByRole("button", { name: LOADING_SUBMIT_LABEL }),
        ).toBeDisabled();
        expect(screen.queryByText(/Telemetry Fault:/)).not.toBeInTheDocument();

        const form = loadingBtn.closest("form");
        act(() => {
          fireEvent.submit(form);
        });
        expect(fetchMock).toHaveBeenCalledTimes(2);

        // New request resolves cleanly
        await act(async () => {
          newFetchDeferred.resolve(
            new Response(
              JSON.stringify(
                createValidDebugPayload({
                  rootCause: `New session winner ${label}`,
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

      // Part 1: delayed initial auth observer callback matching current user preserves request
      let delayedObserver = null;
      const delayedUnsub = vi.fn();
      mockOnAuthStateChanged.mockImplementationOnce((_authObj, cb) => {
        delayedObserver = cb;
        return delayedUnsub;
      });
      const initialUser = createSyntheticUser({ uid: "uid-delayed-init" });
      auth.currentUser = initialUser;
      const firstMount = renderDebugAssistant();

      const fetchDeferred = createDeferred(
        new Response(JSON.stringify(createValidDebugPayload()), { status: 200 }),
      );
      enqueueDeferredFetch(fetchDeferred);
      await fillAndSubmitError(user, "Before initial observer fires");
      const [, reqOpts] = fetchMock.mock.calls[0];

      // Initial observer fires for the same user -> must NOT cancel in-flight request
      act(() => {
        delayedObserver(initialUser);
      });
      expect(reqOpts.signal.aborted).toBe(false);

      await act(async () => {
        fetchDeferred.resolve(
          new Response(
            JSON.stringify(
              createValidDebugPayload({ rootCause: "Delayed observer safe." }),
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

      // Part 2: React StrictMode double setup/cleanup + unmount cleanup
      const strictUnsubSpies = [];
      mockOnAuthStateChanged.mockImplementation((_authObj, cb) => {
        const unsub = vi.fn();
        strictUnsubSpies.push(unsub);
        cb(initialUser);
        return unsub;
      });

      const strictMount = render(
        <StrictMode>
          <DebugAssistantHarness />
        </StrictMode>,
      );

      enqueueJsonResponse(
        createValidDebugPayload({ rootCause: "StrictMode analysis works." }),
      );
      await fillAndSubmitError(user, "StrictMode request");
      expect(
        await screen.findByText("StrictMode analysis works."),
      ).toBeInTheDocument();

      strictMount.unmount();
      expect(strictUnsubSpies.length).toBeGreaterThanOrEqual(2);
      strictUnsubSpies.forEach((spy) => expect(spy).toHaveBeenCalledTimes(1));
    });

    it("blocks fetch dispatch and stale updates when live auth.currentUser UID drifts during pending token or fetch before observer fires", async () => {
      const user = userEvent.setup();
      const tokenDeferred = createDeferred("stale-drift-token");
      const userA = createSyntheticUser({
        uid: "uid-live-drift-a",
        getIdToken: vi.fn(() => tokenDeferred.promise),
      });
      const userB = createSyntheticUser({ uid: "uid-live-drift-b" });

      initialObserverUser = userA;
      auth.currentUser = userA;
      renderDebugAssistant();

      // Drift live auth.currentUser during pending getIdToken without firing observer
      await fillAndSubmitError(user, "Token drift check");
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

      // Now drift live auth.currentUser during pending fetch without firing observer
      const fetchDeferred = createDeferred(
        new Response(JSON.stringify(createValidDebugPayload()), { status: 200 }),
      );
      userA.getIdToken = vi.fn().mockResolvedValue("token-drift-fetch");
      auth.currentUser = userA;
      enqueueDeferredFetch(fetchDeferred);

      await fillAndSubmitError(user, "Fetch drift check");
      expect(fetchMock).toHaveBeenCalledTimes(1);
      auth.currentUser = userB;

      await act(async () => {
        fetchDeferred.resolve(
          new Response(
            JSON.stringify(
              createValidDebugPayload({ rootCause: "Leaked after UID drift" }),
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
        uid: "uid-obs-a",
        displayName: "Alice Obsolete",
      });
      const userB = createSyntheticUser({
        uid: "uid-obs-b",
        displayName: "Bob Attacker",
      });

      mockOnAuthStateChanged.mockImplementation((_authObj, cb) => {
        recordedCallbacks.push(cb);
        cb(userA);
        return vi.fn();
      });

      initialObserverUser = userA;
      auth.currentUser = userA;
      const mount1 = renderDebugAssistant();
      mount1.unmount();

      const obsoleteCallback = recordedCallbacks[0];
      expect(typeof obsoleteCallback).toBe("function");

      // Invoke obsolete callback after unmount -> must remain inert
      act(() => {
        obsoleteCallback(userB);
      });

      // StrictMode remount scenario: cleanup obsoletes earlier callback
      const mount2 = render(
        <StrictMode>
          <DebugAssistantHarness />
        </StrictMode>,
      );

      enqueueJsonResponse(
        createValidDebugPayload({ rootCause: "Active mount result." }),
      );
      await fillAndSubmitError(user, "Verify active mount");
      expect(
        await screen.findByText("Active mount result."),
      ).toBeInTheDocument();

      // Call earlier unsubscribed StrictMode callback with different user/null
      const earlierStrictCb = recordedCallbacks[1];
      act(() => {
        earlierStrictCb(userB);
        earlierStrictCb(null);
      });

      // Active mount result and user remain intact
      expect(screen.getByText("Active mount result.")).toBeInTheDocument();
      mount2.unmount();
    });

    it("clears prior pre-observer result and cancels active requests when delayed initial observer delivers mismatched UID or null", async () => {
      const user = userEvent.setup();
      let delayedCb = null;
      mockOnAuthStateChanged.mockImplementationOnce((_authObj, cb) => {
        delayedCb = cb;
        return vi.fn();
      });

      const userA = createSyntheticUser({ uid: "uid-preobs-a" });
      const userB = createSyntheticUser({ uid: "uid-preobs-b" });
      auth.currentUser = userA;
      const firstMount = renderDebugAssistant();

      enqueueJsonResponse(
        createValidDebugPayload({ rootCause: "Pre-observer User A result." }),
      );
      await fillAndSubmitError(user, "Completed before initial observer");
      expect(
        await screen.findByText("Pre-observer User A result."),
      ).toBeInTheDocument();

      // Delayed initial observer arrives with mismatched UID -> must clear pre-observer result
      act(() => {
        auth.currentUser = userB;
        delayedCb(userB);
      });
      expect(
        screen.queryByText("Pre-observer User A result."),
      ).not.toBeInTheDocument();
      firstMount.unmount();

      // Verify delayed initial observer delivering null also cancels an active pre-observer request
      let secondDelayedCb = null;
      mockOnAuthStateChanged.mockImplementationOnce((_authObj, cb) => {
        secondDelayedCb = cb;
        return vi.fn();
      });
      auth.currentUser = userA;
      renderDebugAssistant();
      const pendingFetch = createDeferred(
        new Response(JSON.stringify(createValidDebugPayload()), { status: 200 }),
      );
      enqueueDeferredFetch(pendingFetch);

      await fillAndSubmitError(user, "Pending before delayed null");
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
      const { unmount } = renderDebugAssistant();

      await fillAndSubmitError(user, "Missing UID submission");
      expect(screen.getByRole("alert")).toHaveTextContent(
        "Telemetry Fault: Authentication required. Please sign in to use this tool.",
      );
      expect(noUidUser.getIdToken).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
      unmount();

      // Two distinct UIDs sharing the exact same email must still isolate requests
      const userA = createSyntheticUser({
        uid: "uid-shared-email-1",
        email: "shared@example.test",
      });
      const userB = createSyntheticUser({
        uid: "uid-shared-email-2",
        email: "shared@example.test",
      });
      initialObserverUser = userA;
      auth.currentUser = userA;
      renderDebugAssistant();

      const fetchDeferred = createDeferred(
        new Response(JSON.stringify(createValidDebugPayload()), { status: 200 }),
      );
      enqueueDeferredFetch(fetchDeferred);
      await fillAndSubmitError(user, "Shared email UID isolation");
      const signalA = fetchMock.mock.calls[0][1].signal;
      expect(signalA.aborted).toBe(false);

      emitAuthUser(userB);
      expect(signalA.aborted).toBe(true);

      await act(async () => {
        fetchDeferred.resolve(
          new Response(
            JSON.stringify(
              createValidDebugPayload({
                rootCause: "Shared email stale leak.",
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

  // DA-22
  it.each([
    {
      label: "null payload",
      setupResponse: () => enqueueJsonResponse(null, 200),
      expectedError: "Telemetry Fault: Telemetry validation diagnostic failure.",
    },
    {
      label: "array payload",
      setupResponse: () => enqueueJsonResponse(["unexpected"], 200),
      expectedError: "Telemetry Fault: Telemetry validation diagnostic failure.",
    },
    {
      label: "string payload",
      setupResponse: () => enqueueJsonResponse("unexpected-string", 200),
      expectedError: "Telemetry Fault: Telemetry validation diagnostic failure.",
    },
    {
      label: "number payload",
      setupResponse: () => enqueueJsonResponse(42, 200),
      expectedError: "Telemetry Fault: Telemetry validation diagnostic failure.",
    },
    {
      label: "invalid JSON HTTP 200 body",
      setupResponse: () =>
        enqueueTextResponse("not json", 200, "application/json"),
      expectedError: "Telemetry Fault: Telemetry validation diagnostic failure.",
    },
    {
      label: "rejected response.json() with null on HTTP 200",
      setupResponse: () =>
        enqueueResponseDouble({
          ok: true,
          status: 200,
          json: () => Promise.reject(null),
        }),
      expectedError: "Telemetry Fault: Telemetry validation diagnostic failure.",
    },
    {
      label: "empty object payload",
      setupResponse: () => enqueueJsonResponse({}, 200),
      expectedError:
        "Telemetry Fault: Unable to generate a valid debug analysis. Please try again.",
    },
  ])(
    "rejects invalid top-level HTTP 200 body: $label",
    async ({ setupResponse, expectedError }) => {
      const user = userEvent.setup();
      renderAuthenticatedDebugAssistant();

      setupResponse();
      await fillAndSubmitError(user, "Check malformed top-level 200");

      expect(await screen.findByText(expectedError)).toBeInTheDocument();
      expect(screen.queryByText("Root Cause Analysis")).not.toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: IDLE_SUBMIT_LABEL }),
      ).toBeEnabled();
    },
  );

  // DA-23
  it.each([
    "Unable to analyze error context due to formatting mismatch.",
    "  Unable to analyze error context due to formatting mismatch.  ",
  ])(
    "rejects legacy rootCause sentinel marker (%s)",
    async (sentinelRootCause) => {
      const user = userEvent.setup();
      renderAuthenticatedDebugAssistant();

      enqueueJsonResponse(
        createValidDebugPayload({ rootCause: sentinelRootCause }),
        200,
      );
      await fillAndSubmitError(user, "Legacy marker crash");

      expect(
        await screen.findByText(
          "Telemetry Fault: Unable to generate a valid debug analysis. Please try again.",
        ),
      ).toBeInTheDocument();
      expect(screen.queryByText("Root Cause Analysis")).not.toBeInTheDocument();
    },
  );

  // DA-24
  it.each([
    {
      label: "missing confidence",
      setupResponse: () => {
        const payload = createValidDebugPayload();
        delete payload.confidence;
        enqueueJsonResponse(payload, 200);
      },
    },
    {
      label: "null confidence",
      setupResponse: () =>
        enqueueJsonResponse(createValidDebugPayload({ confidence: null }), 200),
    },
    {
      label: "negative confidence",
      setupResponse: () =>
        enqueueJsonResponse(createValidDebugPayload({ confidence: -1 }), 200),
    },
    {
      label: "confidence above 100",
      setupResponse: () =>
        enqueueJsonResponse(createValidDebugPayload({ confidence: 101 }), 200),
    },
    {
      label: "boolean confidence",
      setupResponse: () =>
        enqueueJsonResponse(createValidDebugPayload({ confidence: true }), 200),
    },
    {
      label: "numeric string confidence",
      setupResponse: () =>
        enqueueJsonResponse(createValidDebugPayload({ confidence: "95" }), 200),
    },
    {
      label: "synthetic parser-output NaN confidence (non-JSON double)",
      setupResponse: () =>
        enqueueResponseDouble({
          ok: true,
          status: 200,
          json: async () =>
            createValidDebugPayload({ confidence: Number.NaN }),
        }),
    },
    {
      label: "synthetic parser-output Infinity confidence (non-JSON double)",
      setupResponse: () =>
        enqueueResponseDouble({
          ok: true,
          status: 200,
          json: async () =>
            createValidDebugPayload({ confidence: Number.POSITIVE_INFINITY }),
        }),
    },
  ])(
    "rejects invalid confidence in HTTP 200 payload: $label",
    async ({ setupResponse }) => {
      const user = userEvent.setup();
      renderAuthenticatedDebugAssistant();

      setupResponse();
      await fillAndSubmitError(user, "Bad confidence payload");

      expect(
        await screen.findByText(
          "Telemetry Fault: Unable to generate a valid debug analysis. Please try again.",
        ),
      ).toBeInTheDocument();
      expect(screen.queryByText("Root Cause Analysis")).not.toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: IDLE_SUBMIT_LABEL }),
      ).toBeEnabled();
    },
  );

  // DA-25
  it.each([
    {
      label: "missing rootCause",
      patch: (p) => {
        delete p.rootCause;
      },
    },
    {
      label: "non-string rootCause",
      patch: (p) => {
        p.rootCause = 123;
      },
    },
    {
      label: "empty rootCause",
      patch: (p) => {
        p.rootCause = "";
      },
    },
    {
      label: "whitespace-only rootCause",
      patch: (p) => {
        p.rootCause = "   \t  ";
      },
    },
    {
      label: "missing fixedCode",
      patch: (p) => {
        delete p.fixedCode;
      },
    },
    {
      label: "non-string fixedCode",
      patch: (p) => {
        p.fixedCode = null;
      },
    },
  ])(
    "rejects invalid rootCause or fixedCode: $label",
    async ({ patch }) => {
      const user = userEvent.setup();
      renderAuthenticatedDebugAssistant();

      const payload = createValidDebugPayload();
      patch(payload);
      enqueueJsonResponse(payload, 200);
      await fillAndSubmitError(user, "Bad string fields");

      expect(
        await screen.findByText(
          "Telemetry Fault: Unable to generate a valid debug analysis. Please try again.",
        ),
      ).toBeInTheDocument();
      expect(screen.queryByText("Root Cause Analysis")).not.toBeInTheDocument();
    },
  );

  // DA-26
  it.each([
    {
      label: "missing technicalExplanation",
      patch: (p) => {
        delete p.technicalExplanation;
      },
    },
    {
      label: "non-array technicalExplanation",
      patch: (p) => {
        p.technicalExplanation = "single note";
      },
    },
    {
      label: "technicalExplanation with non-string item",
      patch: (p) => {
        p.technicalExplanation = ["valid", 42];
      },
    },
    {
      label: "missing prevention",
      patch: (p) => {
        delete p.prevention;
      },
    },
    {
      label: "non-array prevention",
      patch: (p) => {
        p.prevention = { step: "avoid nulls" };
      },
    },
    {
      label: "prevention with non-string item",
      patch: (p) => {
        p.prevention = ["valid", null];
      },
    },
  ])(
    "rejects invalid explanation or prevention array: $label",
    async ({ patch }) => {
      const user = userEvent.setup();
      renderAuthenticatedDebugAssistant();

      const payload = createValidDebugPayload();
      patch(payload);
      enqueueJsonResponse(payload, 200);
      await fillAndSubmitError(user, "Bad array fields");

      expect(
        await screen.findByText(
          "Telemetry Fault: Unable to generate a valid debug analysis. Please try again.",
        ),
      ).toBeInTheDocument();
      expect(screen.queryByText("Root Cause Analysis")).not.toBeInTheDocument();
    },
  );

  // DA-27
  it("accepts minimal valid schema with extra fields and clears prior stale result on subsequent malformed 200", async () => {
    const user = userEvent.setup();
    renderAuthenticatedDebugAssistant();

    enqueueJsonResponse({
      confidence: 100,
      rootCause: "Synthetic boundary 100 root cause",
      technicalExplanation: [],
      prevention: [],
      fixedCode: "",
      extraTelemetryMeta: { model: "synthetic", durationMs: 12 },
    });
    await fillAndSubmitError(user, "Valid minimal payload");

    expect(await screen.findByText("CONFIDENCE: 100%")).toBeInTheDocument();
    expect(
      screen.getByText("Synthetic boundary 100 root cause"),
    ).toBeInTheDocument();

    // Next malformed 200 clears stale prior result and allows retry
    enqueueJsonResponse(createValidDebugPayload({ confidence: -5 }), 200);
    await fillAndSubmitError(user, "Corrupt second response");

    expect(
      await screen.findByText(
        "Telemetry Fault: Unable to generate a valid debug analysis. Please try again.",
      ),
    ).toBeInTheDocument();
    expect(
      screen.queryByText("Synthetic boundary 100 root cause"),
    ).not.toBeInTheDocument();
    expect(screen.queryByText("Root Cause Analysis")).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: IDLE_SUBMIT_LABEL }),
    ).toBeEnabled();
  });

  // DA-28
  it("renders default Root Cause tab, switches across all four tabs, and unmounts inactive panels", async () => {
    const user = userEvent.setup();
    renderAuthenticatedDebugAssistant();

    const payload = createValidDebugPayload({
      confidence: 87,
      rootCause: "Synthetic null dereference in worker queue.",
      technicalExplanation: ["Frame 1: worker popped null job", "Frame 2: accessed .id"],
      fixedCode: "if (!job) return null;\nreturn job.id;",
      prevention: ["Check queue invariants", "Enable strictNullChecks"],
    });
    enqueueJsonResponse(payload, 200);

    await fillAndSubmitError(user, "TypeError: Cannot read id");

    // Default Root Cause tab
    expect(await screen.findByText("Root Cause Analysis")).toBeInTheDocument();
    expect(screen.getByText("CONFIDENCE: 87%")).toBeInTheDocument();
    expect(
      screen.getByText("Synthetic null dereference in worker queue."),
    ).toBeInTheDocument();
    expect(
      screen.queryByText("Diagnostic Telemetry Notes"),
    ).not.toBeInTheDocument();
    expect(screen.queryByText("Resolved Code Block")).not.toBeInTheDocument();
    expect(screen.queryByText("Refactoring Guidelines")).not.toBeInTheDocument();

    // Tab 2: Technical Breakdown
    await user.click(
      screen.getByRole("button", { name: "Technical Breakdown" }),
    );
    expect(screen.getByText("Diagnostic Telemetry Notes")).toBeInTheDocument();
    expect(
      screen.getByText("⚡ Frame 1: worker popped null job"),
    ).toBeInTheDocument();
    expect(
      screen.getByText("⚡ Frame 2: accessed .id"),
    ).toBeInTheDocument();
    expect(screen.queryByText("Root Cause Analysis")).not.toBeInTheDocument();

    // Tab 3: Fixed Solution
    await user.click(screen.getByRole("button", { name: "Fixed Solution" }));
    expect(screen.getByText("Resolved Code Block")).toBeInTheDocument();
    const preElement = screen.getByText(/if \(!job\) return null;/);
    expect(preElement.tagName).toBe("PRE");
    expect(preElement.textContent).toBe("if (!job) return null;\nreturn job.id;");
    expect(
      screen.queryByText("Diagnostic Telemetry Notes"),
    ).not.toBeInTheDocument();

    // Tab 4: Prevention Steps
    await user.click(screen.getByRole("button", { name: "Prevention Steps" }));
    expect(screen.getByText("Refactoring Guidelines")).toBeInTheDocument();
    expect(
      screen.getByText("✔ Check queue invariants"),
    ).toBeInTheDocument();
    expect(
      screen.getByText("✔ Enable strictNullChecks"),
    ).toBeInTheDocument();
    expect(screen.queryByText("Resolved Code Block")).not.toBeInTheDocument();
  });

  // DA-29
  it("renders confidence 0%, empty fixedCode fallback notice, and empty arrays without crashing", async () => {
    const user = userEvent.setup();
    renderAuthenticatedDebugAssistant();

    enqueueJsonResponse({
      confidence: 0,
      rootCause: "Minimal 0% root cause diagnosis.",
      technicalExplanation: [],
      fixedCode: "",
      prevention: [],
    });

    await fillAndSubmitError(user, "Low confidence crash");

    expect(await screen.findByText("CONFIDENCE: 0%")).toBeInTheDocument();
    expect(
      screen.getByText("Minimal 0% root cause diagnosis."),
    ).toBeInTheDocument();

    await user.click(
      screen.getByRole("button", { name: "Technical Breakdown" }),
    );
    expect(screen.getByText("Diagnostic Telemetry Notes")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Fixed Solution" }));
    expect(
      screen.getByText(
        "No script replacements required to apply this remediation path.",
      ),
    ).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Prevention Steps" }));
    expect(screen.getByText("Refactoring Guidelines")).toBeInTheDocument();
  });

  // DA-30
  it("recovers cleanly from HTTP, malformed-200, and unauthenticated failures to successful analysis", async () => {
    const user = userEvent.setup();
    renderDebugAssistant();

    // 1. Unauthenticated failure -> sign in -> success
    await fillAndSubmitError(user, "Sequential recovery test");
    expect(
      screen.getByText(
        "Telemetry Fault: Authentication required. Please sign in to use this tool.",
      ),
    ).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();

    emitAuthUser(createSyntheticUser());
    enqueueJsonResponse(createValidDebugPayload({ confidence: 500 }), 200);
    await user.click(screen.getByRole("button", { name: IDLE_SUBMIT_LABEL }));

    // 2. Malformed HTTP 200 failure -> clears on retry
    expect(
      await screen.findByText(
        "Telemetry Fault: Unable to generate a valid debug analysis. Please try again.",
      ),
    ).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // 3. HTTP 500 failure -> retry succeeds
    enqueueJsonResponse({ detail: "Temporary 500" }, 500);
    await user.click(screen.getByRole("button", { name: IDLE_SUBMIT_LABEL }));
    expect(
      await screen.findByText(
        "Telemetry Fault: Debug analysis service temporarily unavailable.",
      ),
    ).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    enqueueJsonResponse(
      createValidDebugPayload({ rootCause: "Recovered on retry 3." }),
      200,
    );
    await user.click(screen.getByRole("button", { name: IDLE_SUBMIT_LABEL }));

    expect(
      await screen.findByText("Recovered on retry 3."),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Telemetry Fault:/)).not.toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  // DA-31
  it("clears prior result at resubmission start, resets active tab to Root Cause on new success, and clears result on failure", async () => {
    const user = userEvent.setup();
    renderAuthenticatedDebugAssistant();

    // First valid result -> switch to Prevention Steps tab
    enqueueJsonResponse(
      createValidDebugPayload({
        confidence: 72,
        rootCause: "First root cause",
        prevention: ["First prevention tip"],
      }),
      200,
    );
    await fillAndSubmitError(user, "First error");
    expect(await screen.findByText("First root cause")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Prevention Steps" }));
    expect(screen.getByText("✔ First prevention tip")).toBeInTheDocument();

    // Second valid request using deferred fetch to verify prior result clears immediately
    const secondFetchDeferred = createDeferred(
      new Response(JSON.stringify(createValidDebugPayload()), { status: 200 }),
    );
    enqueueDeferredFetch(secondFetchDeferred);

    await fillAndSubmitError(user, "Second error");
    expect(screen.queryByText("✔ First prevention tip")).not.toBeInTheDocument();
    expect(screen.queryByText("Refactoring Guidelines")).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: LOADING_SUBMIT_LABEL }),
    ).toBeDisabled();

    await act(async () => {
      secondFetchDeferred.resolve(
        new Response(
          JSON.stringify(
            createValidDebugPayload({
              confidence: 99,
              rootCause: "Second root cause",
              prevention: ["Second prevention tip"],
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

    // Active tab resets to Root Cause with second response content
    expect(await screen.findByText("Root Cause Analysis")).toBeInTheDocument();
    expect(screen.getByText("CONFIDENCE: 99%")).toBeInTheDocument();
    expect(screen.getByText("Second root cause")).toBeInTheDocument();
    expect(screen.queryByText("First root cause")).not.toBeInTheDocument();
    expect(screen.queryByText("✔ First prevention tip")).not.toBeInTheDocument();

    // Subsequent failing request clears Second root cause and shows error
    enqueueJsonResponse({ detail: "Bad gateway on third request" }, 502);
    await fillAndSubmitError(user, "Third error");

    expect(
      await screen.findByText(
        "Telemetry Fault: Unable to generate a valid debug analysis. Please try again.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText("Second root cause")).not.toBeInTheDocument();
    expect(screen.queryByText("Root Cause Analysis")).not.toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  // DA-32
  it("integrates with real CustomUserMenu sign-out inside DebugAssistant and navigates home", async () => {
    const user = userEvent.setup();
    renderAuthenticatedDebugAssistant({ displayName: "Ada Lovelace" });

    const menuTrigger = screen.getByRole("button", { name: /ada/i });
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
    renderAuthenticatedDebugAssistant();

    for (const [status, detail] of [
      [413, "Error description exceeds the maximum allowed length."],
      [429, "Rate limit exceeded. Please wait a moment and try again."],
      [503, "Service is currently busy handling AI requests. Please try again shortly."],
    ]) {
      enqueueJsonResponse({ detail }, status);
      await fillAndSubmitError(user, "Runtime failure context");
      expect(await screen.findByRole("alert")).toHaveTextContent(
        `Telemetry Fault: ${detail}`,
      );
    }
  });
});
