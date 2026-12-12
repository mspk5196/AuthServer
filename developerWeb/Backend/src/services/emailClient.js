const { emailclient, EmailClient } = require('@mspkapps/email-client');

/**
 * Central Email Service Client for Auth Server (Developer Backend)
 * Uses @mspkapps/email-client built-in methods and environment variables
 * (MSPK_EMAIL_KEY_ID / MSPK_EMAIL_KEY_SECRET).
 */
module.exports = {
  EmailClient,
  emailClient: emailclient,
};
