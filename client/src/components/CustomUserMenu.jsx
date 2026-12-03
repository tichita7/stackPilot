import { useState, useRef, useEffect, useLayoutEffect } from "react";
import { signOut } from "firebase/auth";
import { auth } from "../firebase";
import { useNavigate } from "react-router-dom";

const INK = "#F5F2EB";
const INK2 = "#9b9b98";
const BORDER = "#2a2a28";
const ACCENT = "#E8572A";

const getTriggerName = (displayName) => {
  if (typeof displayName !== "string") {
    return "User";
  }
  return displayName.trim().split(/\s+/)[0] || "User";
};

const getAuthIdentity = (user) => {
  if (!user) return null;
  if (typeof user.uid === "string" && user.uid.length > 0) {
    return `uid:${user.uid}`;
  }
  if (typeof user.email === "string" && user.email.trim().length > 0) {
    return `email:${user.email.trim()}`;
  }
  return "user:anonymous";
};

const getFirstChar = (str) => {
  if (!str) return "";
  const chars = Array.from(str);
  return chars[0] || "";
};

const getInitials = (displayName, email) => {
  if (typeof displayName === "string" && displayName.trim().length > 0) {
    const parts = displayName.trim().split(/\s+/);
    if (parts.length >= 2 && parts[0] && parts[parts.length - 1]) {
      const first = getFirstChar(parts[0]);
      const last = getFirstChar(parts[parts.length - 1]);
      const combined = (first + last).toUpperCase();
      return Array.from(combined).slice(0, 2).join("");
    }
    const first = getFirstChar(parts[0]);
    const single = first.toUpperCase();
    return Array.from(single).slice(0, 2).join("");
  }
  if (typeof email === "string" && email.trim().length > 0) {
    const first = getFirstChar(email.trim());
    return Array.from(first.toUpperCase()).slice(0, 2).join("");
  }
  return "U";
};

