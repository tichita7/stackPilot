import { beforeEach, afterEach, vi } from "vitest";
import { cleanup } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";

const { mockAuth, mockGoogleProvider, mockGithubProvider } = vi.hoisted(
  () => ({
    mockAuth: {
      currentUser: null,
    },
    mockGoogleProvider: { providerId: "google.com" },
    mockGithubProvider: { providerId: "github.com" },
  }),
);

vi.mock("../firebase", () => ({
  auth: mockAuth,
  googleProvider: mockGoogleProvider,
  githubProvider: mockGithubProvider,
}));

const unexpectedFetchCalls = [];
const expectedBlockedUrls = [];

export function allowExpectedBlockedFetch(url) {
  if (typeof url !== "string" || url.length === 0) {
    throw new Error("allowExpectedBlockedFetch requires a non-empty URL string");
  }
  expectedBlockedUrls.push(url);
}

export function getUnexpectedFetchCalls() {
  return [...unexpectedFetchCalls];
}

// Fix 9E isolation policy:
// - Per-suite mocks should establish implementations in beforeEach (afterEach calls resetAllMocks).
// - Mutable module-level fixtures must be explicitly reset between tests.
// - Tests must remain independent of prior test state.
beforeEach(() => {
  unexpectedFetchCalls.length = 0;
  expectedBlockedUrls.length = 0;
  mockAuth.currentUser = null;

  const defaultFetchMock = vi.fn(async (input) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input && typeof input.url === "string"
            ? input.url
            : String(input);
    unexpectedFetchCalls.push(url);
    throw new Error(`Unexpected network request in test: ${url}`);
  });

  vi.stubGlobal("fetch", defaultFetchMock);
});

afterEach(() => {
  let cleanupError = null;
  let unacknowledgedFetchError = null;

  try {
    cleanup();
  } catch (err) {
    cleanupError = err;
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.resetAllMocks();
    mockAuth.currentUser = null;

    const remainingUnexpected = [];
    for (const url of unexpectedFetchCalls) {
      const expectedIndex = expectedBlockedUrls.indexOf(url);
      if (expectedIndex !== -1) {
        expectedBlockedUrls.splice(expectedIndex, 1);
      } else {
        remainingUnexpected.push(url);
      }
    }

    unexpectedFetchCalls.length = 0;
    expectedBlockedUrls.length = 0;

    if (remainingUnexpected.length > 0) {
      unacknowledgedFetchError = new Error(
        `Unexpected fetch call(s) occurred during test: ${remainingUnexpected.join(", ")}`,
      );
    }
  }

  if (cleanupError) {
    throw cleanupError;
  }
  if (unacknowledgedFetchError) {
    throw unacknowledgedFetchError;
  }
});
