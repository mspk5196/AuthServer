const express = require('express');
const router = express.Router();
const { 
  createApp, 
  getMyApps, 
  getAppDetails, 
  updateApp, 
  regenerateApiKey,
  getAppSummary,
  listAppUsers,
  getUserLoginHistory,
  createAppUser,
  updateAppUser,
  deleteAppUser,
  setUserBlocked,
  getAppUsage,
  getDashboard,
  verifyAppEmail,
  updateAppSupportEmail,
  exportUsersCSV,
  requestAppDeletion,
  confirmAppDeletion,
  listAllUsersAcrossApps,
  mergeUsersAcrossApps,
  setCombineUsersFlag,
  getAppGroups,
  createAppGroup,
  deleteAppGroup,
  getGroupUsers,
  getGroupUserLogins
} = require('../controllers/appsController'); // Fixed: was appController
const { authenticateToken } = require('../middleware/auth');

// Dashboard route
router.get('/dashboard', authenticateToken, getDashboard);

// App groups routes
router.get('/groups', authenticateToken, getAppGroups);
router.post('/groups', authenticateToken, createAppGroup);
router.delete('/groups/:groupId', authenticateToken, deleteAppGroup);
router.get('/groups/:groupId/users', authenticateToken, getGroupUsers);
router.get('/groups/:groupId/users/:userId/logins', authenticateToken, getGroupUserLogins);

// App management routes
router.post('/createApp', authenticateToken, createApp);
router.get('/getApps', authenticateToken, getMyApps);
router.get('/appDetails/:appId', authenticateToken, getAppDetails);
router.put('/updateApp/:appId', authenticateToken, updateApp);
// App deletion now uses an email confirmation flow
router.post('/deleteApp/:appId/request', authenticateToken, requestAppDeletion);
router.post('/regenerateApiKey/:appId', authenticateToken, regenerateApiKey);

// New routes for app details, users and usage
router.get('/summary/:appId', authenticateToken, getAppSummary);
router.get('/users/:appId/export-csv', authenticateToken, exportUsersCSV);
router.get('/users/:appId', authenticateToken, listAppUsers);
router.get('/users/:appId/:userId/logins', authenticateToken, getUserLoginHistory);
router.post('/users/:appId', authenticateToken, createAppUser);
router.put('/users/:appId/:userId', authenticateToken, updateAppUser);
router.delete('/users/:appId/:userId', authenticateToken, deleteAppUser);
router.put('/users/:appId/:userId/block', authenticateToken, setUserBlocked);
router.get('/usage/:appId', authenticateToken, getAppUsage);

// Email verification and support email routes
router.get('/verify-app-email/:token', verifyAppEmail);
router.put('/support-email/:appId', authenticateToken, updateAppSupportEmail);

// Public confirmation endpoint for app deletion (from email link)
router.get('/confirm-delete/:token', confirmAppDeletion);

module.exports = router;