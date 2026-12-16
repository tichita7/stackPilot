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
import ReviewResume from "../ReviewResume";

const EXPECTED_API_BASE_URL =
  import.meta.env.VITE_API_BASE_URL || "https://stackpilot-oom6.onrender.com";
const EXPECTED_ENDPOINT = `${EXPECTED_API_BASE_URL}/api/review-resume`;

const ROUTE_PATH = "/ai/review-resume";
const IDLE_SUBMIT_LABEL = "RUN ATS ANALYSIS →";
const LOADING_SUBMIT_LABEL = "SCANNING...";

const ALLOWED_401_MESSAGES = [
  "Authentication token required. Please sign in.",
  "Firebase token has expired. Please sign in again.",
  "Invalid Firebase token.",
  "Invalid Firebase token: missing UID.",
  "Token verification unavailable.",
];

const ALLOWED_400_PDF_MESSAGES = [
  "Invalid or unreadable PDF document.",
  "Password-protected PDF documents are not supported.",
  "PDF document contains no readable text. Please upload a text-based PDF.",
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

function ReviewResumeHarness({ initialEntry = ROUTE_PATH }) {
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
          path="/ai/code-explain"
          element={<div>Code Explainer Destination</div>}
        />
        <Route
          path="/ai/neoshell"
          element={<div>NeoShell Destination</div>}
        />
        <Route path="/ai/review-resume" element={<ReviewResume />} />
      </Routes>
    </MemoryRouter>
  );
}

function createSyntheticUser(overrides = {}) {
  return {
    uid: "synthetic-uid-rr-001",
    displayName: "Margaret Hamilton",
    email: "margaret@example.test",
    photoURL: null,
    getIdToken: vi.fn().mockResolvedValue("synthetic-id-token-rr-001"),
    ...overrides,
  };
}

function createPdfFile(name = "resume.pdf", content = "%PDF-1.4 resume", type = "application/pdf") {
  return new File([content], name, { type });
}

