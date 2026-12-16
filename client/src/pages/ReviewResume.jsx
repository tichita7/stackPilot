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

const isPdfFile = (candidate) =>
  Boolean(
    candidate &&
      candidate instanceof Blob &&
      ((typeof candidate.name === "string" &&
        candidate.name.trim().toLowerCase().endsWith(".pdf")) ||
        candidate.type === "application/pdf"),
  );

const ReviewResume = () => {
  const [user, setUser] = useState(null);
  const navigate = useNavigate();

  const [file, setFile] = useState(null);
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
  const fileInputRef = useRef(null);

  const F = { fontFamily: "'DM Mono', monospace" };
  const BG = "#252523";
  const PANEL_BG = "#1c1c1a";
  const INK = "#efefdc";
  const BORDER = "#2a2a28";
  const GOLD_ACCENT = "#eab308";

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
    document.title = "StackPilot - Resume Review";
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
        setFile(null);
        if (fileInputRef.current) {
          fileInputRef.current.value = "";
        }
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

  const handleUpload = async (e) => {
    e?.preventDefault();
    if (activeRequestRef.current !== null) return;

    if (!file) {
      lastContentOwnerUidRef.current = getAuthUid(auth.currentUser);
      setResult(null);
      setError("Please select a PDF resume to analyze.");
      return;
    }

    if (!isPdfFile(file)) {
      lastContentOwnerUidRef.current = getAuthUid(auth.currentUser);
      setResult(null);
      setError("Unable to process this PDF. Please upload a valid, readable PDF document.");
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

      const formData = new FormData();
      formData.append("file", file);
      formData.append("id_token", idToken);

      const response = await fetch(
        `${API_BASE_URL}/api/review-resume`,
        {
          method: "POST",
          body: formData,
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
        if (response.status === 400) {
          const detail = typeof errData?.detail === "string" ? errData.detail.trim() : "";
          if (
            detail === "Invalid or unreadable PDF document." ||
            detail === "Password-protected PDF documents are not supported." ||
            detail === "PDF document contains no readable text. Please upload a text-based PDF." ||
            detail === "PDF document exceeds the maximum allowed page limit." ||
            detail === "This document does not appear to be a resume. Please upload a valid resume PDF."
          ) {
            throw new SafeToolError(detail);
          }
          throw new SafeToolError("Unable to process this PDF. Please upload a valid, readable PDF document.");
        }
        if (
          response.status === 413 &&
          (errData?.detail === "PDF file exceeds the maximum allowed size." ||
            errData?.detail === "Request payload exceeds the maximum allowed size.")
        ) {
          throw new SafeToolError(errData.detail);
        }
        if (
          response.status === 429 &&
          errData?.detail === "Rate limit exceeded. Please wait a moment and try again."
        ) {
          throw new SafeToolError(errData.detail);
        }
        if (response.status === 502) {
          const detail = typeof errData?.detail === "string" ? errData.detail.trim() : "";
          if (detail === "Unable to generate a valid resume analysis. Please try again.") {
            throw new SafeToolError(detail);
          }
          throw new SafeToolError("Unable to generate a valid resume analysis. Please try again.");
        }
        if (response.status === 500) {
          const detail = typeof errData?.detail === "string" ? errData.detail.trim() : "";
          if (detail === "Resume analysis service temporarily unavailable.") {
            throw new SafeToolError(detail);
          }
          throw new SafeToolError("Resume analysis service temporarily unavailable.");
        }
        throw new SafeToolError("Resume parsing service unavailable.");
      }

      const data = await response.json().catch(() => null);
      if (!isRequestCurrent()) return;

      if (!data || typeof data !== "object" || Array.isArray(data)) {
        throw new SafeToolError("Unable to generate a valid resume analysis. Please try again.");
      }

      // Backward-compatibility: legacy HTTP 200 failure payload check
      if (
        data.score === 0 &&
        Array.isArray(data.strengths) &&
        data.strengths.length === 0 &&
        Array.isArray(data.keywords) &&
        data.keywords.length === 0 &&
        Array.isArray(data.improvements) &&
        data.improvements.length === 1 &&
        typeof data.improvements[0] === "string" &&
        data.improvements[0] === "Processing failed cleanly. Retrying required."
      ) {
        throw new SafeToolError("Unable to generate a valid resume analysis. Please try again.");
      }

      // Validate numeric score (finite number in [0, 100])
      if (
        typeof data.score !== "number" ||
        Number.isNaN(data.score) ||
        !Number.isFinite(data.score) ||
        data.score < 0 ||
        data.score > 100
      ) {
        throw new SafeToolError("Unable to generate a valid resume analysis. Please try again.");
      }

      // Validate string arrays
      if (
        !Array.isArray(data.strengths) ||
        !data.strengths.every((item) => typeof item === "string")
      ) {
        throw new SafeToolError("Unable to generate a valid resume analysis. Please try again.");
      }

      if (
        !Array.isArray(data.improvements) ||
        !data.improvements.every((item) => typeof item === "string")
      ) {
        throw new SafeToolError("Unable to generate a valid resume analysis. Please try again.");
      }

      if (
        !Array.isArray(data.keywords) ||
        !data.keywords.every((item) => typeof item === "string")
      ) {
        throw new SafeToolError("Unable to generate a valid resume analysis. Please try again.");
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
          : "Resume parsing service unavailable.",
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
    { id: "overview", label: "Overview" },
    { id: "strengths", label: "Strengths" },
    { id: "improvements", label: "Improvements" },
    { id: "keywords", label: "ATS Keywords" },
  ];

  return (
    <div
      style={{
        background: BG,
        minHeight: "100vh",
        height: "100vh",
        overflowY: "auto",
        color: "#ffffff",
        padding: "0 24px 40px",
        fontFamily: "'Syne', sans-serif",
      }}
    >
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
            { n: "Debug Assistant", p: "/ai/debug-assistant" },
            { n: "Code Explain", p: "/ai/code-explain" },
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
                e.currentTarget.style.borderColor = GOLD_ACCENT;
                e.currentTarget.style.color = GOLD_ACCENT;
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

      <div style={{ maxWidth: 800, margin: "0 auto" }}>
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
            Resume <span style={{ color: GOLD_ACCENT }}>Review</span>
          </h1>
          <p style={{ color: INK, fontSize: 16, margin: 0 }}>
            ATS optimization and career-ready critique.
          </p>
        </div>

        <div
          style={{
            background: PANEL_BG,
            borderRadius: 16,
            border: `1px solid ${BORDER}`,
            padding: "40px",
            marginBottom: 48,
            textAlign: "center",
          }}
        >
          <form onSubmit={handleUpload}>
            <div style={{ marginBottom: 24 }}>
              <label
                style={{
                  cursor: "pointer",
                  display: "inline-block",
                  background: "#111",
                  border: `2px dashed ${BORDER}`,
                  padding: "32px 64px",
                  borderRadius: 12,
                  color: INK,
                  ...F,
                }}
              >
                {file ? file.name : "Click to upload PDF Resume"}
                <input
                  ref={fileInputRef}
                  type="file"
                  aria-label="Resume PDF"
                  accept=".pdf"
                  onChange={(e) => setFile(e.target.files?.[0] || null)}
                  style={{ display: "none" }}
                />
              </label>
            </div>
            <button
              type="submit"
              disabled={loading || !file}
              style={{
                background: GOLD_ACCENT,
                color: "#000",
                fontWeight: 800,
                fontSize: 13,
                ...F,
                padding: "14px 28px",
                borderRadius: 8,
                border: "none",
                cursor: loading ? "wait" : "pointer",
                opacity: loading || !file ? 0.5 : 1,
                transition: "all 0.2s",
              }}
            >
              {loading ? "SCANNING..." : "RUN ATS ANALYSIS →"}
            </button>
          </form>
          {error && (
            <div
              role="alert"
              style={{ ...F, fontSize: 12, color: "#ff5f57", marginTop: 16 }}
            >
              {error}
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
            }}
          >
            <div
              style={{
                display: "flex",
                borderBottom: `1px solid ${BORDER}`,
                background: "#181817",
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
                    color: activeTab === tab.id ? GOLD_ACCENT : INK,
                    borderBottom:
                      activeTab === tab.id
                        ? `2px solid ${GOLD_ACCENT}`
                        : "none",
                  }}
                >
                  {tab.label}
                </button>
              ))}
            </div>
            <div style={{ padding: 32 }}>
              {activeTab === "overview" && (
                <h1
                  style={{
                    fontSize: 48,
                    fontWeight: 800,
                    color: GOLD_ACCENT,
                    ...F,
                  }}
                >
                  {result.score}/100
                </h1>
              )}
              {activeTab === "strengths" &&
                result.strengths?.map((s, i) => (
                  <div key={i} style={{ padding: "12px 0", color: "#d1d1d1" }}>
                    ✔ {s}
                  </div>
                ))}
              {activeTab === "improvements" &&
                result.improvements?.map((s, i) => (
                  <div key={i} style={{ padding: "12px 0", color: "#d1d1d1" }}>
                    ✖ {s}
                  </div>
                ))}
              {activeTab === "keywords" && (
                <div style={{ display: "flex", flexWrap: "wrap", gap: 10 }}>
                  {result.keywords?.map((k, i) => (
                    <span
                      key={i}
                      style={{
                        background: "#222",
                        padding: "6px 12px",
                        borderRadius: 6,
                        ...F,
                        fontSize: 12,
                      }}
                    >
                      {k}
                    </span>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
};

export default ReviewResume;
