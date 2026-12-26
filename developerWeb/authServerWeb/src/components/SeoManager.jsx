import { useEffect } from 'react';
import { useLocation } from 'react-router-dom';

const SITE_URL = 'https://authservices.mspkapps.in';
const DEFAULT_IMAGE = `${SITE_URL}/logo.png`;

const ROUTE_SEO = {
  '/': {
    title: 'Auth Platform by MSPK™ Apps — Developer Authentication, 2FA & Account Center',
    description:
      'Production-ready authentication platform for developers. JWT sessions, HMAC-signed SDKs for Node.js, Go, Python & Java, hosted 2FA, Google OAuth, and Unified Group Account Center.',
    robots: 'index, follow',
  },
  '/pricing': {
    title: 'Pricing Plans — Auth Platform by MSPK™ Apps',
    description:
      'Simple, transparent pricing for MSPK™ Auth Platform. Start free and scale with multi-app groups, hosted 2FA, unified accounts, and custom SMTP.',
    robots: 'index, follow',
  },
  '/docs': {
    title: 'Developer Documentation & SDKs — Auth Platform by MSPK™ Apps',
    description:
      'Integrate MSPK™ Auth Platform in minutes with official Node.js, Go, Python, Spring Boot, and Docker Sidecar SDKs, hosted 2FA redirects, and REST APIs.',
    robots: 'index, follow',
  },
  '/policies': {
    title: 'Legal Policies — Auth Platform by MSPK™ Apps',
    description: 'Terms of Service, Privacy Policy, and Refund Policy for MSPK™ Apps Auth Platform.',
    robots: 'index, follow',
  },
  '/terms': {
    title: 'Terms of Service — Auth Platform by MSPK™ Apps',
    description: 'Read the Terms of Service governing MSPK™ Apps Auth Platform and hosted Account Center.',
    robots: 'index, follow',
  },
  '/privacy': {
    title: 'Privacy Policy — Auth Platform by MSPK™ Apps',
    description: 'How MSPK™ Apps Auth Platform collects, processes, and protects developer and end-user data.',
    robots: 'index, follow',
  },
  '/refund': {
    title: 'Refund Policy — Auth Platform by MSPK™ Apps',
    description: 'Subscription billing and refund policy for MSPK™ Apps Auth Platform.',
    robots: 'index, follow',
  },
  '/contact': {
    title: 'Contact Support — Auth Platform by MSPK™ Apps',
    description: 'Get in touch with MSPK™ Apps support for developer onboarding, billing, and security inquiries.',
    robots: 'index, follow',
  },
  '/login': {
    title: 'Sign In — Auth Platform by MSPK™ Apps',
    description: 'Sign in to your MSPK™ Apps Auth Platform developer account.',
    robots: 'noindex, follow',
  },
  '/register': {
    title: 'Create Developer Account — Auth Platform by MSPK™ Apps',
    description: 'Register for a free MSPK™ Apps Auth Platform developer account.',
    robots: 'noindex, follow',
  },
  '/forgot-password': {
    title: 'Reset Password — Auth Platform by MSPK™ Apps',
    description: 'Reset your MSPK™ Apps Auth Platform developer password.',
    robots: 'noindex, nofollow',
  },
};

function upsertMeta(attrName, attrValue, content) {
  let el = document.head.querySelector(`meta[${attrName}="${attrValue}"]`);
  if (!el) {
    el = document.createElement('meta');
    el.setAttribute(attrName, attrValue);
    document.head.appendChild(el);
  }
  el.setAttribute('content', content);
}

function upsertLink(rel, href) {
  let el = document.head.querySelector(`link[rel="${rel}"]`);
  if (!el) {
    el = document.createElement('link');
    el.setAttribute('rel', rel);
    document.head.appendChild(el);
  }
  el.setAttribute('href', href);
}

export default function SeoManager() {
  const { pathname } = useLocation();

  useEffect(() => {
    const cleanPath = pathname === '/' ? '/' : pathname.replace(/\/+$/, '');
    const meta = ROUTE_SEO[cleanPath] || {
      title: 'Developer Portal — Auth Platform by MSPK™ Apps',
      description: 'Manage your MSPK™ Auth Platform developer account, API usage, and billing.',
      robots: 'noindex, nofollow',
    };
    const canonicalUrl = `${SITE_URL}${cleanPath === '/' ? '/' : cleanPath}`;

    document.title = meta.title;
    upsertMeta('name', 'description', meta.description);
    upsertMeta('name', 'robots', meta.robots);
    upsertLink('canonical', canonicalUrl);

    upsertMeta('property', 'og:title', meta.title);
    upsertMeta('property', 'og:description', meta.description);
    upsertMeta('property', 'og:url', canonicalUrl);
    upsertMeta('property', 'og:image', DEFAULT_IMAGE);

    upsertMeta('name', 'twitter:title', meta.title);
    upsertMeta('name', 'twitter:description', meta.description);
    upsertMeta('name', 'twitter:image', DEFAULT_IMAGE);
  }, [pathname]);

  return null;
}
