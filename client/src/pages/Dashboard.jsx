import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { onAuthStateChanged } from "firebase/auth";
import { auth } from "../firebase";
import NavLogo from "../components/NavLogo";
import CustomUserMenu from "../components/CustomUserMenu";

const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || "https://stackpilot-oom6.onrender.com";
const ANALYTICS_REFRESH_INTERVAL_MS = 60_000;
const TRANSIENT_RETRY_DELAY_MS = 250;

const isTransientHttpStatus = (status) =>
  status === 500 || status === 502 || status === 503 || status === 504;

const waitWithAbort = (ms, signal) =>
  new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });

class SafeToolError extends Error {}

const getAuthUid = (user) =>
  user && typeof user.uid === "string" && user.uid.trim().length > 0
    ? user.uid
    : null;

const isPlainObject = (value) =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

const isOptionalString = (value) =>
  value === undefined || value === null || typeof value === "string";

const isValidAnalyticsPayload = (data) => {
  if (!isPlainObject(data)) return false;
  if (!Array.isArray(data.time_series_7d)) return false;
  if (
    !data.time_series_7d.every(
      (item) =>
        isPlainObject(item) &&
        typeof item.day === "string" &&
        typeof item.total === "number" &&
        Number.isFinite(item.total) &&
        item.total >= 0,
    )
  ) {
    return false;
  }

  if (!Array.isArray(data.telemetry_stream)) return false;
  if (
    !data.telemetry_stream.every(
      (item) =>
        isPlainObject(item) &&
        typeof item.tool === "string" &&
        isOptionalString(item.input_summary),
    )
  ) {
    return false;
  }

  if (!isPlainObject(data.metrics)) return false;
  const { metrics } = data;
  return (
    typeof metrics.favorite_assistant === "string" &&
    typeof metrics.workspace_momentum === "string" &&
    isOptionalString(metrics.streak_count) &&
    isOptionalString(metrics.avg_latency) &&
    isOptionalString(metrics.optimization_yield)
  );
};

const TOOL_DISPLAY_LABELS = {
  "repository-copilot": "Repo Copilot",
  "debug-assistant": "Debug Assistant",
  "code-explain": "Code Explain",
  "review-resume": "Resume Review",
  neoshell: "Shell Assistant",
};

const formatToolDisplayName = (rawTool) => {
  if (typeof rawTool !== "string") return "";
  const trimmed = rawTool.trim();
  const mapped = TOOL_DISPLAY_LABELS[trimmed.toLowerCase()];
  if (mapped) return mapped;
  return trimmed.replace(/-/g, " ");
};

const formatTelemetryTime = (createdAt) => {
  if (!createdAt) return "";
  const parsed = new Date(createdAt);
  if (Number.isNaN(parsed.getTime())) return "—";
  return parsed.toLocaleTimeString("en-IN", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    timeZone: "Asia/Kolkata",
  });
};

