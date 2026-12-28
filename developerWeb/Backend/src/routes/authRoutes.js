const express = require('express');
const router = express.Router();
const { authenticateToken } = require('../middleware/auth');
const { devAuthLimiter, devOtpLimiter } = require('../middleware/rateLimiter');

const { verifyDeveloper } = require('../controllers/verifyDeveloper.js');
const authController = require('../controllers/authController');
const mfaController = require('../controllers/mfaController');
const planController = require('../controllers/planController');
const dashboardController = require('../controllers/dashboardController');
const profileController = require('../controllers/profileController');
const paymentController = require('../controllers/paymentController');
const policyController = require('../controllers/policyController');

// Public routes (no authentication required)
router.post('/register', devAuthLimiter, authController.register);
router.post('/login', devAuthLimiter, authController.developerLogin);
router.post('/refresh-token', authController.refreshToken);
router.post('/logout', authController.logout);
// Exchange tokens obtained via OAuth redirect (frontend posts tokens here)
router.post('/exchange-tokens', authController.exchangeOAuthTokens);
router.post('/resend-verification', devOtpLimiter, authController.resendVerificationEmail);
router.get('/verify', verifyDeveloper);
router.get('/verify-email-update', profileController.verifyEmailUpdate);

// MFA login verification - public (validates mfa_token)
router.post('/mfa/verify-login', devAuthLimiter, mfaController.verifyMFALogin);
// Mandatory MFA onboarding setup & confirm (public - validates mfa_token with purpose dev_mfa_setup)
router.post('/mfa/setup-onboarding', mfaController.setupMFAOnboarding);
router.post('/mfa/confirm-onboarding', devAuthLimiter, mfaController.confirmMFAOnboarding);

// Public policies route (DB-backed policies for terms/privacy/refund)
router.get('/policies', policyController.getActivePolicies);

// Password reset (forgot password) - public
router.post('/forgot-password', devOtpLimiter, authController.requestPasswordReset);
router.get('/reset-password', authController.resetPasswordWithToken);
router.post('/reset-password', devOtpLimiter, authController.resetPasswordWithToken);

// Google OAuth routes - public
router.get('/auth/google', authController.googleLogin);
router.get('/auth/google/callback', authController.googleCallback);
router.post('/accept-policies-oauth', authController.acceptPoliciesForOAuth);

// Plan routes (public - to view available plans)
router.get('/plans', planController.getPlans);

// Password change via email link - public (token-based)
router.get('/change-password', authController.changePasswordWithToken);
router.post('/change-password', authController.changePasswordWithToken);

// Public Razorpay mobile callback (unauthenticated redirect)
router.post('/payment/razorpay-callback', paymentController.handleMobileCallback);

// Protected routes (authentication required)
router.use(authenticateToken);

// Get current developer info
router.get('/me', profileController.getProfile);

// Profile management
router.get('/profile', profileController.getProfile);
router.put('/profile', profileController.updateProfile);
// router.post('/change-password', profileController.changePassword);

// Password change request (authenticated) - sends email with link
router.post('/request-password-change', authController.requestPasswordChange);

// Plan management (authenticated)
router.get('/my-plan', planController.getDeveloperPlan);
router.post('/select-plan', planController.selectPlan);
router.post('/upgrade-plan', planController.upgradePlan);
router.post('/cancel-plan', planController.cancelPlan);

// Dashboard stats (authenticated)
router.get('/dashboard/stats', dashboardController.getDashboardStats);

// Payment routes (authenticated)
router.post('/payment/create-order', paymentController.createOrder);
router.post('/payment/verify', paymentController.verifyPayment);
router.post('/payment/check-status/:orderId', paymentController.checkOrderStatus);
router.get('/payment/history', paymentController.getPaymentHistory);

// MFA settings & configuration (authenticated)
router.get('/mfa/status', mfaController.getMFAStatus);
router.post('/mfa/setup', mfaController.setupMFA);
router.post('/mfa/confirm', mfaController.confirmMFA);
router.post('/mfa/disable', mfaController.disableMFA);
router.post('/mfa/backup-codes/regenerate', mfaController.regenerateBackupCodes);

module.exports = router;