const CustomUserMenu = ({ user }) => {
  const [open, setOpen] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [signOutError, setSignOutError] = useState(null);
  const ref = useRef();
  const isMountedRef = useRef(false);
  const activeOpRef = useRef(null);
  const opCounterRef = useRef(0);
  const navigate = useNavigate();

  const authIdentity = getAuthIdentity(user);
  const [prevAuthIdentity, setPrevAuthIdentity] = useState(authIdentity);
  const [sessionCounter, setSessionCounter] = useState(() =>
    authIdentity ? 1 : 0,
  );
  const [activeSessionId, setActiveSessionId] = useState(() =>
    authIdentity ? 1 : null,
  );
  const [navEligibleId, setNavEligibleId] = useState(() =>
    authIdentity ? 1 : null,
  );

  // Synchronously reset dropdown/auth feedback across user changes or logout,
  // while keeping navEligibleId intact across a normal user -> null sign-out transition.
  if (prevAuthIdentity !== authIdentity) {
    setPrevAuthIdentity(authIdentity);
    setOpen(false);
    setSignOutError(null);
    if (authIdentity !== null) {
      const nextSessionId = sessionCounter + 1;
      setSessionCounter(nextSessionId);
      setActiveSessionId(nextSessionId);
      setNavEligibleId(nextSessionId);
    } else {
      setActiveSessionId(null);
    }
  }

  const latestSessionRef = useRef({
    activeSessionId,
    navEligibleId,
  });

  useLayoutEffect(() => {
    latestSessionRef.current = {
      activeSessionId,
      navEligibleId,
    };
  }, [activeSessionId, navEligibleId]);

  useLayoutEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const validPhotoUrl =
    user && typeof user.photoURL === "string" && user.photoURL.trim().length > 0
      ? user.photoURL.trim()
      : null;

  // Composite key representing current user session and normalized photo URL
  const currentKey = user ? `${user.uid || ""}:${validPhotoUrl || ""}` : null;

  const [prevKey, setPrevKey] = useState(currentKey);
  const [imageFailed, setImageFailed] = useState(false);

  // Synchronously reset failure state when user identity or photoURL changes
  if (prevKey !== currentKey) {
    setPrevKey(currentKey);
    setImageFailed(false);
  }

  useEffect(() => {
    const handler = (e) => {
      if (ref.current && !ref.current.contains(e.target)) setOpen(false);
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, []);

  if (!user) return null;

  const shouldShowImage = Boolean(validPhotoUrl && !imageFailed);
  const initials = getInitials(user.displayName, user.email);
  const triggerName = getTriggerName(user.displayName);

  const handleSignOut = async () => {
    if (activeOpRef.current !== null) return;

    const opId = ++opCounterRef.current;
    const opSessionId = activeSessionId;
    const opNavId = navEligibleId;
    activeOpRef.current = { opId };

    setSignOutError(null);
    setSigningOut(true);

    let succeeded = false;
    try {
      await signOut(auth);
      succeeded = true;
    } catch {
      if (
        isMountedRef.current &&
        latestSessionRef.current.activeSessionId === opSessionId
      ) {
        setSignOutError("Unable to sign out. Please try again.");
      }
    } finally {
      if (activeOpRef.current?.opId === opId) {
        activeOpRef.current = null;
        if (isMountedRef.current) {
          setSigningOut(false);
        }
      }
    }

    if (
      succeeded &&
      isMountedRef.current &&
      latestSessionRef.current.navEligibleId === opNavId
    ) {
      navigate("/");
    }
  };

  const renderAvatar = (size) => {
    if (shouldShowImage) {
      return (
        <img
          key={validPhotoUrl}
          src={validPhotoUrl}
          alt={user.displayName || "User"}
          onError={(e) => {
            const src = e.currentTarget.currentSrc || e.currentTarget.src;
            if (!validPhotoUrl || src === validPhotoUrl || src.endsWith(validPhotoUrl)) {
              setImageFailed(true);
            }
          }}
          style={{
            width: size,
            height: size,
            borderRadius: "50%",
            objectFit: "cover",
            display: "block",
            flexShrink: 0,
          }}
        />
      );
    }
    return (
      <div
        aria-hidden="true"
        style={{
          width: size,
          height: size,
          borderRadius: "50%",
          backgroundColor: "#2a63e8",
          color: "#ffffff",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          fontFamily: "'Syne', sans-serif",
          fontWeight: 700,
          fontSize: size === 26 ? 11 : 13,
          lineHeight: 1,
          userSelect: "none",
          flexShrink: 0,
        }}
      >
        {initials}
      </div>
    );
  };

  return (
    <div ref={ref} style={{ position: "relative" }}>
      <button
        onClick={() => setOpen((o) => !o)}
        style={{
          display: "flex",
          alignItems: "center",
          gap: 8,
          background: "none",
          border: `1px solid ${BORDER}`,
          borderRadius: 999,
          padding: "4px 12px 4px 4px",
          cursor: "pointer",
          transition: "border-color 0.15s",
        }}
        onMouseEnter={(e) => (e.currentTarget.style.borderColor = "#555")}
        onMouseLeave={(e) => (e.currentTarget.style.borderColor = BORDER)}
      >
        {renderAvatar(26)}
        <span
          style={{
            fontFamily: "'Syne', sans-serif",
            fontSize: 12,
            fontWeight: 600,
            color: INK,
          }}
        >
          {triggerName}
        </span>
        <svg
          width="11"
          height="11"
          viewBox="0 0 24 24"
          fill="none"
          stroke={INK2}
          strokeWidth="2.5"
          style={{
            transform: open ? "rotate(180deg)" : "rotate(0deg)",
            transition: "transform 0.2s",
          }}
        >
          <path d="M6 9l6 6 6-6" />
        </svg>
      </button>

      {open && (
        <div
          style={{
            position: "absolute",
            right: 0,
            top: "calc(100% + 8px)",
            background: "#1c1c1a",
            border: `1px solid ${BORDER}`,
            borderRadius: 12,
            minWidth: 220,
            zIndex: 999,
            boxShadow: "0 8px 32px rgba(0,0,0,0.5)",
            overflow: "hidden",
          }}
        >
          <div
            style={{
              padding: "14px 16px",
              borderBottom: `1px solid ${BORDER}`,
              display: "flex",
              alignItems: "center",
              gap: 10,
            }}
          >
            {renderAvatar(34)}
            <div>
              <div
                style={{
                  fontFamily: "'Syne', sans-serif",
                  fontWeight: 700,
                  fontSize: 13,
                  color: INK,
                }}
              >
                {user.displayName || "User"}
              </div>
              <div
                style={{
                  fontFamily: "'DM Mono', monospace",
                  fontSize: 11,
                  color: INK2,
                  marginTop: 2,
                }}
              >
                {user.email}
              </div>
            </div>
          </div>
          <button
            onClick={handleSignOut}
            disabled={signingOut}
            style={{
              width: "100%",
              padding: "11px 16px",
              background: "none",
              border: "none",
              color: ACCENT,
              fontSize: 13,
              textAlign: "left",
              cursor: signingOut ? "not-allowed" : "pointer",
              opacity: signingOut ? 0.65 : 1,
              fontFamily: "'Syne', sans-serif",
              fontWeight: 600,
              display: "flex",
              alignItems: "center",
              gap: 8,
            }}
            onMouseEnter={(e) => {
              if (!signingOut) {
                e.currentTarget.style.background = "rgba(232,87,42,0.08)";
              }
            }}
            onMouseLeave={(e) => (e.currentTarget.style.background = "none")}
          >
            <svg
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
            >
              <path d="M9 21H5a2 2 0 01-2-2V5a2 2 0 012-2h4M16 17l5-5-5-5M21 12H9" />
            </svg>
            {signingOut ? "Signing out..." : "Sign out"}
          </button>
          {signOutError && (
            <div
              role="alert"
              style={{
                padding: "0 16px 12px",
                fontFamily: "'DM Mono', monospace",
                fontSize: 11,
                color: ACCENT,
              }}
            >
              {signOutError}
            </div>
          )}
        </div>
      )}
    </div>
  );
};

export default CustomUserMenu;