const Dashboard = () => {
  const navigate = useNavigate();
  const [user, setUser] = useState(null);
  const [analytics, setAnalytics] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [slowLoad, setSlowLoad] = useState(false);

  const isMountedRef = useRef(false);
  const userRef = useRef(null);
  const authUidRef = useRef(undefined);
  const authSessionRef = useRef(1);
  const activeControllerRef = useRef(null);

  useLayoutEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      if (activeControllerRef.current) {
        activeControllerRef.current.abort();
        activeControllerRef.current = null;
      }
    };
  }, []);

  // Effect 1: listen to Firebase auth state
  useEffect(() => {
    let isActiveSubscription = true;
    document.title = "StackPilot - Dashboard";
    const unsub = onAuthStateChanged(auth, (firebaseUser) => {
      if (!isActiveSubscription || !isMountedRef.current) return;
      const nextUid = getAuthUid(firebaseUser);
      userRef.current = nextUid ? firebaseUser : null;

      if (authUidRef.current === undefined) {
        authUidRef.current = nextUid;
        setUser(firebaseUser);
        setLoading(Boolean(nextUid));
        return;
      }

      if (authUidRef.current !== nextUid) {
        authUidRef.current = nextUid;
        authSessionRef.current += 1;
        if (activeControllerRef.current) {
          activeControllerRef.current.abort();
          activeControllerRef.current = null;
        }
        setAnalytics(null);
        setError(null);
        setSlowLoad(false);
        setLoading(Boolean(nextUid));
      }
      setUser(firebaseUser);
    });
    return () => {
      isActiveSubscription = false;
      unsub();
    };
  }, []);

  const userUid = getAuthUid(user);

  // Effect 2: sync + fetch analytics (with 1 bounded transient retry and 60s auto-refresh)
  useEffect(() => {
    if (!userUid) return undefined;

    const activeUser = userRef.current;
    const sessionId = authSessionRef.current;
    let fetchInProgress = false;
    let syncedThisSession = false;

    const runAnalyticsFetch = async ({ isBackgroundRefresh = false } = {}) => {
      if (
        fetchInProgress ||
        !isMountedRef.current ||
        authSessionRef.current !== sessionId ||
        getAuthUid(auth.currentUser) !== userUid
      ) {
        return;
      }

      fetchInProgress = true;
      const controller = new AbortController();
      if (activeControllerRef.current) {
        activeControllerRef.current.abort();
      }
      activeControllerRef.current = controller;

      const isCurrent = () =>
        !controller.signal.aborted &&
        isMountedRef.current &&
        authSessionRef.current === sessionId &&
        getAuthUid(auth.currentUser) === userUid;

      const slowTimer = !isBackgroundRefresh
        ? setTimeout(() => {
            if (isCurrent()) setSlowLoad(true);
          }, 8000)
        : null;

      try {
        if (!isCurrent()) return;
        const currentUser = auth.currentUser;
        if (!currentUser || typeof currentUser.getIdToken !== "function") {
          throw new SafeToolError(
            "Authentication required. Please sign in to load analytics.",
          );
        }

        const idToken = await currentUser.getIdToken();
        if (!isCurrent()) return;

        if (typeof idToken !== "string" || !idToken.trim()) {
          throw new SafeToolError(
            "Authentication token unavailable. Please sign in again.",
          );
        }

        // Fire sync in background once per session mount — don't block analytics
        if (!isBackgroundRefresh && !syncedThisSession) {
          syncedThisSession = true;
          fetch(`${API_BASE_URL}/api/sync-user`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              id_token: idToken,
              email: activeUser?.email || "",
              name: activeUser?.displayName || "",
            }),
            signal: controller.signal,
          }).catch(() => {}); // intentionally silent
        }

        // Fetch analytics with at most 1 bounded retry on transient network/5xx errors
        let res = null;
        for (let attempt = 0; attempt < 2; attempt += 1) {
          try {
            res = await fetch(
              `${API_BASE_URL}/api/dashboard-analytics/${encodeURIComponent(userUid)}`,
              {
                headers: {
                  Authorization: `Bearer ${idToken}`,
                },
                signal: controller.signal,
              },
            );
          } catch (fetchErr) {
            if (fetchErr?.name === "AbortError" || !isCurrent()) return;
            if (attempt === 0) {
              await waitWithAbort(TRANSIENT_RETRY_DELAY_MS, controller.signal);
              if (!isCurrent()) return;
              continue;
            }
            throw fetchErr;
          }

          if (!isCurrent()) return;

          if (!res.ok && isTransientHttpStatus(res.status) && attempt === 0) {
            await waitWithAbort(TRANSIENT_RETRY_DELAY_MS, controller.signal);
            if (!isCurrent()) return;
            continue;
          }
          break;
        }

        if (!res || !isCurrent()) return;

        if (!res.ok) {
          if (res.status === 401) {
            throw new SafeToolError(
              "Authentication session expired or invalid. Please sign in again.",
            );
          }
          if (res.status === 403) {
            throw new SafeToolError("Access denied for dashboard analytics.");
          }
          throw new SafeToolError(
            "Unable to load dashboard analytics right now.",
          );
        }

        let payload;
        try {
          payload = await res.json();
        } catch {
          throw new SafeToolError(
            "Unable to load analytics data. Received an invalid server response.",
          );
        }

        if (!isCurrent()) return;

        if (!isValidAnalyticsPayload(payload)) {
          throw new SafeToolError(
            "Unable to load analytics data. Received an invalid server response.",
          );
        }

        clearTimeout(slowTimer);
        setAnalytics(payload);
        setError(null);
        setSlowLoad(false);
        setLoading(false);
      } catch (err) {
        clearTimeout(slowTimer);
        if (err?.name === "AbortError" || !isCurrent()) return;
        const message =
          err instanceof SafeToolError
            ? err.message
            : "Unable to load dashboard analytics right now.";
        if (!isBackgroundRefresh) {
          setAnalytics(null);
          setError(message);
          setLoading(false);
        } else if (err instanceof SafeToolError) {
          setError(message);
        }
      } finally {
        clearTimeout(slowTimer);
        fetchInProgress = false;
        if (activeControllerRef.current === controller) {
          activeControllerRef.current = null;
        }
      }
    };

    runAnalyticsFetch({ isBackgroundRefresh: false });
    const refreshInterval = setInterval(() => {
      runAnalyticsFetch({ isBackgroundRefresh: true });
    }, ANALYTICS_REFRESH_INTERVAL_MS);

    return () => {
      clearInterval(refreshInterval);
      if (activeControllerRef.current) {
        activeControllerRef.current.abort();
        activeControllerRef.current = null;
      }
    };
  }, [userUid]);

  const F = { fontFamily: "'DM Mono', monospace" };
  const BG = "#252523";
  const PANEL_BG = "#1c1c1a";
  const INK = "#efefdc";
  const INK2 = "#c4ccc9";
  const BORDER = "#2a2a28";
  const TECH_BLUE = "#395aa6";

  // ✅ Only block on loading — not on empty analytics
  if (loading) {
    return (
      <div
        style={{
          background: "#252523",
          minHeight: "100vh",
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          justifyContent: "center",
          gap: 12,
          fontFamily: "'DM Mono', monospace",
        }}
      >
        <svg
          width="18"
          height="18"
          viewBox="0 0 24 24"
          fill="none"
          stroke="#0b880d"
          strokeWidth="2"
          style={{ animation: "spin 0.8s linear infinite" }}
        >
          <style>{`@keyframes spin { to { transform: rotate(360deg); } }`}</style>
          <path d="M12 2v4M12 18v4M4.93 4.93l2.83 2.83M16.24 16.24l2.83 2.83M2 12h4M18 12h4M4.93 19.07l2.83-2.83M16.24 7.76l2.83-2.83" />
        </svg>
        <div style={{ color: "#0b880d", fontSize: 13 }}>
          {slowLoad
            ? "Backend waking up... (~30s on first load)"
            : "LOADING WORKSPACE..."}
        </div>
      </div>
    );
  }

  // ✅ Empty state — shown when analytics is null (new user, no sessions yet)
  const emptyAnalytics = {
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

  const data = analytics || emptyAnalytics;

  return (
    <div
      style={{
        fontFamily: "'Syne', sans-serif",
        background: BG,
        minHeight: "100vh",
        height: "100vh",
        overflowY: "auto",
        overflowX: "hidden",
        color: "#ffffff",
        padding: "0 24px 40px",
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
          marginBottom: 32,
        }}
      >
        <NavLogo />

        <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
          {[
            { n: "Repo Copilot", p: "/ai/repository-copilot" },
            { n: "Debug Assistant", p: "/ai/debug-assistant" },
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
                e.currentTarget.style.borderColor = TECH_BLUE;
                e.currentTarget.style.color = TECH_BLUE;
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
            <div style={{ textAlign: "right" }}>
              <div style={{ fontSize: 13, fontWeight: 700 }}>
                {user?.displayName || user?.email?.split("@")[0] || "Developer"}
              </div>
              <div
                style={{
                  ...F,
                  fontSize: 9,
                  color: "#00ff66",
                  background: "rgba(0,255,102,0.1)",
                  padding: "1px 6px",
                  borderRadius: 4,
                  display: "inline-block",
                  marginTop: 2,
                }}
              >
                DEVELOPER PRO
              </div>
            </div>
            <CustomUserMenu user={user} />
          </div>
        </div>
      </nav>

      <div style={{ maxWidth: 1400, margin: "0 auto" }}>
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            marginBottom: 28,
          }}
        >
          <div>
            <h1
              style={{
                fontSize: 32,
                fontWeight: 800,
                letterSpacing: "-1px",
                margin: -2,
                color: TECH_BLUE,
              }}
            >
              Workspace Velocity
            </h1>
            <p style={{ color: INK, fontSize: 14, margin: "4px 0 0 0" }}>
              Real-time telemetry and resource utilization tracking for
              workspace cluster.
            </p>
          </div>
          <div
            style={{
              ...F,
              fontSize: 11,
              color: "#4ade80",
              background: "rgba(74,222,128,0.06)",
              border: "1px solid rgba(74,222,128,0.2)",
              padding: "6px 14px",
              borderRadius: 100,
            }}
          >
            ● SYSTEM NOMINAL
          </div>
        </div>

        {error && (
          <div
            role="alert"
            style={{
              ...F,
              background: "rgba(239,68,68,0.08)",
              border: "1px solid rgba(239,68,68,0.28)",
              borderRadius: 8,
              padding: "10px 14px",
              color: "#fca5a5",
              fontSize: 12,
              marginBottom: 20,
            }}
          >
            {error}
          </div>
        )}

        <div
          style={{
            display: "grid",
            gridTemplateColumns: "1fr 360px",
            gap: 24,
            alignItems: "start",
          }}
        >
          {/* Chart */}
          <div
            style={{
              background: PANEL_BG,
              borderRadius: 12,
              border: `1px solid ${BORDER}`,
              padding: 24,
            }}
          >
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                marginBottom: 32,
              }}
            >
              <div>
                <h3 style={{ fontSize: 18, fontWeight: 700, margin: 0 }}>
                  Weekly Workspace Velocity
                </h3>
                <span style={{ ...F, fontSize: 11, color: INK2 }}>
                  Resource consumption across tool stack (7-day window)
                </span>
              </div>
              <div
                style={{
                  ...F,
                  fontSize: 10,
                  color: INK,
                  background: "#222",
                  padding: "4px 8px",
                  borderRadius: 4,
                  border: `1px solid ${BORDER}`,
                }}
              >
                AUTO-REFRESH: 60S
              </div>
            </div>

            <div
              style={{
                height: 220,
                display: "flex",
                alignItems: "flex-end",
                justifyContent: "space-between",
                padding: "0 20px",
                borderBottom: `1px solid ${BORDER}`,
                marginBottom: 16,
              }}
            >
              {data.time_series_7d.map((dayData, idx) => {
                const totalRuns = dayData.total || 0;
                const maxRuns = Math.max(
                  ...data.time_series_7d.map((d) => d.total || 0),
                  1,
                );
                const calculatedHeight =
                  totalRuns > 0 ? Math.max((totalRuns / maxRuns) * 180, 18) : 8;
                return (
                  <div
                    key={idx}
                    style={{
                      display: "flex",
                      flexDirection: "column",
                      alignItems: "center",
                      width: "10%",
                      gap: 8,
                    }}
                  >
                    <div
                      style={{
                        width: "100%",
                        height: calculatedHeight,
                        background: totalRuns > 0 ? TECH_BLUE : "#222220",
                        borderRadius: "4px 4px 0 0",
                        position: "relative",
                        transition: "all 0.3s ease",
                      }}
                    >
                      {totalRuns > 0 && (
                        <div
                          style={{
                            position: "absolute",
                            top: -22,
                            left: "50%",
                            transform: "translateX(-50%)",
                            ...F,
                            fontSize: 10,
                            color: TECH_BLUE,
                          }}
                        >
                          {totalRuns}
                        </div>
                      )}
                    </div>
                    <span
                      style={{ ...F, fontSize: 11, color: INK2, marginTop: 8 }}
                    >
                      {dayData.day}
                    </span>
                  </div>
                );
              })}
            </div>

            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                marginTop: 24,
                paddingTop: 16,
                borderTop: `1px solid #222`,
              }}
            >
              <div style={{ display: "flex", gap: 32 }}>
                <div>
                  <div
                    style={{
                      ...F,
                      fontSize: 10,
                      color: INK2,
                      textTransform: "uppercase",
                    }}
                  >
                    Avg Execution Latency
                  </div>
                  <div
                    style={{
                      fontSize: 16,
                      fontWeight: 700,
                      color: "#4ade80",
                      marginTop: 2,
                    }}
                  >
                    {data.metrics.avg_latency || "—"}
                  </div>
                </div>
                <div>
                  <div
                    style={{
                      ...F,
                      fontSize: 10,
                      color: INK2,
                      textTransform: "uppercase",
                    }}
                  >
                    Tool Success Rate
                  </div>
                  <div
                    style={{
                      fontSize: 16,
                      fontWeight: 700,
                      color: TECH_BLUE,
                      marginTop: 2,
                    }}
                  >
                    {data.metrics.optimization_yield || "—"}
                  </div>
                </div>
              </div>
            </div>
          </div>

          {/* Right column */}
          <div style={{ display: "flex", flexDirection: "column", gap: 24 }}>
            {/* Favorite Assistant */}
            <div
              style={{
                background: PANEL_BG,
                borderRadius: 12,
                border: `1px solid ${BORDER}`,
                padding: 20,
              }}
            >
              <div
                style={{
                  ...F,
                  fontSize: 10,
                  color: INK2,
                  textTransform: "uppercase",
                  letterSpacing: "0.05em",
                }}
              >
                Favorite Assistant
              </div>
              <div
                style={{
                  fontSize: 20,
                  fontWeight: 800,
                  color: "#ffffff",
                  marginTop: 8,
                  display: "flex",
                  alignItems: "center",
                  gap: 10,
                }}
              >
                <div
                  style={{
                    width: 8,
                    height: 8,
                    background: TECH_BLUE,
                    borderRadius: "50%",
                  }}
                />
                {formatToolDisplayName(
                  data.metrics.favorite_assistant.split(" (")[0],
                )}
              </div>
              <div style={{ ...F, fontSize: 12, color: INK, marginTop: 4 }}>
                Responsible for dominant query volume.
              </div>
            </div>

            {/* Workspace Momentum */}
            <div
              style={{
                background: PANEL_BG,
                borderRadius: 12,
                border: `1px solid ${BORDER}`,
                padding: 20,
              }}
            >
              <div
                style={{
                  ...F,
                  fontSize: 10,
                  color: INK2,
                  textTransform: "uppercase",
                }}
              >
                Workspace Momentum
              </div>
              <div
                style={{
                  fontSize: 28,
                  fontWeight: 800,
                  color: "#00ff66",
                  marginTop: 4,
                  letterSpacing: "-1px",
                }}
              >
                {data.metrics.workspace_momentum === "New activity"
                  ? "New activity"
                  : data.metrics.workspace_momentum.split(" ")[0]}
              </div>
              <div style={{ fontSize: 12, color: INK, marginTop: 2 }}>
                Tool runs in the past 7 days vs previous 7-day cycle.
              </div>
            </div>

            {/* Recent Telemetry */}
            <div
              style={{
                background: PANEL_BG,
                borderRadius: 12,
                border: `1px solid ${BORDER}`,
                padding: 20,
              }}
            >
              <div
                style={{
                  ...F,
                  fontSize: 10,
                  color: INK2,
                  textTransform: "uppercase",
                  marginBottom: 14,
                  letterSpacing: "0.05em",
                }}
              >
                Recent Telemetry
              </div>

              {data.telemetry_stream.length === 0 ? (
                <div
                  style={{
                    ...F,
                    fontSize: 12,
                    color: INK2,
                    textAlign: "center",
                    padding: "20px 0",
                  }}
                >
                  No sessions yet. Use a tool to see activity here.
                </div>
              ) : (
                <div
                  style={{ display: "flex", flexDirection: "column", gap: 12 }}
                >
                  {data.telemetry_stream.map((log, idx) => (
                    <div
                      key={idx}
                      style={{
                        background: "#131312",
                        border: `1px solid #222`,
                        borderRadius: 8,
                        padding: "10px 12px",
                      }}
                    >
                      <div
                        style={{
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          marginBottom: 6,
                        }}
                      >
                        <span
                          style={{
                            ...F,
                            fontSize: 11,
                            fontWeight: 700,
                            color: TECH_BLUE,
                            textTransform: "uppercase",
                          }}
                        >
                          {formatToolDisplayName(log.tool)}
                        </span>
                        <span style={{ ...F, fontSize: 9, color: INK2 }}>
                          {formatTelemetryTime(log.created_at)}
                        </span>
                      </div>
                      <div
                        style={{
                          fontSize: 12,
                          color: "#dddddd",
                          whiteSpace: "nowrap",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                        }}
                      >
                        {log.input_summary ||
                          "Operational payload execution sequence dispatched."}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};

export default Dashboard;
