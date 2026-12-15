import { useEffect, useState } from "react";
import { Navigate, Route, Routes, useLocation } from "react-router-dom";
import { onAuthStateChanged } from "firebase/auth";
import { auth } from "./firebase";

import SignInPage from "./pages/SignInPage";
import SignUpPage from "./pages/SignUpPage";
import Home from "./pages/Home";
import Dashboard from "./pages/Dashboard";
import DebugAssistant from "./pages/DebugAssistant";
import CodeExplain from "./pages/CodeExplain";
import ReviewResume from "./pages/ReviewResume";
import RepositoryCopilot from "./pages/RepositoryCopilot";
import NeoShell from "./pages/NeoShell";

const getAuthUid = (user) =>
  user && typeof user.uid === "string" && user.uid.trim().length > 0
    ? user.uid
    : null;

const ProtectedRoute = ({ user, loaded, children }) => {
  const location = useLocation();
  if (!loaded)
    return (
      <div
        role="status"
        aria-live="polite"
        style={{
          display: "flex",
          justifyContent: "center",
          alignItems: "center",
          height: "100vh",
        }}
      >
        <span>Loading...</span>
      </div>
    );
  if (!getAuthUid(user))
    return <Navigate to="/sign-in" state={{ from: location }} replace />;
  return children;
};

const App = () => {
  const [user, setUser] = useState(null);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    let isActive = true;
    const unsub = onAuthStateChanged(auth, (u) => {
      if (!isActive) return;
      setUser(u);
      setLoaded(true);
    });
    return () => {
      isActive = false;
      unsub();
    };
  }, []);

  return (
    <Routes>
      {/* PUBLIC */}
      <Route path="/" element={<Home />} />
      <Route path="/sign-in" element={<SignInPage />} />
      <Route path="/sign-up" element={<SignUpPage />} />

      {/* PROTECTED */}
      <Route
        path="/ai"
        element={
          <ProtectedRoute user={user} loaded={loaded}>
            <Dashboard />
          </ProtectedRoute>
        }
      />
      <Route
        path="/ai/repository-copilot"
        element={
          <ProtectedRoute user={user} loaded={loaded}>
            <RepositoryCopilot />
          </ProtectedRoute>
        }
      />
      <Route
        path="/ai/code-explain"
        element={
          <ProtectedRoute user={user} loaded={loaded}>
            <CodeExplain />
          </ProtectedRoute>
        }
      />
      <Route
        path="/ai/debug-assistant"
        element={
          <ProtectedRoute user={user} loaded={loaded}>
            <DebugAssistant />
          </ProtectedRoute>
        }
      />
      <Route
        path="/ai/review-resume"
        element={
          <ProtectedRoute user={user} loaded={loaded}>
            <ReviewResume />
          </ProtectedRoute>
        }
      />
      <Route
        path="/ai/neoshell"
        element={
          <ProtectedRoute user={user} loaded={loaded}>
            <NeoShell />
          </ProtectedRoute>
        }
      />
      {/* FALLBACK */}
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
};

export default App;
