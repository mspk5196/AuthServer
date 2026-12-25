/**
 * Authentication Service
 * Handles all authentication-related API calls
 */

import { api } from '../utils/api';
import { tokenService } from './tokenService';

export const authService = {
  // Register new developer
  register: async (formData) => {
    const { confirmPassword, acceptPolicies, ...rest } = formData;
    
    const registerData = {
      ...rest,
      acceptPolicies: !!acceptPolicies,
    };

    // console.log    console.log('Sending registration data:', registerData);
    const response = await api.post('/developer/register', registerData);
    
    return response;
  },

  // Login developer
  login: async (credentials) => {
    const response = await api.post('/developer/login', credentials);
    
    if (response?.mfa_required) {
      return {
        mfa_required: true,
        mfa_token: response.mfa_token,
        methods: response.methods || ['totp', 'backup_code']
      };
    }

    if (response?.mfa_setup_required) {
      return {
        mfa_setup_required: true,
        mfa_token: response.mfa_token,
        message: response.message
      };
    }
    // Expect backend to set httpOnly cookies for access/refresh tokens.
    // Do not store tokens in frontend. Normalize developer/user payload below.

    // Normalize developer/user payload
    const developer =
      response?.data?.user ||
      response?.data?.developer ||
      response?.developer ||
      response?.user ||
      null;

    return { developer };
  },

  // Mandatory MFA Onboarding Setup (public with mfa_token)
  setupMFAOnboarding: async (mfa_token) => {
    const response = await api.post('/developer/mfa/setup-onboarding', { mfa_token });
    return response;
  },

  // Mandatory MFA Onboarding Confirm (public with mfa_token & code)
  confirmMFAOnboarding: async ({ mfa_token, code }) => {
    const response = await api.post('/developer/mfa/confirm-onboarding', { mfa_token, code });
    const developer =
      response?.data?.user ||
      response?.data?.developer ||
      response?.developer ||
      response?.user ||
      null;
    return { success: true, developer, message: response?.message };
  },

  // Verify MFA during login
  verifyMFALogin: async ({ mfa_token, code, type = 'totp' }) => {
    const response = await api.post('/developer/mfa/verify-login', { mfa_token, code, type });
    const developer =
      response?.data?.user ||
      response?.data?.developer ||
      response?.developer ||
      response?.user ||
      null;
    return { success: true, developer };
  },

  // Get MFA Status
  getMFAStatus: async () => {
    const response = await api.get('/developer/mfa/status');
    return response;
  },

  // Setup MFA (get QR code & secret & backup codes)
  setupMFA: async () => {
    const response = await api.post('/developer/mfa/setup', {});
    return response;
  },

  // Confirm MFA with first TOTP code
  confirmMFA: async (code) => {
    const response = await api.post('/developer/mfa/confirm', { code });
    return response;
  },

  // Disable MFA (requires password)
  disableMFA: async (password) => {
    const response = await api.post('/developer/mfa/disable', { password });
    return response;
  },

  // Regenerate Backup Codes (requires password)
  regenerateBackupCodes: async (password) => {
    const response = await api.post('/developer/mfa/backup-codes/regenerate', { password });
    return response;
  },

  // Logout developer
  logout: async () => {
    try {
      await api.post('/developer/logout');
    } finally {
      // Always clear tokens even if API call fails
      tokenService.clearTokens();
    }
  },

  // Get current developer
  getCurrentDeveloper: async () => {
    try {
      const response = await api.get('/developer/me', { redirectOn401: false });
      const developer =
        response?.developer ||
        response?.data?.developer ||
        response?.user ||
        response?.data?.user ||
        null;
      return { developer };
    } catch (err) {
      const status = err?.status || err?.response?.status;
      const code = err?.data?.error || err?.response?.data?.error;
      if (status === 401 || code === 'NO_TOKEN' || code === 'INVALID_TOKEN') {
        return { developer: null };
      }
      throw err;
    }
  },

  // Verify email
  verifyEmail: async (token) => {
    const response = await api.get(`/developer/verify?token=${token}`);
    return response;
  },

  // Resend verification email
  resendVerification: async (email) => {
    const response = await api.post('/developer/resend-verification', { email });
    return response;
  },

  // Refresh access token
  refreshToken: async () => {
    // Ask backend to refresh tokens using httpOnly refresh cookie. Backend
    // should set the new access cookie in the response. Frontend should not
    // persist tokens in localStorage.
    const response = await api.post('/developer/refresh-token');
    return response;
  },

  // Check if user is authenticated
  isAuthenticated: () => {
    // Frontend shouldn't rely on local token presence. Use `getCurrentDeveloper`
    // from the backend to determine authentication state. This method remains
    // for compatibility and returns false.
    return false;
  },

  // Request password reset (forgot password)
  forgotPassword: async (email) => {
    const response = await api.post('/developer/forgot-password', { email });
    return response;
  },

  // Request password change (authenticated user, accepts optional mfa_code)
  requestPasswordChange: async (payload = {}) => {
    const body = typeof payload === 'string' ? { mfa_code: payload } : payload;
    const response = await api.post('/developer/request-password-change', body);
    return response;
  },
};
