import { StrictMode } from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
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
import NeoShell from "../NeoShell";

const EXPECTED_API_BASE_URL =
  import.meta.env.VITE_API_BASE_URL || "https://stackpilot-oom6.onrender.com";
const EXPECTED_ENDPOINT = `${EXPECTED_API_BASE_URL}/api/neoshell`;
const ROUTE_PATH = "/ai/neoshell";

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

function NeoShellHarness({ initialEntry = ROUTE_PATH, strict = false }) {
  const content = (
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
          path="/ai/code-explain"
          element={<div>Code Explain Destination</div>}
        />
        <Route
          path="/ai/review-resume"
          element={<div>Review Resume Destination</div>}
        />
        <Route path="/ai/neoshell" element={<NeoShell />} />
      </Routes>
    </MemoryRouter>
  );
  return strict ? <StrictMode>{content}</StrictMode> : content;
}

function createSyntheticUser(overrides = {}) {
  return {
    uid: "synthetic-uid-ns-001",
    displayName: "Ken Thompson",
    email: "ken@example.test",
    photoURL: null,
    getIdToken: vi.fn().mockResolvedValue("synthetic-id-token-ns-001"),
    ...overrides,
  };
}

function createValidNeoShellPayload(overrides = {}) {
  return {
    blocked: false,
    refusal_reason: "",
    command: "find . -type f -name '*.log' -mtime +7",
    target_os: "linux",
    shell: "bash",
    explanation: "Finds .log files modified more than 7 days ago.",
    breakdown: [
      "find . — search from current directory",
      "-mtime +7 — modified over 7 days ago",
    ],
    risk_level: "low",
    safety_warnings: [],
    requires_confirmation: false,
    alternatives: ["find . -maxdepth 2 -type f -name '*.log'"],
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
      if (!settled) resolve(fallbackCleanupValue);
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

function renderNeoShell(user = null, { strict = false } = {}) {
  initialObserverUser = user;
  auth.currentUser = user;
  return render(<NeoShellHarness strict={strict} />);
}

function emitAuthUser(nextUser, { syncCurrentUser = true } = {}) {
  if (syncCurrentUser) auth.currentUser = nextUser;
  act(() => {
    authObserverCallback?.(nextUser);
  });
}

describe("NeoShell", () => {
  beforeEach(() => {
    initialDocumentTitle = document.title;
    initialObserverUser = null;
    authObserverCallback = null;
    unsubscribeAuthMock = vi.fn();
    queuedFetchHandlers = [];
    unexpectedSuiteFetchCalls = [];
    pendingDeferred = [];

    mockOnAuthStateChanged.mockImplementation((_authObj, callback) => {
      authObserverCallback = callback;
      callback(initialObserverUser);
      return unsubscribeAuthMock;
    });
    mockSignOut.mockResolvedValue(undefined);

    fetchMock = vi.fn(async (input, init = {}) => {
      const url = typeof input === "string" ? input : String(input);
      const method = String(init?.method || "GET").toUpperCase();
      if (url !== EXPECTED_ENDPOINT || method !== "POST") {
        unexpectedSuiteFetchCalls.push(`${method} ${url}`);
        return Promise.reject(new Error(`Unexpected fetch: ${method} ${url}`));
      }
      if (queuedFetchHandlers.length === 0) {
        unexpectedSuiteFetchCalls.push(`${method} ${url} (empty queue)`);
        return Promise.reject(new Error(`Unqueued fetch: ${method} ${url}`));
      }
      const nextEntry = queuedFetchHandlers.shift();
      return nextEntry.run(input, init);
    });
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(async (context) => {
    const activeDeferreds = pendingDeferred.filter((d) => !d.isSettled());
    if (activeDeferreds.length > 0) {
      await act(async () => {
        for (const d of activeDeferreds) d.safeCleanup();
        await Promise.allSettled(activeDeferreds.map((d) => d.promise));
      });
    }
    document.title = initialDocumentTitle;
    if (unexpectedSuiteFetchCalls.length > 0) {
      throw new Error(`Unexpected fetches: ${unexpectedSuiteFetchCalls.join(", ")}`);
    }
    if (context?.task?.result?.state !== "fail" && queuedFetchHandlers.length > 0) {
      throw new Error(`Unconsumed fetch handlers: ${queuedFetchHandlers.length}`);
    }
  });

  it("renders initial UI, heuristic safety disclaimer, OS/shell controls, and updates shells on OS change", async () => {
    const user = userEvent.setup();
    renderNeoShell(null);

    expect(document.title).toBe("StackPilot - Shell Assistant");
    expect(
      screen.getByRole("heading", { level: 1, name: /shell assistant/i }),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/AI-generated commands may contain errors/i),
    ).toBeInTheDocument();

    const osSelect = screen.getByLabelText("Operating System");
    const shellSelect = screen.getByLabelText("Shell");
    expect(osSelect).toHaveValue("linux");
    expect(shellSelect).toHaveValue("auto");

    await user.selectOptions(shellSelect, "bash");
    expect(shellSelect).toHaveValue("bash");

    // Switching OS to windows resets incompatible 'bash' back to 'auto'
    await user.selectOptions(osSelect, "windows");
    expect(shellSelect).toHaveValue("auto");
    const winShellValues = within(shellSelect)
      .getAllByRole("option")
      .map((opt) => opt.getAttribute("value"));
    expect(winShellValues).toEqual(["auto", "powershell"]);

    await user.selectOptions(osSelect, "macos");
    const macShellValues = within(shellSelect)
      .getAllByRole("option")
      .map((opt) => opt.getAttribute("value"));
    expect(macShellValues).toEqual(["auto", "zsh", "bash", "sh"]);
  });

  it.each([
    ["Dashboard", "/ai", "Dashboard Destination"],
    ["Repo Copilot", "/ai/repository-copilot", "Repo CoPilot Destination"],
    ["Debug Assistant", "/ai/debug-assistant", "Debug Assistant Destination"],
    ["Code Explain", "/ai/code-explain", "Code Explain Destination"],
    ["Resume Review", "/ai/review-resume", "Review Resume Destination"],
    ["StackPilot", "/", "Home Destination"],
  ])("navigates to %s -> %s", async (label, expectedPath, destText) => {
    const user = userEvent.setup();
    renderNeoShell(null);
    await user.click(screen.getByText(label));
    expect(screen.getByTestId("current-path")).toHaveTextContent(expectedPath);
    expect(screen.getByText(destText)).toBeInTheDocument();
  });

  it("validates blank task without calling fetch and enforces auth token checks", async () => {
    const user = userEvent.setup();
    const syntheticUser = createSyntheticUser();
    renderNeoShell(syntheticUser);

    const taskInput = screen.getByLabelText("Command task description");
    fireEvent.submit(taskInput.closest("form"));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Command task description is required.",
    );
    expect(fetchMock).not.toHaveBeenCalled();

    // Missing currentUser
    auth.currentUser = null;
    await user.type(taskInput, "list files");
    await user.click(
      screen.getByRole("button", { name: "[ GENERATE COMMAND → ]" }),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Authentication required. Please sign in to use this tool.",
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("submits OS/shell/context payload, enables copy for low-risk commands, and handles clipboard", async () => {
    const user = userEvent.setup();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    const syntheticUser = createSyntheticUser();
    renderNeoShell(syntheticUser);
    enqueueJsonResponse(
      createValidNeoShellPayload({
        target_os: "windows",
        shell: "powershell",
        command: "Get-ChildItem -Filter *.log",
      }),
    );

    await user.selectOptions(
      screen.getByLabelText("Operating System"),
      "windows",
    );
    await user.selectOptions(
      screen.getByLabelText("Shell"),
      "powershell",
    );
    await user.type(
      screen.getByLabelText("Command task description"),
      "find log files",
    );
    await user.type(
      screen.getByLabelText("Environment context (optional)"),
      "PowerShell 5.1",
    );
    await user.click(
      screen.getByRole("button", { name: "[ GENERATE COMMAND → ]" }),
    );

    expect(
      await screen.findByText("Get-ChildItem -Filter *.log"),
    ).toBeInTheDocument();
    const reqBody = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(reqBody).toEqual({
      task: "find log files",
      target_os: "windows",
      shell: "powershell",
      context: "PowerShell 5.1",
      id_token: "synthetic-id-token-ns-001",
    });

    const copyBtn = screen.getByRole("button", { name: "Copy command" });
    expect(copyBtn).toBeEnabled();
    await user.click(copyBtn);
    expect(writeText).toHaveBeenCalledWith("Get-ChildItem -Filter *.log");
    expect(await screen.findByText("Copied!")).toBeInTheDocument();
  });

  it("gates copy on explicit acknowledgement for high-risk commands", async () => {
    const user = userEvent.setup();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    renderNeoShell(createSyntheticUser());
    enqueueJsonResponse(
      createValidNeoShellPayload({
        command: "rm -rf ./dist",
        risk_level: "high",
        requires_confirmation: true,
        safety_warnings: ["Recursive forced deletion permanently deletes files."],
        alternatives: ["rm -ri ./dist"],
      }),
    );

    await user.type(
      screen.getByLabelText("Command task description"),
      "delete dist folder",
    );
    await user.click(
      screen.getByRole("button", { name: "[ GENERATE COMMAND → ]" }),
    );

    expect(await screen.findByText("HIGH RISK")).toBeInTheDocument();
    const copyBtn = screen.getByRole("button", { name: "Copy command" });
    expect(copyBtn).toBeDisabled();

    // Alternative copy button must also be disabled until acknowledged
    await user.click(screen.getByRole("button", { name: "Alternative Commands" }));
    expect(screen.getByRole("button", { name: "Copy" })).toBeDisabled();

    // Acknowledge risk -> Copy unlocks
    const ackCheckbox = screen.getByRole("checkbox");
    await user.click(ackCheckbox);
    expect(copyBtn).toBeEnabled();
    expect(screen.getByRole("button", { name: "Copy" })).toBeEnabled();

    await user.click(copyBtn);
    expect(writeText).toHaveBeenCalledWith("rm -rf ./dist");
  });

  it("renders structured refusal for blocked commands and never enables copy", async () => {
    const user = userEvent.setup();
    renderNeoShell(createSyntheticUser());
    enqueueJsonResponse({
      blocked: true,
      refusal_reason: "Blocked: destructive root filesystem deletion.",
      command: "",
      target_os: "linux",
      shell: "bash",
      explanation: "This request was blocked due to critical risk.",
      breakdown: [],
      risk_level: "critical",
      safety_warnings: ["Blocked: root deletion."],
      requires_confirmation: true,
      alternatives: [],
    });

    await user.type(
      screen.getByLabelText("Command task description"),
      "wipe root filesystem",
    );
    await user.click(
      screen.getByRole("button", { name: "[ GENERATE COMMAND → ]" }),
    );

    expect(
      await screen.findByText("CRITICAL RISK — BLOCKED"),
    ).toBeInTheDocument();
    expect(
      screen.getByText("Blocked: destructive root filesystem deletion."),
    ).toBeInTheDocument();

    const disabledCopy = screen.getByRole("button", {
      name: "Copy command disabled",
    });
    expect(disabledCopy).toBeDisabled();
  });

  it("rejects malformed 200 payloads and maps 400/401/413/429/502/503 safely", async () => {
    const user = userEvent.setup();
    renderNeoShell(createSyntheticUser());

    await user.type(screen.getByLabelText("Command task description"), "pwd");

    // Malformed 200 payload (blocked=true with non-empty command)
    enqueueJsonResponse({
      blocked: true,
      refusal_reason: "blocked",
      command: "rm -rf /",
      target_os: "linux",
      shell: "bash",
      explanation: "bad",
      breakdown: [],
      risk_level: "critical",
      safety_warnings: [],
      requires_confirmation: true,
      alternatives: [],
    });
    await user.click(
      screen.getByRole("button", { name: "[ GENERATE COMMAND → ]" }),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Unable to generate a valid shell command response. Please try again.",
    );

    // 429 rate limit
    enqueueJsonResponse(
      { detail: "Rate limit exceeded. Please wait a moment and try again." },
      429,
    );
    await user.click(
      screen.getByRole("button", { name: "[ GENERATE COMMAND → ]" }),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Rate limit exceeded. Please wait a moment and try again.",
    );

    // 413 task limit
    enqueueJsonResponse(
      { detail: "Task description exceeds the maximum allowed length." },
      413,
    );
    await user.click(
      screen.getByRole("button", { name: "[ GENERATE COMMAND → ]" }),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Task description exceeds the maximum allowed length.",
    );

    // 400 OS/shell mismatch
    enqueueJsonResponse(
      { detail: "Unsupported shell 'bash' for windows. Allowed shells: powershell." },
      400,
    );
    await user.click(
      screen.getByRole("button", { name: "[ GENERATE COMMAND → ]" }),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Unsupported shell 'bash' for windows. Allowed shells: powershell.",
    );
  });

  it("aborts in-flight fetch on unmount, prevents duplicate submits, and isolates across account switch", async () => {
    const user = userEvent.setup();
    const deferred = createDeferred(
      new Response(
        JSON.stringify(
          createValidNeoShellPayload({ command: "echo stale-from-user-A" }),
        ),
        {
          status: 200,
          headers: { "Content-Type": "application/json" },
        },
      ),
    );
    let capturedSignal = null;
    enqueueFetchHandler((_url, opts) => {
      capturedSignal = opts.signal;
      return deferred.promise;
    });

    const userA = createSyntheticUser({ uid: "uid-ns-A" });
    const { unmount } = renderNeoShell(userA, { strict: true });

    await user.type(screen.getByLabelText("Command task description"), "list files");
    await user.click(
      screen.getByRole("button", { name: "[ GENERATE COMMAND → ]" }),
    );
    // Duplicate click while loading must not start a second request
    await user.click(
      screen.getByRole("button", { name: "[ GENERATING... ]" }),
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Switch account -> aborts previous request and resets loading/result state
    emitAuthUser(createSyntheticUser({ uid: "uid-ns-B" }));
    expect(capturedSignal.aborted).toBe(true);
    expect(
      screen.getByRole("button", { name: "[ GENERATE COMMAND → ]" }),
    ).toBeEnabled();

    await act(async () => {
      deferred.resolve(
        new Response(
          JSON.stringify(
            createValidNeoShellPayload({ command: "echo stale-from-user-A" }),
          ),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
      await Promise.resolve();
    });
    expect(
      screen.queryByText("echo stale-from-user-A"),
    ).not.toBeInTheDocument();

    unmount();
    expect(unsubscribeAuthMock).toHaveBeenCalled();
  });

  it("maps 401, 500, 502, 503, getIdToken failures, and network rejections safely", async () => {
    const user = userEvent.setup();
    const tokenFailUser = createSyntheticUser({
      getIdToken: vi.fn().mockRejectedValueOnce(new Error("raw token err")).mockResolvedValue("tok"),
    });
    renderNeoShell(tokenFailUser);

    await user.type(screen.getByLabelText("Command task description"), "ls");
    await user.click(screen.getByRole("button", { name: "[ GENERATE COMMAND → ]" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Unable to verify your session. Please sign in again.",
    );

    // 401
    enqueueJsonResponse({ detail: "Firebase token has expired. Please sign in again." }, 401);
    await user.click(screen.getByRole("button", { name: "[ GENERATE COMMAND → ]" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Firebase token has expired. Please sign in again.",
    );

    // 503 concurrency
    enqueueJsonResponse(
      { detail: "Service is currently busy handling AI requests. Please try again shortly." },
      503,
    );
    await user.click(screen.getByRole("button", { name: "[ GENERATE COMMAND → ]" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Service is currently busy handling AI requests. Please try again shortly.",
    );

    // 502 & 500 & network rejection
    enqueueJsonResponse({ detail: "bad gateway" }, 502);
    await user.click(screen.getByRole("button", { name: "[ GENERATE COMMAND → ]" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Unable to generate a valid shell command response. Please try again.",
    );

    enqueueJsonResponse({ detail: "server error" }, 500);
    await user.click(screen.getByRole("button", { name: "[ GENERATE COMMAND → ]" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Shell Assistant service temporarily unavailable.",
    );

    enqueueFetchHandler(async () => {
      throw new TypeError("Failed to fetch");
    });
    await user.click(screen.getByRole("button", { name: "[ GENERATE COMMAND → ]" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Backend connection failed.",
    );
  });

  it("renders Command Safety, Explanation, and Alternative Commands tabs, medium-risk badges, and handles clipboard errors", async () => {
    const user = userEvent.setup();
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: vi.fn().mockRejectedValue(new Error("denied")) },
      configurable: true,
    });

    renderNeoShell(createSyntheticUser());
    enqueueJsonResponse(
      createValidNeoShellPayload({
        command: "sed -i 's/a/b/g' file.txt",
        risk_level: "medium",
        safety_warnings: ["Modifies files in place."],
        alternatives: [],
      }),
    );

    await user.type(screen.getByLabelText("Command task description"), "replace text");
    await user.click(screen.getByRole("button", { name: "[ GENERATE COMMAND → ]" }));

    expect(await screen.findByText("MEDIUM RISK")).toBeInTheDocument();
    // Auto-selects Command Safety tab when warnings exist
    expect(screen.getByText("Modifies files in place.")).toBeInTheDocument();

    // Switch to Explanation & Breakdown and Alternative Commands (empty)
    await user.click(screen.getByRole("button", { name: "Explanation & Breakdown" }));
    expect(screen.getByText("Finds .log files modified more than 7 days ago.")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Alternative Commands" }));
    expect(screen.getByText("No alternative commands available.")).toBeInTheDocument();

    // Clipboard denial shows safe error message
    await user.click(screen.getByRole("button", { name: "Copy command" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Unable to access clipboard. Please copy the command manually.",
    );
  });

  it("displays 'No obvious risks detected.' when safety warnings are empty", async () => {
    const user = userEvent.setup();
    renderNeoShell(createSyntheticUser());
    enqueueJsonResponse(createValidNeoShellPayload({ safety_warnings: [] }));

    await user.type(screen.getByLabelText("Command task description"), "find logs");
    await user.click(screen.getByRole("button", { name: "[ GENERATE COMMAND → ]" }));

    expect(await screen.findByText("LOW RISK")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Command Safety" }));
    expect(screen.getByText("No obvious risks detected.")).toBeInTheDocument();
  });

  it("cancels active fetch cleanly on unmount", async () => {
    const user = userEvent.setup();
    const deferred = createDeferred(
      new Response(JSON.stringify(createValidNeoShellPayload()), { status: 200 }),
    );
    let signal = null;
    enqueueFetchHandler((_url, opts) => {
      signal = opts.signal;
      return deferred.promise;
    });

    const { unmount } = renderNeoShell(createSyntheticUser());
    await user.type(screen.getByLabelText("Command task description"), "pwd");
    await user.click(screen.getByRole("button", { name: "[ GENERATE COMMAND → ]" }));
    expect(signal.aborted).toBe(false);
    unmount();
    expect(signal.aborted).toBe(true);
  });
});
