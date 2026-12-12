'use strict';

const { emailClient } = require('../services/emailClient');

/**
 * Send email using @mspkapps/email-client built-in methods
 */
async function send({
  to,
  subject,
  html,
  fromName = 'MSPK™ Auth Server',
  smtpProfileName = 'default',
  parentRefId = null,
  threadId = null,
  metadata = {},
}) {
  try {
    const resp = await emailClient.send({
      to: Array.isArray(to) ? to : [to],
      subject,
      html,
      fromName,
      smtpProfileName: smtpProfileName || 'default',
      parentRefId,
      threadId,
      metadata,
    });

    return {
      success: resp?.success !== false,
      data: resp,
      refId: resp?.refId,
      threadId: resp?.threadId,
    };
  } catch (err) {
    console.error('[EmailServiceClient] Email dispatch failed:', err.message || err);
    return { success: false, error: err.message || err };
  }
}

/**
 * Send an email to a developer (Auth Server's direct user)
 */
async function sendDevEmail({ to, subject, html, fromName, metadata }) {
  return send({
    to,
    subject,
    html,
    fromName: fromName || 'MSPK™ Auth Server',
    smtpProfileName: 'support',
    metadata,
  });
}

/**
 * Send an email to an end-user of a developer's app (indirect users)
 */
async function sendAppUserEmail({ to, subject, html, fromName, smtpProfileName, parentRefId, threadId, metadata }) {
  return send({
    to,
    subject,
    html,
    fromName: fromName || 'MSPK™ Auth Server',
    smtpProfileName: smtpProfileName || 'default',
    parentRefId,
    threadId,
    metadata,
  });
}

/**
 * Developer-triggered custom email (POST /:apiKey/mail/send endpoint)
 */
async function sendAppMail({ to, subject, html, fromName, smtpProfileName, parentRefId, threadId, metadata }) {
  return send({
    to,
    subject,
    html,
    fromName: fromName || 'MSPK™ Auth Server',
    smtpProfileName: smtpProfileName || 'default',
    parentRefId,
    threadId,
    metadata,
  });
}

module.exports = {
  send,
  sendDevEmail,
  sendAppUserEmail,
  sendAppMail,
};
