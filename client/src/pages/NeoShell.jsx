import { useState, useEffect, useLayoutEffect, useRef } from "react";
import { onAuthStateChanged } from "firebase/auth";
import { auth } from "../firebase";
import NavLogo from "../components/NavLogo";
import CustomUserMenu from "../components/CustomUserMenu";
import { useNavigate } from "react-router-dom";

const API_BASE_URL =
  import.meta.env.VITE_API_BASE_URL || "https://stackpilot-oom6.onrender.com";

class SafeToolError extends Error {}

const getAuthUid = (user) =>
  user && typeof user.uid === "string" && user.uid.trim().length > 0
    ? user.uid
    : null;

const SUPPORTED_OS = ["linux", "macos", "windows"];
const ALLOWED_SHELLS_BY_OS = {
  linux: ["bash", "sh", "zsh"],
  macos: ["zsh", "bash", "sh"],
  windows: ["powershell"],
};
const DEFAULT_SHELL_BY_OS = {
  linux: "bash",
  macos: "zsh",
  windows: "powershell",
};
const RISK_LEVELS = ["low", "medium", "high", "critical"];

const ALLOWED_AUTH_MESSAGES = [
  "Authentication token required. Please sign in.",
  "Firebase token has expired. Please sign in again.",
  "Invalid Firebase token.",
  "Invalid Firebase token: missing UID.",
  "Token verification unavailable.",
];

const RISK_BADGE_STYLES = {
  low: {
    label: "LOW RISK",
    color: "#4ade80",
    bg: "rgba(74, 222, 128, 0.12)",
    border: "rgba(74, 222, 128, 0.45)",
  },
  medium: {
    label: "MEDIUM RISK",
    color: "#facc15",
    bg: "rgba(250, 204, 21, 0.12)",
    border: "rgba(250, 204, 21, 0.45)",
  },
  high: {
    label: "HIGH RISK",
    color: "#fb923c",
    bg: "rgba(251, 146, 60, 0.14)",
    border: "rgba(251, 146, 60, 0.55)",
  },
  critical: {
    label: "CRITICAL RISK — BLOCKED",
    color: "#ff5f57",
    bg: "rgba(255, 95, 87, 0.14)",
    border: "rgba(255, 95, 87, 0.6)",
  },
};

const isValidNeoShellPayload = (data) => {
  if (!data || typeof data !== "object" || Array.isArray(data)) return false;
  if (
    typeof data.blocked !== "boolean" ||
    typeof data.requires_confirmation !== "boolean"
  ) {
    return false;
  }
  if (!SUPPORTED_OS.includes(data.target_os)) return false;
  if (!ALLOWED_SHELLS_BY_OS[data.target_os].includes(data.shell)) return false;
  if (!RISK_LEVELS.includes(data.risk_level)) return false;
  if (typeof data.explanation !== "string" || !data.explanation.trim()) {
    return false;
  }
  if (
    typeof data.command !== "string" ||
    typeof data.refusal_reason !== "string"
  ) {
    return false;
  }
  for (const field of ["breakdown", "safety_warnings", "alternatives"]) {
    if (
      !Array.isArray(data[field]) ||
      !data[field].every((item) => typeof item === "string")
    ) {
      return false;
    }
  }
  if (data.blocked) {
    if (
      data.command !== "" ||
      !data.refusal_reason.trim() ||
      data.risk_level !== "critical" ||
      data.alternatives.length > 0
    ) {
      return false;
    }
  } else {
    if (!data.command.trim() || data.risk_level === "critical") {
      return false;
    }
  }
  return true;
};

