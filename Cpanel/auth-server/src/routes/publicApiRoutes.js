const express = require('express');
const fs = require('fs');
const path = require('path');
const router = express.Router();
const publicApis = require('../controllers/publicApiController');
const accountCenter = require('../controllers/accountCenterController');
const hostedMfa = require('../controllers/hostedMfaController');
const { authStrictLimiter, otpLimiter, publicSdkLimiter } = require('../middleware/rateLimiter');

// Language-agnostic OpenAPI 3.1 specification (public, no API key required)
router.get('/openapi.yaml', (_req, res) => {
  const packagedSpec = path.resolve(__dirname, '../../docs/openapi.yaml');
  const rootSpec = path.resolve(__dirname, '../../../../Docs/openapi.yaml');
  const specPath = fs.existsSync(packagedSpec) ? packagedSpec : rootSpec;
  if (!fs.existsSync(specPath)) {
    return res.status(404).json({ success: false, message: 'OpenAPI spec not found' });
  }
  res.setHeader('Content-Type', 'application/yaml; charset=utf-8');
  return res.sendFile(specPath);
});

// Public routes (no API key required)
router.get('/auth/verify-email', publicApis.verifyEmail);
router.get('/auth/reset-password', publicApis.resetPasswordPage);
router.post('/auth/reset-password', publicApis.completePasswordReset);
router.get('/auth/verify-delete-email', publicApis.verifyDeleteEmail);
router.post('/auth/verify-delete-email', publicApis.verifyDeleteEmail);
// Confirm pending profile updates (token in query)
router.get('/user/confirm-update', publicApis.confirmUserUpdate);
// Public GET + POST: user enters password directly on backend-served page
router.get('/auth/verify-email-set-password-google-user', publicApis.verifyEmailSetPasswordGoogleUser);
router.post('/auth/verify-email-set-password-google-user', publicApis.verifyEmailSetPasswordGoogleUser);
// Public change-password verification page (email -> token -> form)
router.get('/auth/verify-change-password', publicApis.verifyChangePassword);
router.post('/auth/verify-change-password', publicApis.verifyChangePassword);

// Public Account Center config & browser sign-in (resolved by slug or X-Forwarded-Host custom domain)
router.get('/account-center/public/config', accountCenter.getPublicAccountCenterConfig);
router.post('/account-center/public/login', authStrictLimiter, accountCenter.publicAccountCenterLogin);
router.post('/account-center/public/google', authStrictLimiter, accountCenter.publicAccountCenterGoogleLogin);
router.post('/account-center/public/mfa/verify', authStrictLimiter, accountCenter.verifyAccountCenterMFA);
router.post('/account-center/public/refresh', accountCenter.refreshAccountCenterSession);

// Hosted Redirect-Based 2FA Challenge & Emergency Recovery (no API key/secret needed)
router.get('/account-center/public/mfa/challenge', hostedMfa.getHostedMfaChallenge);
router.post('/account-center/public/mfa/verify-challenge', authStrictLimiter, hostedMfa.verifyHostedMfaChallenge);
router.post('/account-center/public/mfa/setup-challenge', authStrictLimiter, hostedMfa.setupHostedMfaChallenge);
router.post('/account-center/public/mfa/confirm-challenge', authStrictLimiter, hostedMfa.confirmHostedMfaChallenge);
router.post('/account-center/public/recovery/request', otpLimiter, hostedMfa.requestEmergencyRecovery);
router.post('/account-center/public/recovery/complete', otpLimiter, hostedMfa.completeEmergencyRecovery);

// Browser-safe Account Center routes (authenticated by end-user Bearer JWT, no API key/secret needed)
router.get('/account-center/me/overview', accountCenter.getAccountCenterOverview);
router.patch('/account-center/me/profile', accountCenter.updateAccountCenterProfile);
router.post('/account-center/me/logout-all', accountCenter.logoutAllApps);
router.delete('/account-center/me/apps/:targetAppId', accountCenter.unlinkAppFromAccountCenter);
router.post('/account-center/me/security/otp', otpLimiter, accountCenter.sendAccountCenterSecurityOtp);
router.post('/account-center/me/security/change-password', authStrictLimiter, accountCenter.changeAccountCenterPassword);
router.post('/account-center/me/security/mfa/setup', accountCenter.setupGroupAccountMFA);
router.post('/account-center/me/security/mfa/confirm', authStrictLimiter, accountCenter.confirmGroupAccountMFA);
router.post('/account-center/me/security/mfa/disable', authStrictLimiter, accountCenter.disableGroupAccountMFA);
router.post('/account-center/me/security/mfa/backup-codes/regenerate', authStrictLimiter, accountCenter.regenerateGroupBackupCodes);
router.post('/account-center/me/security/recovery-email/initiate', otpLimiter, accountCenter.initiateRecoveryEmail);
router.post('/account-center/me/security/recovery-email/verify-target', otpLimiter, accountCenter.verifyRecoveryEmailTarget);
router.delete('/account-center/me/security/recovery-email', accountCenter.removeRecoveryEmail);
// Internal TLS domain allowlist for Caddy On-Demand TLS / edge proxy
router.get('/internal/tls/allow-domain', accountCenter.allowTlsDomain);

