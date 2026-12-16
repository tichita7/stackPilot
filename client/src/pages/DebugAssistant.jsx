import { useState, useEffect, useLayoutEffect, useRef } from "react";
import { onAuthStateChanged } from "firebase/auth";
import { auth } from "../firebase";
import NavLogo from "../components/NavLogo";
import CustomUserMenu from "../components/CustomUserMenu";
import { useNavigate } from "react-router-dom";

const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || "https://stackpilot-oom6.onrender.com";

class SafeToolError extends Error {}

const getAuthUid = (user) =>
  user && typeof user.uid === "string" && user.uid.trim().length > 0
    ? user.uid
    : null;

const DebugAssistant = () => {
  const [user, setUser] = useState(null);
  const navigate = useNavigate();

  const [code, setCode] = useState("");
  const [errorLog, setErrorLog] = useState("");
  const [language, setLanguage] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [result, setResult] = useState(null);
  const [activeTab, setActiveTab] = useState("overview");
  const isMountedRef = useRef(false);
  const activeRequestRef = useRef(null);
  const requestCounterRef = useRef(0);
  const authSessionRef = useRef(1);
  const authUidRef = useRef(undefined);
  const lastContentOwnerUidRef = useRef(undefined);

  const F = { fontFamily: "'DM Mono', monospace" };
  const BG = "#252523";
  const PANEL_BG = "#1c1c1a";
  const INK = "#efefdc";
  const BORDER = "#2a2a28";
  const CRISIS_RED = "#c33620";
  const SUCCESS_GREEN = "#4ade80";

  useLayoutEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      const active = activeRequestRef.current;
      if (active) {
        activeRequestRef.current = null;
        active.controller.abort();
      }
    };
  }, []);

  useEffect(() => {
    let isActiveSubscription = true;
    document.title = "StackPilot - Debug Assistant";
    const unsub = onAuthStateChanged(auth, (nextUser) => {
      if (!isActiveSubscription || !isMountedRef.current) return;
      const nextUid = getAuthUid(nextUser);
      const resetForSessionChange = () => {
        authSessionRef.current += 1;
        const active = activeRequestRef.current;
        if (active) {
          activeRequestRef.current = null;
          active.controller.abort();
        }
        lastContentOwnerUidRef.current = undefined;
        setLoading(false);
        setResult(null);
        setError(null);
        setActiveTab("overview");
      };

      if (authUidRef.current === undefined) {
        authUidRef.current = nextUid;
        const activeMismatch = Boolean(
          activeRequestRef.current &&
            activeRequestRef.current.ownerUid !== nextUid,
        );
        const contentMismatch =
          lastContentOwnerUidRef.current !== undefined &&
          lastContentOwnerUidRef.current !== nextUid;
        if (activeMismatch || contentMismatch) {
          resetForSessionChange();
        }
      } else if (authUidRef.current !== nextUid) {
        authUidRef.current = nextUid;
        resetForSessionChange();
      }
      setUser(nextUser);
    });
    return () => {
      isActiveSubscription = false;
      unsub();
    };
  }, []);

  const handleAnalyze = async (e) => {
    e?.preventDefault();
    if (activeRequestRef.current !== null) return;

    if (!errorLog || !errorLog.trim()) {
      lastContentOwnerUidRef.current = getAuthUid(auth.currentUser);
      setResult(null);
      setError("Error description is required.");
      return;
    }

    const requestUser = auth.currentUser;
    const ownerUid = getAuthUid(requestUser);
    if (!requestUser || !ownerUid) {
      lastContentOwnerUidRef.current = ownerUid;
      setResult(null);
      setError("Authentication required. Please sign in to use this tool.");
      return;
    }

    const requestId = ++requestCounterRef.current;
    const sessionId = authSessionRef.current;
    const controller = new AbortController();

    const isRequestCurrent = () =>
      isMountedRef.current &&
      activeRequestRef.current?.requestId === requestId &&
      authSessionRef.current === sessionId &&
      !controller.signal.aborted &&
      getAuthUid(auth.currentUser) === ownerUid;

    activeRequestRef.current = {
      requestId,
      sessionId,
      ownerUid,
      controller,
    };
    lastContentOwnerUidRef.current = ownerUid;
    setLoading(true);
    setError(null);
    setResult(null);

    try {
      let idToken = "";
      try {
        idToken = await requestUser.getIdToken();
      } catch {
        if (!isRequestCurrent()) return;
        throw new SafeToolError("Unable to verify your session. Please sign in again.");
      }

      if (!isRequestCurrent()) return;

      if (typeof idToken !== "string" || !idToken.trim()) {
        throw new SafeToolError("Authentication required. Please sign in again.");
      }

      const response = await fetch(
        `${API_BASE_URL}/api/debug-assistant`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            code: code,
            error: errorLog,
            language: language || "Auto-detect",
            id_token: idToken,
          }),
          signal: controller.signal,
        },
      );

      if (!isRequestCurrent()) return;

      if (!response.ok) {
        const errData = await response.json().catch(() => null);
        if (!isRequestCurrent()) return;
        if (response.status === 401) {
          const detail = typeof errData?.detail === "string" ? errData.detail.trim() : "";
          const ALLOWED_AUTH_MESSAGES = [
            "Authentication token required. Please sign in.",
            "Firebase token has expired. Please sign in again.",
            "Invalid Firebase token.",
            "Invalid Firebase token: missing UID.",
            "Token verification unavailable.",
          ];
          if (ALLOWED_AUTH_MESSAGES.includes(detail)) {
            throw new SafeToolError(detail);
          }
          throw new SafeToolError("Your session has expired or is invalid. Please sign in again.");
        }
        if (
          response.status === 503 &&
          (errData?.detail === "Authentication verification temporarily unavailable." ||
            errData?.detail === "Service is currently busy handling AI requests. Please try again shortly.")
        ) {
          throw new SafeToolError(errData.detail);
        }
        const detail = typeof errData?.detail === "string" ? errData.detail.trim() : "";
        if (response.status === 400) {
          if (
            detail === "Error description is required." ||
            detail === "Invalid language specification."
          ) {
            throw new SafeToolError(detail);
          }
          throw new SafeToolError("Error description is required.");
        }
        if (
          response.status === 413 &&
          (detail === "Error description exceeds the maximum allowed length." ||
            detail === "Source code exceeds the maximum allowed length." ||
            detail === "Request payload exceeds the maximum allowed size.")
        ) {
          throw new SafeToolError(detail);
        }
        if (
          response.status === 429 &&
          detail === "Rate limit exceeded. Please wait a moment and try again."
        ) {
          throw new SafeToolError(detail);
        }
        if (response.status === 502) {
          if (detail === "Unable to generate a valid debug analysis. Please try again.") {
            throw new SafeToolError(detail);
          }
          throw new SafeToolError("Unable to generate a valid debug analysis. Please try again.");
        }
        if (response.status === 500) {
          if (detail === "Debug analysis service temporarily unavailable.") {
            throw new SafeToolError(detail);
          }
          throw new SafeToolError("Debug analysis service temporarily unavailable.");
        }
        throw new SafeToolError("Telemetry validation diagnostic failure.");
      }

      const data = await response.json().catch(() => null);
      if (!isRequestCurrent()) return;

      if (!data || typeof data !== "object" || Array.isArray(data)) {
        throw new SafeToolError("Telemetry validation diagnostic failure.");
      }

      // Backward-compatibility: legacy HTTP 200 formatting failure check
      if (
        typeof data.rootCause === "string" &&
        data.rootCause.trim() === "Unable to analyze error context due to formatting mismatch."
      ) {
        throw new SafeToolError("Unable to generate a valid debug analysis. Please try again.");
      }

      // Validate fields consumed by React:
      if (
        typeof data.confidence !== "number" ||
        Number.isNaN(data.confidence) ||
        !Number.isFinite(data.confidence) ||
        data.confidence < 0 ||
        data.confidence > 100
      ) {
        throw new SafeToolError("Unable to generate a valid debug analysis. Please try again.");
      }

      if (typeof data.rootCause !== "string" || !data.rootCause.trim()) {
        throw new SafeToolError("Unable to generate a valid debug analysis. Please try again.");
      }

      if (
        !Array.isArray(data.technicalExplanation) ||
        !data.technicalExplanation.every((item) => typeof item === "string")
      ) {
        throw new SafeToolError("Unable to generate a valid debug analysis. Please try again.");
      }

      if (typeof data.fixedCode !== "string") {
        throw new SafeToolError("Unable to generate a valid debug analysis. Please try again.");
      }

      if (
        !Array.isArray(data.prevention) ||
        !data.prevention.every((item) => typeof item === "string")
      ) {
        throw new SafeToolError("Unable to generate a valid debug analysis. Please try again.");
      }

      if (!isRequestCurrent()) return;
      lastContentOwnerUidRef.current = ownerUid;
      setResult(data);
      setActiveTab("overview");
    } catch (err) {
      if (!isRequestCurrent()) return;
      lastContentOwnerUidRef.current = ownerUid;
      setError(
        err instanceof SafeToolError
          ? err.message
          : "Telemetry validation diagnostic failure.",
      );
    } finally {
      if (activeRequestRef.current?.requestId === requestId) {
        activeRequestRef.current = null;
        if (isMountedRef.current) {
          setLoading(false);
        }
      }
    }
  };

  const TABS = [
    { id: "overview", label: "Root Cause" },
    { id: "explanation", label: "Technical Breakdown" },
    { id: "fixed_code", label: "Fixed Solution" },
    { id: "prevention", label: "Prevention Steps" },
  ];

  return (
    <div
      style={{
        background: BG,
        minHeight: "100vh",
        height: "100vh",
        overflowY: "auto",
        overflowX: "hidden",
        color: "#ffffff",
        padding: "0 24px 40px",
        fontFamily: "'Syne', sans-serif",
      }}
    >
      {/* ── CUSTOM DARK NAVBAR ──────────────────────────────────────── */}
      <nav
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          flexWrap: "wrap",
          gap: 12,
          minHeight: 64,
          padding: "10px 0",
          borderBottom: `1px solid ${BORDER}`,
          marginBottom: 48,
        }}
      >
        <NavLogo />

        <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
          {[
            { n: "Dashboard", p: "/ai" },
            { n: "Repo Copilot", p: "/ai/repository-copilot" },
            { n: "Code Explain", p: "/ai/code-explain" },
            { n: "Resume Review", p: "/ai/review-resume" },
            { n: "Shell Assistant", p: "/ai/neoshell" },
          ].map((t) => (
            <button
              key={t.n}
              onClick={() => navigate(t.p)}
              style={{
                ...F,
                fontSize: 12,
                color: INK,
                background: "transparent",
                border: `1px solid ${BORDER}`,
                padding: "6px 14px",
                borderRadius: 6,
                cursor: "pointer",
                transition: "all 0.2s",
              }}
              onMouseEnter={(e) => {
                e.currentTarget.style.borderColor = CRISIS_RED;
                e.currentTarget.style.color = CRISIS_RED;
              }}
              onMouseLeave={(e) => {
                e.currentTarget.style.borderColor = BORDER;
                e.currentTarget.style.color = INK;
              }}
            >
              {t.n}
            </button>
          ))}
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 24 }}>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 12,
              borderLeft: `1px solid ${BORDER}`,
              paddingLeft: 20,
            }}
          >
            <CustomUserMenu user={user} />
          </div>
        </div>
      </nav>

      {/* ── MAIN CONTENT ─────────────────────────────────────────────── */}
      <div style={{ maxWidth: 1000, margin: "0 auto" }}>
        <div style={{ textAlign: "center", marginBottom: 48 }}>
          <h1
            style={{
              fontSize: 42,
              fontWeight: 800,
              letterSpacing: "-1px",
              margin: "0 0 12px 0",
              color: "#ffffff",
            }}
          >
            Debug <span style={{ color: CRISIS_RED }}>Assistant</span>
          </h1>
          <p
            style={{
              color: INK,
              fontSize: 16,
              margin: 0,
              maxWidth: 600,
              marginInline: "auto",
            }}
          >
            Feed your terminal crashes and broken application contexts. Trace
            runtime stack memory execution flags instantly.
          </p>
        </div>

        {/* Input Console */}
        <div
          style={{
            background: PANEL_BG,
            borderRadius: 16,
            border: `1px solid ${BORDER}`,
            padding: "32px",
            marginBottom: 48,
            boxShadow: "0 24px 48px rgba(0,0,0,0.2)",
          }}
        >
          <form
            onSubmit={handleAnalyze}
            style={{ display: "flex", flexDirection: "column", gap: 16 }}
          >
            <div style={{ display: "flex", gap: 16 }}>
              <div style={{ flex: 1 }}>
                <input
                  type="text"
                  aria-label="Error description"
                  placeholder="Error log string prompt summary (e.g. TypeError: cannot read...)"
                  value={errorLog}
                  onChange={(e) => setErrorLog(e.target.value)}
                  style={{
                    width: "100%",
                    background: "#111",
                    border: `1px solid ${BORDER}`,
                    borderRadius: 6,
                    padding: "12px 16px",
                    color: "#fff",
                    ...F,
                    fontSize: 13,
                    outline: "none",
                  }}
                  required
                />
              </div>

              <div>
                <select
                  aria-label="Programming language"
                  value={language}
                  onChange={(e) => setLanguage(e.target.value)}
                  style={{
                    width: 200,
                    background: "#111",
                    border: `1px solid ${BORDER}`,
                    borderRadius: 6,
                    padding: "12px 16px",
                    color: "#fff",
                    ...F,
                    fontSize: 12,
                    outline: "none",
                    cursor: "pointer",
                  }}
                >
                  <option value="">Auto-detect Language</option>
                  <option value="JavaScript">JavaScript</option>
                  <option value="TypeScript">TypeScript</option>
                  <option value="Python">Python</option>
                  <option value="Java">Java</option>
                  <option value="C++">C++</option>
                  <option value="Rust">Rust</option>
                  <option value="Go">Go</option>
                  <option value="SQL">SQL</option>
                </select>
              </div>
            </div>

            <div style={{ position: "relative" }}>
              <textarea
                aria-label="Code context"
                placeholder="// Paste the underlying script code context here..."
                value={code}
                onChange={(e) => setCode(e.target.value)}
                style={{
                  width: "100%",
                  height: 240,
                  background: "#0e0e0e",
                  border: `1px solid ${BORDER}`,
                  borderRadius: 8,
                  padding: "20px",
                  color: "#4ade80",
                  ...F,
                  fontSize: 13,
                  outline: "none",
                  resize: "vertical",
                  lineHeight: 1.6,
                }}
              />
            </div>

            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: 16,
                marginTop: 8,
              }}
            >
              <button
                type="submit"
                disabled={loading}
                style={{
                  background: CRISIS_RED,
                  color: "#fff",
                  fontWeight: 800,
                  fontSize: 13,
                  ...F,
                  padding: "14px 28px",
                  borderRadius: 8,
                  border: "none",
                  cursor: loading ? "wait" : "pointer",
                  opacity: loading ? 0.7 : 1,
                  transition: "all 0.2s cubic-bezier(0.4, 0, 0.2, 1)",
                  transform: "translateY(0)",
                  boxShadow: "none",
                }}
                onMouseEnter={(e) => {
                  if (!loading) {
                    e.currentTarget.style.transform = "translateY(-2px)";
                    e.currentTarget.style.boxShadow = `0 8px 24px ${CRISIS_RED}60`;
                  }
                }}
                onMouseLeave={(e) => {
                  if (!loading) {
                    e.currentTarget.style.transform = "translateY(0)";
                    e.currentTarget.style.boxShadow = "none";
                  }
                }}
              >
                {loading
                  ? "[ RUNNING DIAGNOSTICS... ]"
                  : "[ REPAIR RUNTIME ERROR → ]"}
              </button>
            </div>
          </form>
          {error && (
            <div
              role="alert"
              style={{ ...F, fontSize: 12, color: CRISIS_RED, marginTop: 16 }}
            >
              Telemetry Fault: {error}
            </div>
          )}
        </div>

        {result && (
          <div
            style={{
              background: PANEL_BG,
              borderRadius: 16,
              border: `1px solid ${BORDER}`,
              overflow: "hidden",
              marginBottom: 60,
            }}
          >
            <div
              style={{
                display: "flex",
                borderBottom: `1px solid ${BORDER}`,
                background: "#181817",
                overflowX: "auto",
              }}
            >
              {TABS.map((tab) => (
                <button
                  key={tab.id}
                  onClick={() => setActiveTab(tab.id)}
                  style={{
                    background: "transparent",
                    border: "none",
                    padding: "16px 24px",
                    cursor: "pointer",
                    ...F,
                    fontSize: 12,
                    fontWeight: 700,
                    textTransform: "uppercase",
                    letterSpacing: "0.05em",
                    color: activeTab === tab.id ? CRISIS_RED : INK,
                    borderBottom:
                      activeTab === tab.id
                        ? `2px solid ${CRISIS_RED}`
                        : "2px solid transparent",
                    transition: "all 0.2s",
                  }}
                >
                  {tab.label}
                </button>
              ))}
            </div>

            <div style={{ padding: 32 }}>
              {activeTab === "overview" && (
                <div>
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 16,
                      marginBottom: 20,
                    }}
                  >
                    <h3 style={{ fontSize: 20, fontWeight: 700, margin: 0 }}>
                      Root Cause Analysis
                    </h3>
                    <div
                      style={{
                        ...F,
                        fontSize: 11,
                        background: "rgba(255,95,87,0.1)",
                        border: `1px solid ${CRISIS_RED}`,
                        color: CRISIS_RED,
                        padding: "2px 10px",
                        borderRadius: 4,
                      }}
                    >
                      CONFIDENCE: {result.confidence}%
                    </div>
                  </div>
                  <p
                    style={{ color: "#d1d1d1", lineHeight: 1.8, fontSize: 15 }}
                  >
                    {result.rootCause}
                  </p>
                </div>
              )}

              {activeTab === "explanation" && (
                <div>
                  <h3
                    style={{ fontSize: 20, fontWeight: 700, marginBottom: 20 }}
                  >
                    Diagnostic Telemetry Notes
                  </h3>
                  <div
                    style={{
                      display: "flex",
                      flexDirection: "column",
                      gap: 14,
                    }}
                  >
                    {result.technicalExplanation?.map((item, idx) => (
                      <div
                        key={idx}
                        style={{
                          background: "#111",
                          border: `1px solid ${BORDER}`,
                          padding: "16px 20px",
                          borderRadius: 8,
                          color: "#d1d1d1",
                          fontSize: 14,
                          lineHeight: 1.6,
                        }}
                      >
                        ⚡ {item}
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {activeTab === "fixed_code" && (
                <div>
                  <h3
                    style={{ fontSize: 20, fontWeight: 700, marginBottom: 16 }}
                  >
                    Resolved Code Block
                  </h3>
                  {result.fixedCode ? (
                    <div
                      style={{
                        background: "#0e0e0e",
                        border: `1px solid ${BORDER}`,
                        padding: 24,
                        borderRadius: 12,
                        position: "relative",
                      }}
                    >
                      <pre
                        style={{
                          ...F,
                          color: SUCCESS_GREEN,
                          fontSize: 13,
                          margin: 0,
                          overflowX: "auto",
                          lineHeight: 1.6,
                        }}
                      >
                        {result.fixedCode}
                      </pre>
                    </div>
                  ) : (
                    <p
                      style={{ color: INK, fontSize: 14, fontStyle: "italic" }}
                    >
                      No script replacements required to apply this remediation
                      path.
                    </p>
                  )}
                </div>
              )}

              {activeTab === "prevention" && (
                <div>
                  <h3
                    style={{ fontSize: 20, fontWeight: 700, marginBottom: 20 }}
                  >
                    Refactoring Guidelines
                  </h3>
                  <div
                    style={{
                      display: "flex",
                      flexDirection: "column",
                      gap: 12,
                    }}
                  >
                    {result.prevention?.map((tip, idx) => (
                      <div
                        key={idx}
                        style={{
                          background: "rgba(255, 95, 87, 0.03)",
                          borderLeft: `3px solid ${CRISIS_RED}`,
                          padding: "16px 20px",
                          color: "#d1d1d1",
                          fontSize: 15,
                          lineHeight: 1.6,
                        }}
                      >
                        ✔ {tip}
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
};

export default DebugAssistant;