const NeoShell = () => {
  const [user, setUser] = useState(null);
  const navigate = useNavigate();

  const [task, setTask] = useState("");
  const [targetOs, setTargetOs] = useState("linux");
  const [shell, setShell] = useState("auto");
  const [context, setContext] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [result, setResult] = useState(null);
  const [activeTab, setActiveTab] = useState("explanation");
  const [highRiskAcknowledged, setHighRiskAcknowledged] = useState(false);
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState(null);

  const isMountedRef = useRef(false);
  const activeRequestRef = useRef(null);
  const requestCounterRef = useRef(0);
  const authSessionRef = useRef(1);
  const authUidRef = useRef(undefined);
  const lastContentOwnerUidRef = useRef(undefined);
  const copyTimerRef = useRef(null);

  useLayoutEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
      const active = activeRequestRef.current;
      if (active) {
        activeRequestRef.current = null;
        active.controller.abort();
      }
    };
  }, []);

  useEffect(() => {
    let isActiveSubscription = true;
    document.title = "StackPilot - Shell Assistant";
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
        setActiveTab("explanation");
        setHighRiskAcknowledged(false);
        setCopied(false);
        setCopyError(null);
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

  const F = { fontFamily: "'DM Mono', ui-monospace, SFMono-Regular, Menlo, Consolas, monospace" };
  const BG = "#252523";
  const PANEL_BG = "#1c1c1a";
  const INK = "#efefdc";
  const INK2 = "#c4ccc9";
  const BORDER = "#2a2a28";
  const SHELL_ACCENT = "#4ade80";

  const handleOsChange = (nextOs) => {
    setTargetOs(nextOs);
    if (
      shell !== "auto" &&
      !ALLOWED_SHELLS_BY_OS[nextOs]?.includes(shell)
    ) {
      setShell("auto");
    }
  };

  const handleGenerate = async (e) => {
    e?.preventDefault();
    if (activeRequestRef.current !== null) return;

    if (!task || !task.trim()) {
      lastContentOwnerUidRef.current = getAuthUid(auth.currentUser);
      setResult(null);
      setHighRiskAcknowledged(false);
      setCopied(false);
      setCopyError(null);
      setError("Command task description is required.");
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
    setHighRiskAcknowledged(false);
    setCopied(false);
    setCopyError(null);

    try {
      let idToken = "";
      try {
        idToken = await requestUser.getIdToken();
      } catch {
        if (!isRequestCurrent()) return;
        throw new SafeToolError(
          "Unable to verify your session. Please sign in again.",
        );
      }

      if (!isRequestCurrent()) return;

      if (typeof idToken !== "string" || !idToken.trim()) {
        throw new SafeToolError(
          "Authentication required. Please sign in again.",
        );
      }

      const response = await fetch(`${API_BASE_URL}/api/neoshell`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          task,
          target_os: targetOs,
          shell,
          context,
          id_token: idToken,
        }),
        signal: controller.signal,
      });

      if (!isRequestCurrent()) return;

      if (!response.ok) {
        const errData = await response.json().catch(() => null);
        if (!isRequestCurrent()) return;
        const detail =
          typeof errData?.detail === "string" ? errData.detail.trim() : "";

        if (response.status === 401) {
          if (ALLOWED_AUTH_MESSAGES.includes(detail)) {
            throw new SafeToolError(detail);
          }
          throw new SafeToolError(
            "Your session has expired or is invalid. Please sign in again.",
          );
        }
        if (
          response.status === 503 &&
          (detail === "Authentication verification temporarily unavailable." ||
            detail ===
              "Service is currently busy handling AI requests. Please try again shortly.")
        ) {
          throw new SafeToolError(detail);
        }
        if (response.status === 400) {
          if (
            detail === "Command task description is required." ||
            detail === "Invalid context specification." ||
            detail === "Invalid shell specification." ||
            detail.startsWith("Unsupported target OS") ||
            detail.startsWith("Unsupported shell") ||
            detail.startsWith("Target OS is required")
          ) {
            throw new SafeToolError(detail);
          }
          throw new SafeToolError("Invalid command request.");
        }
        if (
          response.status === 413 &&
          (detail === "Task description exceeds the maximum allowed length." ||
            detail === "Environment context exceeds the maximum allowed length." ||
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
          throw new SafeToolError(
            "Unable to generate a valid shell command response. Please try again.",
          );
        }
        if (response.status === 500) {
          throw new SafeToolError(
            "Shell Assistant service temporarily unavailable.",
          );
        }
        throw new SafeToolError("Backend connection failed.");
      }

      const data = await response.json().catch(() => null);
      if (!isRequestCurrent()) return;

      if (!isValidNeoShellPayload(data)) {
        throw new SafeToolError(
          "Unable to generate a valid shell command response. Please try again.",
        );
      }

      lastContentOwnerUidRef.current = ownerUid;
      setResult(data);
      setActiveTab(data.safety_warnings.length > 0 ? "safety" : "explanation");
    } catch (err) {
      if (!isRequestCurrent()) return;
      lastContentOwnerUidRef.current = ownerUid;
      setError(
        err instanceof SafeToolError
          ? err.message
          : "Backend connection failed.",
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

  const isBlocked = Boolean(
    result && (result.blocked || result.risk_level === "critical"),
  );
  const needsAcknowledgement = Boolean(
    result &&
      !isBlocked &&
      (result.risk_level === "high" || result.requires_confirmation),
  );
  const canCopy = Boolean(
    result &&
      !isBlocked &&
      result.command &&
      (!needsAcknowledgement || highRiskAcknowledged),
  );

  const handleCopyCommand = async (textToCopy = result?.command) => {
    if (!canCopy || typeof textToCopy !== "string" || !textToCopy.trim()) {
      return;
    }
    setCopyError(null);
    try {
      if (
        typeof navigator === "undefined" ||
        !navigator.clipboard ||
        typeof navigator.clipboard.writeText !== "function"
      ) {
        throw new Error("Clipboard unavailable");
      }
      await navigator.clipboard.writeText(textToCopy);
      if (!isMountedRef.current) return;
      setCopied(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => {
        if (isMountedRef.current) setCopied(false);
      }, 2000);
    } catch {
      if (isMountedRef.current) {
        setCopyError("Unable to access clipboard. Please copy the command manually.");
      }
    }
  };

  const TABS = [
    { id: "explanation", label: "Explanation & Breakdown" },
    { id: "safety", label: "Command Safety" },
    { id: "alternatives", label: "Alternative Commands" },
  ];

  const riskBadge = result
    ? RISK_BADGE_STYLES[result.risk_level] || RISK_BADGE_STYLES.medium
    : null;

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

        <div
          style={{
            display: "flex",
            alignItems: "center",
            flexWrap: "wrap",
            gap: 8,
          }}
        >
          {[
            { n: "Dashboard", p: "/ai" },
            { n: "Repo Copilot", p: "/ai/repository-copilot" },
            { n: "Debug Assistant", p: "/ai/debug-assistant" },
            { n: "Code Explain", p: "/ai/code-explain" },
            { n: "Resume Review", p: "/ai/review-resume" },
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
                e.currentTarget.style.borderColor = SHELL_ACCENT;
                e.currentTarget.style.color = SHELL_ACCENT;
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
        <div style={{ textAlign: "center", marginBottom: 40 }}>
          <h1
            style={{
              fontSize: 40,
              fontWeight: 800,
              letterSpacing: "-1px",
              margin: "0 0 12px 0",
              color: "#ffffff",
            }}
          >
            Shell <span style={{ color: SHELL_ACCENT }}>Assistant</span>
          </h1>
          <p
            style={{
              color: INK,
              fontSize: 15,
              margin: 0,
              maxWidth: 660,
              marginInline: "auto",
              lineHeight: 1.6,
            }}
          >
            Generate Linux, macOS, and Windows PowerShell commands from natural
            language with clear explanations and command safety checks.
            Commands are copy-only and never executed automatically.
          </p>
        </div>

        {/* Input Console */}
        <div
          style={{
            background: PANEL_BG,
            borderRadius: 16,
            border: `1px solid ${BORDER}`,
            padding: "32px",
            marginBottom: 32,
            boxShadow: "0 24px 48px rgba(0,0,0,0.2)",
          }}
        >
          <form
            onSubmit={handleGenerate}
            style={{ display: "flex", flexDirection: "column", gap: 16 }}
          >
            <div
              style={{
                display: "flex",
                flexWrap: "wrap",
                gap: 16,
                justifyContent: "flex-end",
              }}
            >
              <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                <label
                  htmlFor="shell-assistant-os"
                  style={{
                    ...F,
                    fontSize: 11,
                    color: INK2,
                    textTransform: "uppercase",
                    letterSpacing: "0.05em",
                  }}
                >
                  Operating System
                </label>
                <select
                  id="shell-assistant-os"
                  value={targetOs}
                  onChange={(e) => handleOsChange(e.target.value)}
                  style={{
                    minWidth: 200,
                    background: "#111",
                    border: `1px solid ${BORDER}`,
                    borderRadius: 6,
                    padding: "10px 16px",
                    color: "#fff",
                    ...F,
                    fontSize: 12,
                    outline: "none",
                    cursor: "pointer",
                  }}
                >
                  <option value="linux">Linux</option>
                  <option value="macos">macOS</option>
                  <option value="windows">Windows (PowerShell)</option>
                </select>
              </div>

              <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                <label
                  htmlFor="shell-assistant-shell"
                  style={{
                    ...F,
                    fontSize: 11,
                    color: INK2,
                    textTransform: "uppercase",
                    letterSpacing: "0.05em",
                  }}
                >
                  Shell
                </label>
                <select
                  id="shell-assistant-shell"
                  value={shell}
                  onChange={(e) => setShell(e.target.value)}
                  style={{
                    minWidth: 200,
                    background: "#111",
                    border: `1px solid ${BORDER}`,
                    borderRadius: 6,
                    padding: "10px 16px",
                    color: "#fff",
                    ...F,
                    fontSize: 12,
                    outline: "none",
                    cursor: "pointer",
                  }}
                >
                  <option value="auto">
                    Auto ({DEFAULT_SHELL_BY_OS[targetOs]})
                  </option>
                  {ALLOWED_SHELLS_BY_OS[targetOs].map((shOption) => (
                    <option key={shOption} value={shOption}>
                      {shOption}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <textarea
              aria-label="Command task description"
              placeholder="Describe the command you need (e.g., find all .log files modified more than 7 days ago)..."
              value={task}
              onChange={(e) => setTask(e.target.value)}
              style={{
                width: "100%",
                height: 140,
                background: "#0e0e0e",
                border: `1px solid ${BORDER}`,
                borderRadius: 8,
                padding: "16px 20px",
                color: INK,
                ...F,
                fontSize: 13,
                outline: "none",
                resize: "vertical",
                lineHeight: 1.6,
              }}
              required
            />

            <input
              type="text"
              aria-label="Environment context (optional)"
              placeholder="Optional context (e.g., Ubuntu 24.04, PowerShell 5.1, git repo) — avoid pasting secrets"
              value={context}
              onChange={(e) => setContext(e.target.value)}
              style={{
                width: "100%",
                background: "#0e0e0e",
                border: `1px solid ${BORDER}`,
                borderRadius: 8,
                padding: "12px 16px",
                color: INK2,
                ...F,
                fontSize: 12,
                outline: "none",
              }}
            />

            <div
              style={{
                display: "flex",
                flexWrap: "wrap",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 12,
                marginTop: 4,
              }}
            >
              <button
                type="submit"
                disabled={loading}
                style={{
                  background: SHELL_ACCENT,
                  color: "#0e0e0e",
                  fontWeight: 800,
                  fontSize: 13,
                  ...F,
                  padding: "14px 28px",
                  borderRadius: 8,
                  border: "none",
                  cursor: loading ? "wait" : "pointer",
                  opacity: loading ? 0.7 : 1,
                  transition: "all 0.2s cubic-bezier(0.4, 0, 0.2, 1)",
                }}
              >
                {loading ? "[ GENERATING... ]" : "[ GENERATE COMMAND → ]"}
              </button>

              <span style={{ ...F, fontSize: 11, color: INK2 }}>
                Do not paste passwords, tokens, or secrets into prompts.
              </span>
            </div>
          </form>

          {error && (
            <div
              role="alert"
              style={{ ...F, fontSize: 12, color: "#ff5f57", marginTop: 16 }}
            >
              Error: {error}
            </div>
          )}
        </div>

        {/* Safety Notice */}
        <div
          style={{
            ...F,
            fontSize: 11,
            color: INK2,
            background: "rgba(255, 255, 255, 0.03)",
            border: `1px solid ${BORDER}`,
            borderRadius: 10,
            padding: "12px 16px",
            marginBottom: 24,
            lineHeight: 1.6,
          }}
        >
          AI-generated commands may contain errors. Always review commands before
          running them. Shell Assistant never executes commands.
        </div>

        {/* Output Results */}
        {result && (
          <div
            style={{
              background: PANEL_BG,
              borderRadius: 16,
              border: `1px solid ${isBlocked ? "#ff5f57" : BORDER}`,
              overflow: "hidden",
              marginBottom: 60,
            }}
          >
            {/* Command / Refusal Header */}
            <div
              style={{
                padding: 24,
                borderBottom: `1px solid ${BORDER}`,
                background: "#141413",
              }}
            >
              <div
                style={{
                  display: "flex",
                  flexWrap: "wrap",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 12,
                  marginBottom: 16,
                }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                  <span
                    style={{
                      ...F,
                      fontSize: 11,
                      padding: "4px 10px",
                      borderRadius: 6,
                      background: "#1f1f1d",
                      border: `1px solid ${BORDER}`,
                      color: INK,
                      textTransform: "uppercase",
                    }}
                  >
                    {result.target_os} · {result.shell}
                  </span>
                  {riskBadge && (
                    <span
                      style={{
                        ...F,
                        fontSize: 11,
                        fontWeight: 700,
                        padding: "4px 10px",
                        borderRadius: 6,
                        color: riskBadge.color,
                        background: riskBadge.bg,
                        border: `1px solid ${riskBadge.border}`,
                      }}
                    >
                      {riskBadge.label}
                    </span>
                  )}
                </div>

                {isBlocked ? (
                  <button
                    type="button"
                    disabled
                    aria-label="Copy command disabled"
                    style={{
                      ...F,
                      fontSize: 12,
                      fontWeight: 700,
                      padding: "8px 16px",
                      borderRadius: 6,
                      border: "1px solid rgba(255, 95, 87, 0.45)",
                      background: "rgba(255, 95, 87, 0.1)",
                      color: "#ff5f57",
                      cursor: "not-allowed",
                      opacity: 0.8,
                    }}
                  >
                    Copy Disabled (Blocked)
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => handleCopyCommand(result.command)}
                    disabled={!canCopy}
                    aria-label="Copy command"
                    style={{
                      ...F,
                      fontSize: 12,
                      fontWeight: 700,
                      padding: "8px 16px",
                      borderRadius: 6,
                      border: `1px solid ${canCopy ? SHELL_ACCENT : BORDER}`,
                      background: canCopy ? "rgba(74, 222, 128, 0.12)" : "#1f1f1d",
                      color: canCopy ? SHELL_ACCENT : INK2,
                      cursor: canCopy ? "pointer" : "not-allowed",
                      opacity: canCopy ? 1 : 0.6,
                    }}
                  >
                    {copied ? "Copied!" : "Copy Command"}
                  </button>
                )}
              </div>

              {isBlocked ? (
                <div
                  role="alert"
                  style={{
                    background: "rgba(255, 95, 87, 0.08)",
                    border: "1px solid rgba(255, 95, 87, 0.45)",
                    borderRadius: 10,
                    padding: 18,
                    color: "#fecaca",
                    ...F,
                    fontSize: 13,
                    lineHeight: 1.6,
                  }}
                >
                  <div style={{ fontWeight: 700, marginBottom: 6, color: "#ff5f57" }}>
                    Command Blocked by Safety Policy
                  </div>
                  <div>{result.refusal_reason}</div>
                </div>
              ) : (
                <>
                  <div
                    style={{
                      background: "#0e0e0e",
                      border: `1px solid ${BORDER}`,
                      borderRadius: 10,
                      padding: 18,
                    }}
                  >
                    <pre
                      style={{
                        ...F,
                        color: SHELL_ACCENT,
                        fontSize: 14,
                        margin: 0,
                        overflowX: "auto",
                        whiteSpace: "pre-wrap",
                        wordBreak: "break-word",
                        lineHeight: 1.6,
                      }}
                    >
                      <code>{result.command}</code>
                    </pre>
                  </div>

                  {needsAcknowledgement && (
                    <div
                      role="alert"
                      style={{
                        marginTop: 14,
                        background: "rgba(251, 146, 60, 0.08)",
                        border: "1px solid rgba(251, 146, 60, 0.45)",
                        borderRadius: 8,
                        padding: "12px 16px",
                      }}
                    >
                      <label
                        style={{
                          display: "flex",
                          alignItems: "center",
                          gap: 10,
                          cursor: "pointer",
                          ...F,
                          fontSize: 12,
                          color: "#fed7aa",
                        }}
                      >
                        <input
                          type="checkbox"
                          checked={highRiskAcknowledged}
                          onChange={(e) =>
                            setHighRiskAcknowledged(e.target.checked)
                          }
                        />
                        <span>
                          I understand this high-risk command can modify or
                          delete files or system state, and I will review it
                          before running.
                        </span>
                      </label>
                    </div>
                  )}

                  {copyError && (
                    <div
                      role="alert"
                      style={{
                        ...F,
                        fontSize: 12,
                        color: "#ff5f57",
                        marginTop: 10,
                      }}
                    >
                      {copyError}
                    </div>
                  )}
                </>
              )}
            </div>

            {/* Tabs */}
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
                  type="button"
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
                    color: activeTab === tab.id ? SHELL_ACCENT : INK,
                    borderBottom:
                      activeTab === tab.id
                        ? `2px solid ${SHELL_ACCENT}`
                        : "2px solid transparent",
                    transition: "all 0.2s",
                  }}
                >
                  {tab.label}
                </button>
              ))}
            </div>

            <div style={{ padding: 32 }}>
              {activeTab === "explanation" && (
                <div>
                  <h3
                    style={{ fontSize: 20, fontWeight: 700, marginBottom: 14 }}
                  >
                    Command Explanation
                  </h3>
                  <p
                    style={{
                      color: "#d1d1d1",
                      lineHeight: 1.8,
                      fontSize: 15,
                      marginBottom: 24,
                    }}
                  >
                    {result.explanation}
                  </p>

                  {result.breakdown.length > 0 && (
                    <div
                      style={{
                        display: "flex",
                        flexDirection: "column",
                        gap: 12,
                      }}
                    >
                      {result.breakdown.map((step, idx) => (
                        <div
                          key={idx}
                          style={{
                            background: "#111",
                            border: `1px solid ${BORDER}`,
                            padding: 16,
                            borderRadius: 8,
                            display: "flex",
                            gap: 16,
                          }}
                        >
                          <div
                            style={{
                              color: SHELL_ACCENT,
                              ...F,
                              fontSize: 14,
                              fontWeight: 800,
                            }}
                          >
                            {String(idx + 1).padStart(2, "0")}
                          </div>
                          <div
                            style={{
                              color: "#d1d1d1",
                              fontSize: 14,
                              lineHeight: 1.6,
                            }}
                          >
                            {step}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {activeTab === "safety" && (
                <div>
                  <h3
                    style={{ fontSize: 20, fontWeight: 700, marginBottom: 16 }}
                  >
                    Command Safety
                  </h3>
                  {result.safety_warnings.length === 0 ? (
                    <p style={{ color: INK2, fontSize: 14, ...F }}>
                      No obvious risks detected.
                    </p>
                  ) : (
                    <div
                      style={{
                        display: "flex",
                        flexDirection: "column",
                        gap: 12,
                      }}
                    >
                      {result.safety_warnings.map((warning, idx) => (
                        <div
                          key={idx}
                          style={{
                            background: "rgba(255, 95, 87, 0.06)",
                            borderLeft: `3px solid ${
                              isBlocked ? "#ff5f57" : "#fb923c"
                            }`,
                            padding: "14px 18px",
                            color: "#e5e7eb",
                            fontSize: 14,
                            lineHeight: 1.6,
                          }}
                        >
                          {warning}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {activeTab === "alternatives" && (
                <div>
                  <h3
                    style={{ fontSize: 20, fontWeight: 700, marginBottom: 16 }}
                  >
                    Alternative Commands
                  </h3>
                  {result.alternatives.length === 0 ? (
                    <p style={{ color: INK2, fontSize: 14, ...F }}>
                      No alternative commands available.
                    </p>
                  ) : (
                    <div
                      style={{
                        display: "flex",
                        flexDirection: "column",
                        gap: 12,
                      }}
                    >
                      {result.alternatives.map((altCmd, idx) => (
                        <div
                          key={idx}
                          style={{
                            background: "#111",
                            border: `1px solid ${BORDER}`,
                            borderRadius: 8,
                            padding: "14px 18px",
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "space-between",
                            gap: 12,
                          }}
                        >
                          <code
                            style={{
                              ...F,
                              fontSize: 13,
                              color: SHELL_ACCENT,
                              wordBreak: "break-word",
                            }}
                          >
                            {altCmd}
                          </code>
                          <button
                            type="button"
                            disabled={!canCopy}
                            onClick={() => handleCopyCommand(altCmd)}
                            style={{
                              ...F,
                              fontSize: 11,
                              padding: "6px 12px",
                              borderRadius: 6,
                              border: `1px solid ${BORDER}`,
                              background: "transparent",
                              color: canCopy ? INK : INK2,
                              cursor: canCopy ? "pointer" : "not-allowed",
                              opacity: canCopy ? 1 : 0.5,
                              flexShrink: 0,
                            }}
                          >
                            Copy
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
};

export default NeoShell;