// Developer data endpoints (require X-Developer-Id header)
router.get('/developer/groups', publicApis.verifyDeveloperCredentials, publicApis.getDeveloperGroups);
router.get('/developer/apps', publicApis.verifyDeveloperCredentials, publicApis.getDeveloperApps);
router.get('/developer/users', publicApis.verifyDeveloperCredentials, publicApis.getAppUsers);
router.get('/developer/user/:user_id', publicApis.verifyDeveloperCredentials, publicApis.getUserData);

// All routes below require API key and secret
router.use(publicApis.verifyAppCredentials);
router.use('/:apiKey', publicSdkLimiter);
// Auth endpoints
router.post('/:apiKey/auth/register', authStrictLimiter, publicApis.registerUser);
router.post('/:apiKey/auth/login', authStrictLimiter, publicApis.loginUser);
router.post('/:apiKey/auth/google', authStrictLimiter, publicApis.googleAuth);
router.post('/:apiKey/auth/mfa/verify', authStrictLimiter, publicApis.verifyMFALogin);
router.post('/:apiKey/auth/mfa/setup-onboarding', publicApis.setupMFAOnboarding);
router.post('/:apiKey/auth/mfa/confirm-onboarding', authStrictLimiter, publicApis.confirmMFAOnboarding);
router.post('/:apiKey/auth/mfa/challenge', publicApis.createMfaStepUpChallenge);
router.post('/:apiKey/auth/mfa/exchange', authStrictLimiter, publicApis.exchangeMfaCode);
router.post('/:apiKey/auth/set-password-google-user', authStrictLimiter, publicApis.setPasswordGoogleUser);
router.post('/:apiKey/auth/request-password-reset', otpLimiter, publicApis.requestPasswordReset);
router.post('/:apiKey/auth/request-change-password-link', otpLimiter, publicApis.requestChangePasswordLink);
router.post('/:apiKey/auth/verify-token', publicApis.verifyAccessToken);
router.post('/:apiKey/auth/refresh-token', publicApis.refreshUserToken);
// router.post('/:apiKey/auth/change-password', publicApis.changePassword);
router.post('/:apiKey/auth/resend-verification', otpLimiter, publicApis.resendVerification);
router.post('/:apiKey/auth/delete-account', publicApis.deleteAccount);

// User profile (requires Bearer token)
router.get('/:apiKey/user/profile', publicApis.getUserProfile);
router.patch('/:apiKey/user/profile', publicApis.patchUserProfile);

// User MFA settings (requires Bearer token)
router.get('/:apiKey/user/mfa/status', publicApis.getUserMFAStatus);
router.post('/:apiKey/user/mfa/setup', publicApis.setupUserMFA);
router.post('/:apiKey/user/mfa/confirm', publicApis.confirmUserMFA);
router.post('/:apiKey/user/mfa/backup-codes/regenerate', publicApis.regenerateUserBackupCodes);
router.post('/:apiKey/user/mfa/disable', publicApis.disableUserMFA);

// User management
router.get('/:apiKey/users', publicApis.getAppUsersByApiKey);
router.get('/:apiKey/users/:userId', publicApis.getAppUserByIdByApiKey);
router.patch('/:apiKey/users/:userId', publicApis.updateAppUserByApiKey);


// Developer-initiated mail sending
router.post('/:apiKey/mail/send', publicApis.sendAppMail);

// Cross-app SSO ("Continue as...") & Global Session Control
router.post('/:apiKey/auth/sso/ticket', accountCenter.createSsoTicket);
router.post('/:apiKey/auth/sso/redeem', accountCenter.redeemSsoTicket);
router.post('/:apiKey/auth/logout-all', accountCenter.logoutAllApps);

// End-User Account Center APIs (headless SDKs + hosted Account Center container)
router.get('/:apiKey/account-center/overview', accountCenter.getAccountCenterOverview);
router.patch('/:apiKey/account-center/profile', accountCenter.updateAccountCenterProfile);
router.post('/:apiKey/account-center/logout-all', accountCenter.logoutAllApps);
router.delete('/:apiKey/account-center/apps/:targetAppId', accountCenter.unlinkAppFromAccountCenter);
router.post('/:apiKey/account-center/security/change-password', accountCenter.changeAccountCenterPassword);
router.post('/:apiKey/account-center/security/mfa/setup', accountCenter.setupGroupAccountMFA);
router.post('/:apiKey/account-center/security/mfa/confirm', accountCenter.confirmGroupAccountMFA);
router.post('/:apiKey/account-center/security/mfa/disable', accountCenter.disableGroupAccountMFA);


module.exports = router;