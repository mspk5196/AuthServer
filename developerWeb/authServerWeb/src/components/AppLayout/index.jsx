import { useEffect } from 'react';
import { Routes, Route, Navigate } from 'react-router-dom';
import PrivateRoute from '../PrivateRoute';
import PublicLayout from '../Layout/PublicLayout';
import PortalLayout from '../Layout/PortalLayout';
import AuthModal from '../AuthModal';
import SeoManager from '../SeoManager';
import { useAuth } from '../../context/AuthContext';
import Home from '../../pages/Home';
import Dashboard from '../../pages/Dashboard';
import Settings from '../../pages/Settings';
import Plans from '../../pages/Plans';
import ForgotPassword from '../../pages/ForgotPassword';
import Pricing from '../../pages/Pricing';
import Terms from '../../pages/Legal/Terms';
import Privacy from '../../pages/Legal/Privacy';
import Refund from '../../pages/Legal/Refund';
import Contact from '../../pages/Legal/Contact';
import Policies from '../../pages/Legal/Policies';
import Documentation from '../../pages/Documentation/Documentation';
import Transactions from '../../pages/Transactions';
import Feedback from '../../pages/Feedback';
import Usage from '../../pages/Usage';

const AuthModalRoute = ({ mode }) => {
  const { openAuthModal } = useAuth();
  useEffect(() => {
    openAuthModal(mode);
  }, [mode]);
  return (
    <PublicLayout>
      <Home />
    </PublicLayout>
  );
};

const AppLayout = () => {
  return (
    <>
      <SeoManager />
      <AuthModal />
      <Routes>
        {/* Public Pages wrapped in PublicLayout */}
        <Route path="/" element={<PublicLayout><Home /></PublicLayout>} />
        <Route path="/login" element={<AuthModalRoute mode="login" />} />
        <Route path="/register" element={<AuthModalRoute mode="register" />} />
      <Route path="/forgot-password" element={<PublicLayout><ForgotPassword /></PublicLayout>} />
      <Route path="/pricing" element={<PublicLayout><Pricing /></PublicLayout>} />
      <Route path="/docs" element={<PublicLayout><Documentation /></PublicLayout>} />
      <Route path="/policies" element={<PublicLayout><Policies /></PublicLayout>} />
      <Route path="/terms" element={<PublicLayout><Terms /></PublicLayout>} />
      <Route path="/privacy" element={<PublicLayout><Privacy /></PublicLayout>} />
      <Route path="/refund" element={<PublicLayout><Refund /></PublicLayout>} />
      <Route path="/contact" element={<PublicLayout><Contact /></PublicLayout>} />

      {/* Authenticated Developer Portal Pages wrapped in PortalLayout */}
      <Route
        path="/dashboard"
        element={
          <PrivateRoute>
            <PortalLayout title="Dashboard">
              <Dashboard />
            </PortalLayout>
          </PrivateRoute>
        }
      />
      <Route
        path="/plans"
        element={<Navigate to="/settings?tab=plan&action=upgrade" replace />}
      />
      <Route
        path="/settings"
        element={
          <PrivateRoute>
            <PortalLayout title="Account Settings">
              <Settings />
            </PortalLayout>
          </PrivateRoute>
        }
      />
      <Route
        path="/transactions"
        element={
          <PrivateRoute>
            <PortalLayout title="Billing & Transactions">
              <Transactions />
            </PortalLayout>
          </PrivateRoute>
        }
      />
      <Route
        path="/feedback"
        element={
          <PrivateRoute>
            <PortalLayout title="Developer Feedback">
              <Feedback />
            </PortalLayout>
          </PrivateRoute>
        }
      />
      <Route
        path="/usage"
        element={
          <PrivateRoute>
            <PortalLayout title="Usage & Analytics">
              <Usage />
            </PortalLayout>
          </PrivateRoute>
        }
      />

        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </>
  );
};

export default AppLayout;