function createValidResumePayload(overrides = {}) {
  return {
    score: 88,
    strengths: ["Strong systems architecture experience", "Quantified impact metrics"],
    improvements: ["Add cloud cost optimization outcomes"],
    keywords: ["TypeScript", "FastAPI", "PostgreSQL"],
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

function renderReviewResume() {
  return render(<ReviewResumeHarness />);
}

function renderAuthenticatedReviewResume(userOverrides = {}) {
  const syntheticUser = createSyntheticUser(userOverrides);
  initialObserverUser = syntheticUser;
  auth.currentUser = syntheticUser;
  const rendered = renderReviewResume();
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

async function selectPdfAndSubmit(user, file = createPdfFile()) {
  const fileInput = screen.getByLabelText("Resume PDF");
  await user.upload(fileInput, file);
  await user.click(screen.getByRole("button", { name: IDLE_SUBMIT_LABEL }));
}

describe("ReviewResume", () => {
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
          new Error(`Unexpected fetch target in ReviewResume suite: ${method} ${url}`),
        );
      }
      if (queuedFetchHandlers.length === 0) {
        unexpectedSuiteFetchCalls.push(`${method} ${url} (empty queue)`);
        return Promise.reject(
          new Error(`Unexpected fetch request in ReviewResume suite: ${method} ${url}`),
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

  it("renders initial UI, document title, disabled submit button, and omits user menu when signed out", () => {
    renderReviewResume();

    expect(document.title).toBe("StackPilot - Resume Review");
    expect(screen.getByRole("heading", { level: 1, name: /resume review/i })).toBeInTheDocument();
    expect(screen.getByText("Click to upload PDF Resume")).toBeInTheDocument();
    expect(screen.getByLabelText("Resume PDF")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: IDLE_SUBMIT_LABEL })).toBeDisabled();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /margaret/i })).not.toBeInTheDocument();
  });

  it("subscribes to Firebase auth observer, shows user menu on sign-in, and unsubscribes on unmount", () => {
    const { unmount } = renderReviewResume();

    expect(mockOnAuthStateChanged).toHaveBeenCalledTimes(1);
    expect(mockOnAuthStateChanged).toHaveBeenCalledWith(auth, expect.any(Function));

    emitAuthUser(createSyntheticUser({ displayName: "Ada Lovelace" }));
    expect(screen.getByRole("button", { name: /ada/i })).toBeInTheDocument();

    unmount();
    expect(unsubscribeAuthMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    { buttonName: "Dashboard", expectedPath: "/ai", expectedText: "Dashboard Destination" },
    { buttonName: "Repo Copilot", expectedPath: "/ai/repository-copilot", expectedText: "Repo CoPilot Destination" },
    { buttonName: "Debug Assistant", expectedPath: "/ai/debug-assistant", expectedText: "Debug Assistant Destination" },
    { buttonName: "Code Explain", expectedPath: "/ai/code-explain", expectedText: "Code Explainer Destination" },
    { buttonName: "Shell Assistant", expectedPath: "/ai/neoshell", expectedText: "NeoShell Destination" },
  ])("navigates to $expectedPath when clicking $buttonName", async ({ buttonName, expectedPath, expectedText }) => {
    const user = userEvent.setup();
    renderReviewResume();

    await user.click(screen.getByRole("button", { name: buttonName }));
    expect(screen.getByTestId("current-path").textContent).toBe(expectedPath);
    expect(screen.getByText(expectedText)).toBeInTheDocument();
  });

  it("navigates home when clicking NavLogo branding", async () => {
    const user = userEvent.setup();
    renderReviewResume();

    await user.click(screen.getByText("StackPilot"));
    expect(screen.getByTestId("current-path").textContent).toBe("/");
    expect(screen.getByText("Home Destination")).toBeInTheDocument();
  });

  it("validates missing file on programmatic submit, clears stale results, and recovers cleanly", async () => {
    const user = userEvent.setup();
    const { syntheticUser } = renderAuthenticatedReviewResume();

    enqueueJsonResponse(createValidResumePayload({ score: 91 }));
    await selectPdfAndSubmit(user, createPdfFile("first.pdf"));
    expect(await screen.findByText("91/100")).toBeInTheDocument();

    // Clearing file selection via empty FileList leaves file null & disables button
    const fileInput = screen.getByLabelText("Resume PDF");
    fireEvent.change(fileInput, { target: { files: [] } });
    expect(screen.getByText("Click to upload PDF Resume")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: IDLE_SUBMIT_LABEL })).toBeDisabled();

    fireEvent.submit(fileInput.closest("form"));
    expect(screen.queryByText("91/100")).not.toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Please select a PDF resume to analyze.",
    );
    expect(syntheticUser.getIdToken).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    enqueueJsonResponse(createValidResumePayload({ score: 95 }));
    await selectPdfAndSubmit(user, createPdfFile("second.pdf"));
    expect(await screen.findByText("95/100")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("rejects invalid non-PDF file selection without auth/fetch calls and allows valid PDF replacement", async () => {
    const user = userEvent.setup({ applyAccept: false });
    const { syntheticUser } = renderAuthenticatedReviewResume();

    const textFile = new File(["plain text"], "notes.txt", { type: "text/plain" });
    const fileInput = screen.getByLabelText("Resume PDF");
    await user.upload(fileInput, textFile);
    await user.click(screen.getByRole("button", { name: IDLE_SUBMIT_LABEL }));

    expect(screen.getByRole("alert")).toHaveTextContent(
      "Unable to process this PDF. Please upload a valid, readable PDF document.",
    );
    expect(syntheticUser.getIdToken).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();

    enqueueJsonResponse(createValidResumePayload({ score: 84 }));
    await selectPdfAndSubmit(user, createPdfFile("replacement.pdf"));
    expect(await screen.findByText("84/100")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("replaces selected file, sends exact multipart FormData payload, and skips Content-Type override", async () => {
    const user = userEvent.setup();
    const getIdToken = vi.fn().mockResolvedValue("  synthetic-resume-token  ");
    renderAuthenticatedReviewResume({ getIdToken });

    const fileInput = screen.getByLabelText("Resume PDF");
    await user.upload(fileInput, createPdfFile("draft.pdf", "%PDF-1.4 draft"));
    expect(screen.getByText("draft.pdf")).toBeInTheDocument();

    const finalPdf = createPdfFile("final-cv.pdf", "%PDF-1.4 final cv body");
    enqueueJsonResponse(createValidResumePayload({ score: 92 }));
    await user.upload(fileInput, finalPdf);
    expect(screen.getByText("final-cv.pdf")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: IDLE_SUBMIT_LABEL }));
    expect(await screen.findByText("92/100")).toBeInTheDocument();

    expect(getIdToken).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [reqUrl, reqOpts] = fetchMock.mock.calls[0];
    expect(reqUrl).toBe(EXPECTED_ENDPOINT);
    expect(reqOpts.method).toBe("POST");
    expect(reqOpts.headers).toBeUndefined();
    expect(reqOpts.body).toBeInstanceOf(FormData);
    expect(reqOpts.body.get("id_token")).toBe("  synthetic-resume-token  ");
    const sentFile = reqOpts.body.get("file");
    expect(sentFile).toBeInstanceOf(File);
    expect(sentFile.name).toBe("final-cv.pdf");
  });

  it("blocks authentication failures and rejects invalid token types safely without crashing", async () => {
    const user = userEvent.setup();
    renderReviewResume();

    const fileInput = screen.getByLabelText("Resume PDF");
    await user.upload(fileInput, createPdfFile());
    await user.click(screen.getByRole("button", { name: IDLE_SUBMIT_LABEL }));
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Authentication required. Please sign in to use this tool.",
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    { label: "rejected getIdToken", getTokenImpl: () => Promise.reject(new Error("offline")), expectedMsg: "Unable to verify your session. Please sign in again." },
    { label: "empty string token", getTokenImpl: () => Promise.resolve(""), expectedMsg: "Authentication required. Please sign in again." },
    { label: "whitespace token", getTokenImpl: () => Promise.resolve("  \t "), expectedMsg: "Authentication required. Please sign in again." },
    { label: "number token", getTokenImpl: () => Promise.resolve(12345), expectedMsg: "Authentication required. Please sign in again." },
    { label: "object token", getTokenImpl: () => Promise.resolve({}), expectedMsg: "Authentication required. Please sign in again." },
    { label: "array token", getTokenImpl: () => Promise.resolve(["tok"]), expectedMsg: "Authentication required. Please sign in again." },
  ])("handles $label safely without calling fetch", async ({ getTokenImpl, expectedMsg }) => {
    const user = userEvent.setup();
    renderAuthenticatedReviewResume({ getIdToken: vi.fn(getTokenImpl) });

    await selectPdfAndSubmit(user, createPdfFile());
    expect(await screen.findByRole("alert")).toHaveTextContent(expectedMsg);
    expect(screen.queryByText(/trim is not a function/i)).not.toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("prevents synchronous and pending duplicate submissions across token, fetch, and parse phases and releases lock on failure", async () => {
    const user = userEvent.setup();
    const tokenDeferred = createDeferred("sync-token");
    const getIdToken = vi.fn().mockImplementationOnce(() => tokenDeferred.promise).mockResolvedValue("ok-token");
    renderAuthenticatedReviewResume({ getIdToken });

    await user.upload(screen.getByLabelText("Resume PDF"), createPdfFile());
    const submitBtn = screen.getByRole("button", { name: IDLE_SUBMIT_LABEL });
    const form = submitBtn.closest("form");

    // Synchronous duplicate submits before disabled commit
    act(() => {
      submitBtn.click();
      submitBtn.click();
      fireEvent.submit(form);
    });
    expect(getIdToken).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: LOADING_SUBMIT_LABEL })).toBeDisabled();

    enqueueJsonResponse({ detail: "Upstream error" }, 500);
    await act(async () => {
      tokenDeferred.resolve("sync-token-resolved");
      await tokenDeferred.promise;
    });
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Resume analysis service temporarily unavailable.",
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Retry while response.json() is pending -> programmatic duplicate submit must be ignored
    const jsonDeferred = createDeferred(createValidResumePayload());
    enqueueResponseDouble({ ok: true, status: 200, json: () => jsonDeferred.promise });
    await user.click(screen.getByRole("button", { name: IDLE_SUBMIT_LABEL }));

    const loadingBtn = screen.getByRole("button", { name: LOADING_SUBMIT_LABEL });
    act(() => {
      fireEvent.submit(loadingBtn.closest("form"));
    });
    // Replacing file to null during active request must not clear active pending state
    fireEvent.change(screen.getByLabelText("Resume PDF"), { target: { files: [] } });
    act(() => {
      fireEvent.submit(form);
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    await act(async () => {
      jsonDeferred.resolve(createValidResumePayload({ score: 97 }));
      await jsonDeferred.promise;
    });
    expect(await screen.findByText("97/100")).toBeInTheDocument();
  });

  it.each([
    ...ALLOWED_401_MESSAGES.map((m) => ({ status: 401, body: { detail: `  ${m}  ` }, expected: m })),
    { status: 401, body: { detail: "Raw stack leak" }, expected: "Your session has expired or is invalid. Please sign in again." },
    { status: 503, body: { detail: "Authentication verification temporarily unavailable." }, expected: "Authentication verification temporarily unavailable." },
    ...ALLOWED_400_PDF_MESSAGES.map((m) => ({ status: 400, body: { detail: m }, expected: m })),
    { status: 400, body: { detail: "Internal pypdf exception trace" }, expected: "Unable to process this PDF. Please upload a valid, readable PDF document." },
    { status: 502, body: { detail: "Bad gateway trace" }, expected: "Unable to generate a valid resume analysis. Please try again." },
    { status: 500, body: { detail: "Groq stack" }, expected: "Resume analysis service temporarily unavailable." },
    { status: 429, body: { detail: "Rate limit" }, expected: "Resume parsing service unavailable." },
  ])("maps HTTP $status error safely -> $expected", async ({ status, body, expected }) => {
    const user = userEvent.setup();
    renderAuthenticatedReviewResume();

    enqueueJsonResponse(body, status);
    await selectPdfAndSubmit(user, createPdfFile());

    expect(await screen.findByRole("alert")).toHaveTextContent(expected);
  });

  it.each([
    { label: "TypeError diagnostic", err: new TypeError("Failed to fetch https://internal.host/secret"), leak: /internal\.host/i },
    { label: "null rejection", err: null, leak: null },
    { label: "raw string", err: "secret-socket-leak", leak: /secret-socket-leak/i },
    { label: "Error impersonating 401", err: new Error("Authentication token required. Please sign in."), leak: /Authentication token required/i },
  ])("sanitizes unexpected fetch/parse failure ($label)", async ({ err, leak }) => {
    const user = userEvent.setup();
    renderAuthenticatedReviewResume();

    enqueueFetchRejection(err);
    await selectPdfAndSubmit(user, createPdfFile());

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Resume parsing service unavailable.");
    if (leak) expect(alert.textContent).not.toMatch(leak);
  });

  it("handles HTTP error non-JSON body safely without crashing", async () => {
    const user = userEvent.setup();
    renderAuthenticatedReviewResume();

    enqueueTextResponse("<html>Bad Gateway</html>", 502, "text/html");
    await selectPdfAndSubmit(user, createPdfFile());
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Unable to generate a valid resume analysis. Please try again.",
    );
  });

  it.each([
    { label: "null 200 payload", setup: () => enqueueJsonResponse(null, 200), expected: "Unable to generate a valid resume analysis. Please try again." },
    { label: "array 200 payload", setup: () => enqueueJsonResponse([], 200), expected: "Unable to generate a valid resume analysis. Please try again." },
    { label: "legacy fake-success payload", setup: () => enqueueJsonResponse({ score: 0, strengths: [], keywords: [], improvements: ["Processing failed cleanly. Retrying required."] }, 200), expected: "Unable to generate a valid resume analysis. Please try again." },
    { label: "negative score", setup: () => enqueueJsonResponse(createValidResumePayload({ score: -1 }), 200), expected: "Unable to generate a valid resume analysis. Please try again." },
    { label: "score above 100", setup: () => enqueueJsonResponse(createValidResumePayload({ score: 101 }), 200), expected: "Unable to generate a valid resume analysis. Please try again." },
    { label: "non-numeric score string", setup: () => enqueueJsonResponse(createValidResumePayload({ score: "88" }), 200), expected: "Unable to generate a valid resume analysis. Please try again." },
    { label: "non-string strength item", setup: () => enqueueJsonResponse(createValidResumePayload({ strengths: [123] }), 200), expected: "Unable to generate a valid resume analysis. Please try again." },
    { label: "non-array keywords", setup: () => enqueueJsonResponse(createValidResumePayload({ keywords: "react" }), 200), expected: "Unable to generate a valid resume analysis. Please try again." },
    { label: "invalid JSON 200 text", setup: () => enqueueTextResponse("not-json", 200, "application/json"), expected: "Unable to generate a valid resume analysis. Please try again." },
  ])("rejects malformed HTTP 200 payload ($label)", async ({ setup, expected }) => {
    const user = userEvent.setup();
    renderAuthenticatedReviewResume();

    setup();
    await selectPdfAndSubmit(user, createPdfFile());

    expect(await screen.findByRole("alert")).toHaveTextContent(expected);
    expect(screen.queryByText(/\/100/)).not.toBeInTheDocument();
  });

  it("renders score 0 and score 100 across all 4 tabs cleanly", async () => {
    const user = userEvent.setup();
    renderAuthenticatedReviewResume();

    enqueueJsonResponse(createValidResumePayload({ score: 0, strengths: [], improvements: [], keywords: [] }));
    await selectPdfAndSubmit(user, createPdfFile("zero.pdf"));
    expect(await screen.findByText("0/100")).toBeInTheDocument();

    enqueueJsonResponse(
      createValidResumePayload({
        score: 100,
        strengths: ["Principal architecture lead"],
        improvements: ["Minor formatting polish"],
        keywords: ["Kubernetes", "Rust"],
      }),
    );
    await selectPdfAndSubmit(user, createPdfFile("hundred.pdf"));
    expect(await screen.findByText("100/100")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Strengths" }));
    expect(screen.getByText(/Principal architecture lead/)).toBeInTheDocument();
    expect(screen.queryByText("100/100")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Improvements" }));
    expect(screen.getByText(/Minor formatting polish/)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "ATS Keywords" }));
    expect(screen.getByText("Kubernetes")).toBeInTheDocument();
    expect(screen.getByText("Rust")).toBeInTheDocument();
  });

  it("enforces unmount cancellation across token, fetch, and parse phases without post-unmount fetch or errors", async () => {
    const consoleErrorSpy = vi.spyOn(console, "error");
    const user = userEvent.setup();

    const tokenDeferred = createDeferred("late-token");
    const mount1 = renderAuthenticatedReviewResume({ getIdToken: vi.fn(() => tokenDeferred.promise) });
    await selectPdfAndSubmit(user, createPdfFile("u1.pdf"));
    mount1.unmount();

    await act(async () => {
      tokenDeferred.resolve("late-token");
      await tokenDeferred.promise;
    });
    expect(fetchMock).not.toHaveBeenCalled();

    const fetchDeferred = createDeferred(new Response(JSON.stringify(createValidResumePayload()), { status: 200 }));
    const user2 = createSyntheticUser({ uid: "uid-rr-unmount-2" });
    initialObserverUser = user2;
    auth.currentUser = user2;
    const mount2 = renderReviewResume();
    enqueueDeferredFetch(fetchDeferred);
    await selectPdfAndSubmit(user, createPdfFile("u2.pdf"));
    const signal = fetchMock.mock.calls[0][1].signal;
    expect(signal.aborted).toBe(false);

    mount2.unmount();
    expect(signal.aborted).toBe(true);

    await act(async () => {
      fetchDeferred.resolve(new Response(JSON.stringify(createValidResumePayload()), { status: 200 }));
      await fetchDeferred.promise;
    });

    const jsonDeferred = createDeferred(createValidResumePayload());
    initialObserverUser = user2;
    auth.currentUser = user2;
    const mount3 = renderReviewResume();
    enqueueResponseDouble({ ok: true, status: 200, json: () => jsonDeferred.promise });
    await selectPdfAndSubmit(user, createPdfFile("u3.pdf"));
    mount3.unmount();

    await act(async () => {
      jsonDeferred.resolve(createValidResumePayload({ score: 77 }));
      await jsonDeferred.promise;
    });
    expect(screen.queryByText("77/100")).not.toBeInTheDocument();
    expect(consoleErrorSpy).not.toHaveBeenCalled();
  });

  it.each([
    { label: "A -> null", transition: (userA) => { emitAuthUser(null); return userA; }, signedOut: true },
    { label: "A -> B", transition: () => createSyntheticUser({ uid: "uid-rr-b", displayName: "Bob" }), signedOut: false },
    { label: "A -> null -> A", transition: (userA) => { emitAuthUser(null); emitAuthUser(userA); return userA; }, signedOut: false },
    { label: "A -> B -> A", transition: (userA) => { emitAuthUser(createSyntheticUser({ uid: "uid-rr-mid" })); emitAuthUser(userA); return userA; }, signedOut: false },
  ])("clears file and results, aborts fetch, isolates stale settlements, and unlocks new session across $label", async ({ label, transition, signedOut }) => {
    const user = userEvent.setup();
    const userA = createSyntheticUser({ uid: "uid-rr-a", displayName: "Alice" });
    initialObserverUser = userA;
    auth.currentUser = userA;
    renderReviewResume();

    enqueueJsonResponse(createValidResumePayload({ score: 83 }));
    await selectPdfAndSubmit(user, createPdfFile("alice-secret.pdf"));
    expect(await screen.findByText("83/100")).toBeInTheDocument();

    const currentUser = transition(userA);
    if (!signedOut) emitAuthUser(currentUser);
    expect(screen.queryByText("83/100")).not.toBeInTheDocument();
    expect(screen.queryByText("alice-secret.pdf")).not.toBeInTheDocument();
    expect(screen.getByText("Click to upload PDF Resume")).toBeInTheDocument();

    if (signedOut) {
      emitAuthUser(userA);
    }

    const oldFetch = createDeferred(new Response(JSON.stringify(createValidResumePayload()), { status: 200 }));
    enqueueDeferredFetch(oldFetch);
    await selectPdfAndSubmit(user, createPdfFile("old.pdf"));
    const oldSignal = fetchMock.mock.calls[1][1].signal;

    const nextUser = signedOut
      ? (emitAuthUser(null), emitAuthUser(createSyntheticUser({ uid: "uid-rr-relogin" })), auth.currentUser)
      : (() => {
          const next = label === "A -> B" ? createSyntheticUser({ uid: "uid-rr-c" }) : transition(userA);
          emitAuthUser(next);
          return next;
        })();

    expect(oldSignal.aborted).toBe(true);

    // Next session submits immediately before old non-aborting fetch settles
    const newFetch = createDeferred(new Response(JSON.stringify(createValidResumePayload()), { status: 200 }));
    nextUser.getIdToken = vi.fn().mockResolvedValue("new-token");
    enqueueDeferredFetch(newFetch);
    await selectPdfAndSubmit(user, createPdfFile("new.pdf"));
    expect(screen.getByRole("button", { name: LOADING_SUBMIT_LABEL })).toBeDisabled();

    // Old fetch rejects -> must NOT leak error or release new lock
    await act(async () => {
      oldFetch.reject(new Error("old boom"));
      try { await oldFetch.promise; } catch { /* ignored */ }
    });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: LOADING_SUBMIT_LABEL })).toBeDisabled();

    await act(async () => {
      newFetch.resolve(new Response(JSON.stringify(createValidResumePayload({ score: 99 })), { status: 200 }));
      await newFetch.promise;
    });
    expect(await screen.findByText("99/100")).toBeInTheDocument();
  });

  it("handles same-UID updates, live currentUser UID drift, delayed/obsolete observers, missing UIDs, and StrictMode cleanly", async () => {
    const user = userEvent.setup();

    // Live currentUser UID drift during pending token blocks fetch
    const tokenDeferred = createDeferred("drift-tok");
    const userA = createSyntheticUser({ uid: "uid-rr-shared", email: "shared@example.test", getIdToken: vi.fn(() => tokenDeferred.promise) });
    const userB = createSyntheticUser({ uid: "uid-rr-other", email: "shared@example.test" });
    initialObserverUser = userA;
    auth.currentUser = userA;
    const mount1 = renderReviewResume();

    await selectPdfAndSubmit(user, createPdfFile("drift.pdf"));
    auth.currentUser = userB;
    await act(async () => {
      tokenDeferred.resolve("drift-tok");
      await tokenDeferred.promise;
    });
    expect(fetchMock).not.toHaveBeenCalled();

    // Same-UID profile update preserves active request
    userA.getIdToken = vi.fn().mockResolvedValue("tok-same-uid");
    auth.currentUser = userA;
    const sameUidDeferred = createDeferred(new Response(JSON.stringify(createValidResumePayload()), { status: 200 }));
    enqueueDeferredFetch(sameUidDeferred);
    await selectPdfAndSubmit(user, createPdfFile("same.pdf"));
    const sameSignal = fetchMock.mock.calls[0][1].signal;
    emitAuthUser({ ...userA, displayName: "Margaret Updated" });
    expect(sameSignal.aborted).toBe(false);
    await act(async () => {
      sameUidDeferred.resolve(new Response(JSON.stringify(createValidResumePayload({ score: 86 })), { status: 200 }));
      await sameUidDeferred.promise;
    });
    expect(await screen.findByText("86/100")).toBeInTheDocument();
    mount1.unmount();

    // Delayed initial observer mismatch clears pre-observer result & obsolete callbacks ignored in StrictMode
    const cbs = [];
    const unsubs = [];
    mockOnAuthStateChanged.mockImplementation((_authObj, cb) => {
      const u = vi.fn();
      cbs.push(cb);
      unsubs.push(u);
      return u;
    });
    auth.currentUser = userA;
    const mount2 = renderReviewResume();
    enqueueJsonResponse(createValidResumePayload({ score: 71 }));
    await selectPdfAndSubmit(user, createPdfFile("preobs.pdf"));
    expect(await screen.findByText("71/100")).toBeInTheDocument();

    act(() => {
      auth.currentUser = userB;
      cbs[0](userB);
    });
    expect(screen.queryByText("71/100")).not.toBeInTheDocument();
    mount2.unmount();

    // Invoking unsubscribed callback from mount2 after unmount has no effect
    act(() => { cbs[0](null); });

    // User missing UID rejected even with email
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
        <ReviewResumeHarness />
      </StrictMode>,
    );
    await selectPdfAndSubmit(user, createPdfFile("anon.pdf"));
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Authentication required. Please sign in to use this tool.",
    );
    expect(noUid.getIdToken).not.toHaveBeenCalled();
    strictMount.unmount();
    unsubs.forEach((u) => expect(u).toHaveBeenCalledTimes(1));
  });

  it("integrates with CustomUserMenu sign-out and navigates home", async () => {
    const user = userEvent.setup();
    renderAuthenticatedReviewResume({ displayName: "Margaret Hamilton" });

    await user.click(screen.getByRole("button", { name: /margaret/i }));
    await user.click(await screen.findByRole("button", { name: /sign out/i }));

    expect(mockSignOut).toHaveBeenCalledTimes(1);
    expect(mockSignOut).toHaveBeenCalledWith(auth);
    await waitFor(() => {
      expect(screen.getByTestId("current-path").textContent).toBe("/");
    });
    expect(screen.getByText("Home Destination")).toBeInTheDocument();
  });

  it("displays safe backend PDF limit, rate limit, and concurrency messages on 400, 413, 429, and 503", async () => {
    const user = userEvent.setup();
    renderAuthenticatedReviewResume();

    for (const [status, detail] of [
      [400, "PDF document exceeds the maximum allowed page limit."],
      [400, "This document does not appear to be a resume. Please upload a valid resume PDF."],
      [413, "PDF file exceeds the maximum allowed size."],
      [429, "Rate limit exceeded. Please wait a moment and try again."],
      [503, "Service is currently busy handling AI requests. Please try again shortly."],
    ]) {
      enqueueJsonResponse({ detail }, status);
      await selectPdfAndSubmit(user, createPdfFile("resume.pdf"));
      expect(await screen.findByRole("alert")).toHaveTextContent(detail);
    }
  });
});
