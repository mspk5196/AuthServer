import { useEffect } from 'react';
import { X } from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import Login from '../../pages/Login';
import Register from '../../pages/Register';

export default function AuthModal() {
  const { authModal, openAuthModal, closeAuthModal } = useAuth();
  const { isOpen, mode } = authModal || {};

  useEffect(() => {
    if (!isOpen) return undefined;
    const handleKeyDown = (e) => {
      if (e.key === 'Escape') closeAuthModal();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, closeAuthModal]);

  if (!isOpen) return null;

  return (
    <div
      className="fixed inset-0 z-[100] overflow-y-auto bg-slate-900/60 backdrop-blur-xs animate-in fade-in duration-150"
      onClick={closeAuthModal}
    >
      <div className="flex min-h-full items-center justify-center p-4 sm:p-6">
        <div
          className="relative flex w-full max-w-xl max-h-[90vh] flex-col rounded-3xl border border-slate-200 bg-white shadow-2xl overflow-hidden"
          onClick={(e) => e.stopPropagation()}
        >
          {/* Top Mode Tabs & Close Button */}
          <div className="flex shrink-0 items-center justify-between border-b border-slate-100 bg-slate-50/70 px-6 py-3.5">
            <div className="flex items-center gap-1.5 rounded-xl bg-slate-200/70 p-1">
              <button
                type="button"
                onClick={() => openAuthModal('login')}
                className={`rounded-lg px-4 py-1.5 text-xs font-bold transition-all cursor-pointer ${
                  mode === 'login'
                    ? 'bg-white text-indigo-600 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Sign In
              </button>
              <button
                type="button"
                onClick={() => openAuthModal('register')}
                className={`rounded-lg px-4 py-1.5 text-xs font-bold transition-all cursor-pointer ${
                  mode === 'register'
                    ? 'bg-white text-indigo-600 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Sign Up
              </button>
            </div>

            <button
              type="button"
              onClick={closeAuthModal}
              aria-label="Close authentication modal"
              className="rounded-xl p-1.5 text-slate-400 hover:bg-slate-200/70 hover:text-slate-700 transition-colors cursor-pointer"
            >
              <X className="h-5 w-5" />
            </button>
          </div>

          {/* Modal Body */}
          <div className="flex-1 overflow-y-auto p-6 sm:p-8">
            {mode === 'register' ? (
              <Register
                isModal
                onSwitchToLogin={() => openAuthModal('login')}
              />
            ) : (
              <Login
                isModal
                onSwitchToRegister={() => openAuthModal('register')}
                onClose={closeAuthModal}
                onSuccess={closeAuthModal}
              />
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
