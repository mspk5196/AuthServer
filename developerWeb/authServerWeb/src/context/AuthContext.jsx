import { createContext, useContext, useState, useEffect } from 'react';
import { authService } from '../services/authService';
import { tokenService } from '../services/tokenService';

const AuthContext = createContext(null);

export const useAuth = () => {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within AuthProvider');
  }
  return context;
};

export const AuthProvider = ({ children }) => {
  const [developer, setDeveloper] = useState(null);
  const [loading, setLoading] = useState(true);
  const [initialized, setInitialized] = useState(false);
  const [authModal, setAuthModal] = useState({ isOpen: false, mode: 'login' });

  const openAuthModal = (mode = 'login') => {
    setAuthModal({ isOpen: true, mode: mode === 'register' ? 'register' : 'login' });
  };

  const closeAuthModal = () => {
    setAuthModal((prev) => ({ ...prev, isOpen: false }));
  };

  useEffect(() => {
    checkAuth();
  }, []);

  const checkAuth = async () => {
    try {
      // Try to get current developer from backend. Backend should return
      // developer data when an httpOnly access cookie is valid.
      const data = await authService.getCurrentDeveloper();
      setDeveloper(data.developer);
    } catch (error) {
      console.error('Auth check failed:', error);
      // Clear invalid tokens
      tokenService.clearTokens();
      setDeveloper(null);
    } finally {
      setLoading(false);
      setInitialized(true);
    }
  };

  const login = async (credentials) => {
    const data = await authService.login(credentials);
    if (data?.mfa_required || data?.mfa_setup_required) {
      return data;
    }
    try {
      await checkAuth();
    } catch (e) {
      setDeveloper(data.developer);
    }
    return data;
  };

  const completeMFALogin = async (mfaPayload) => {
    const data = await authService.verifyMFALogin(mfaPayload);
    try {
      await checkAuth();
    } catch (e) {
      setDeveloper(data.developer);
    }
    return data;
  };

  const completeMFAOnboarding = async ({ mfa_token, code }) => {
    const data = await authService.confirmMFAOnboarding({ mfa_token, code });
    try {
      await checkAuth();
    } catch (e) {
      setDeveloper(data.developer);
    }
    return data;
  };

  const register = async (userData) => {
    const data = await authService.register(userData);
    return data;
  };

  const logout = async () => {
    try {
      await authService.logout();
    } catch (error) {
      console.error('Logout error:', error);
    } finally {
      setDeveloper(null);
      tokenService.clearTokens();
      try { localStorage.removeItem('dev_last_activity'); } catch {}
    }
  };

  // Automatic idle inactivity logout (default: 30 minutes)
  useEffect(() => {
    if (!developer) return;
    const idleMinutes = Number(import.meta.env.VITE_IDLE_TIMEOUT_MINUTES || 30);
    if (!Number.isFinite(idleMinutes) || idleMinutes <= 0) return;
    const idleMs = idleMinutes * 60 * 1000;
    const STORAGE_KEY = 'dev_last_activity';

    let lastRecorded = Date.now();
    try { localStorage.setItem(STORAGE_KEY, String(lastRecorded)); } catch {}

    const recordActivity = () => {
      const now = Date.now();
      if (now - lastRecorded < 5000) return;
      lastRecorded = now;
      try { localStorage.setItem(STORAGE_KEY, String(now)); } catch {}
    };

    const events = ['mousemove', 'mousedown', 'keydown', 'scroll', 'touchstart'];
    events.forEach((ev) => window.addEventListener(ev, recordActivity, { passive: true }));

    const interval = window.setInterval(() => {
      let latest = lastRecorded;
      try {
        const stored = Number(localStorage.getItem(STORAGE_KEY));
        if (Number.isFinite(stored) && stored > latest) latest = stored;
      } catch {}
      if (Date.now() - latest >= idleMs) {
        window.clearInterval(interval);
        logout().finally(() => {
          if (window.location.pathname !== '/login') {
            window.location.href = '/login?reason=idle';
          }
        });
      }
    }, 30000);

    return () => {
      window.clearInterval(interval);
      events.forEach((ev) => window.removeEventListener(ev, recordActivity));
    };
  }, [developer]);

  const updateDeveloper = (updatedData) => {
    setDeveloper(prev => ({ ...prev, ...updatedData }));
  };

  const value = {
    developer,
    loading,
    initialized,
    login,
    completeMFALogin,
    completeMFAOnboarding,
    register,
    logout,
    checkAuth,
    updateDeveloper,
    isAuthenticated: !!developer,
    authModal,
    openAuthModal,
    closeAuthModal,
  };

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
};
