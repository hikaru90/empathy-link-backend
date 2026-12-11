import * as brevo from '@getbrevo/brevo';
import { expo } from "@better-auth/expo";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { bearer } from "better-auth/plugins/bearer";
import { eq } from "drizzle-orm";
import 'dotenv/config';
import type { Context } from 'hono';
import * as schema from '../../drizzle/schema.js';
import {
  authDebug,
  buildTrustedOrigins,
  resolvePublicApiUrl,
} from './auth-origins.js';
import { db } from './db.js';

/**
 * In-memory store for verification links (used for testing)
 */
export const lastVerificationLinks = new Map<string, string>();

/**
 * Send verification email to user using Brevo
 * 
 * SECURITY: This function uses BREVO_API_KEY from server-side environment variables only.
 * The API key is NEVER exposed to the frontend or client-side code.
 * 
 * Requirements:
 * - BREVO_API_KEY must be set in backend .env file (server-side only)
 * - BREVO_FROM_EMAIL (optional) - verified sender email address
 * 
 * IMPORTANT: Never:
 * - Add BREVO_API_KEY to frontend .env files
 * - Use EXPO_PUBLIC_ prefix (would expose to frontend)
 * - Log or return the API key in API responses
 * - Commit .env files to git
 */
export async function sendVerificationEmail({ user, url, token }: { user: { email: string; name: string | null }, url: string, token: string }) {
  // SECURITY: Only access from server-side process.env (never exposed to frontend)
  console.log('sendVerificationEmail');
  
  // Get frontend URL from environment variable (defaults to localhost:8081 for development)
  const frontendUrl = process.env.FRONTEND_URL || process.env.EXPO_APP_URL || 'http://localhost:8081';
  
  // Transform the verification URL to point to the frontend app instead of the backend
  // Better Auth generates URLs like: http://localhost:4000/api/auth/verify-email?token=...&callbackURL=/
  // We need: http://localhost:8081/verify-email-token?token=...
  let verificationUrl = url;
  
  try {
    const urlObj = new URL(url);
    // Extract the token from the query parameters
    const tokenParam = urlObj.searchParams.get('token');
    
    if (tokenParam) {
      // Build new URL pointing to frontend verification handler
      verificationUrl = `${frontendUrl}/verify-email-token?token=${encodeURIComponent(tokenParam)}`;
      console.log('Transformed verification URL from backend to frontend:', verificationUrl);
    } else {
      console.warn('No token found in verification URL, using original URL:', url);
    }
  } catch (error) {
    console.error('Error transforming verification URL:', error);
    // Fallback to original URL if transformation fails
    verificationUrl = url;
  }

  // Store the link for testing purposes
  lastVerificationLinks.set(user.email, verificationUrl);
  
  const brevoApiKey = process.env.BREVO_API_KEY;
  
  if (!brevoApiKey) {
    console.error('❌ BREVO_API_KEY is not set. Cannot send verification email.');
    console.log('Email verification required for:', user.email);
    console.log('Original URL:', url);
    console.log('Transformed URL:', verificationUrl);
    // SECURITY: Never log the token or API key
    console.log('Verification token: [REDACTED]');
    return;
  }

  try {
    const apiInstance = new brevo.TransactionalEmailsApi();
    // Set API key
    apiInstance.setApiKey(brevo.TransactionalEmailsApiApiKeys.apiKey, brevoApiKey);

    const sendSmtpEmail = new brevo.SendSmtpEmail();
    
    // Set sender
    sendSmtpEmail.sender = {
      name: 'pause',
      email: process.env.BREVO_FROM_EMAIL || 'noreply@empathy-link.de',
    };

    // Set recipient
    sendSmtpEmail.to = [{
      email: user.email,
      name: user.name || user.email,
    }];

    const userName = user.name || 'Nutzer';

    // Set email content
    let subject = 'Bestätige deine E-Mail-Adresse - pause';
    let htmlContent = '';
    
    // Try to fetch template from DB
    try {
        const result = await db.select({
            subject: schema.emailTemplateVersions.subject,
            content: schema.emailTemplateVersions.content
        })
        .from(schema.emailTemplates)
        .innerJoin(schema.emailTemplateVersions, eq(schema.emailTemplates.currentVersionId, schema.emailTemplateVersions.id))
        .where(eq(schema.emailTemplates.name, 'verification_email'))
        .limit(1);

        if (result.length > 0) {
            const template = result[0];
            if (template.subject) subject = template.subject;
            if (template.content) {
                htmlContent = template.content
                    .replace(/\$\{userName\}/g, userName)
                    .replace(/\$\{verificationUrl\}/g, verificationUrl)
                    .replace(/\$\{year\}/g, new Date().getFullYear().toString());
            }
        }
    } catch (e) {
        console.warn('Failed to fetch email template, using default.', e);
    }

    if (!htmlContent) {
        console.warn('⚠️ Verification email template "verification_email" not found in database. Using minimal fallback.');
        htmlContent = `
        <!DOCTYPE html>
        <html>
        <head><meta charset="utf-8"></head>
        <body style="font-family: sans-serif; padding: 20px;">
            <h2>E-Mail bestätigen</h2>
            <p>Hallo ${userName},</p>
            <p>Bitte bestätige deine E-Mail-Adresse, indem du auf diesen Link klickst:</p>
            <p><a href="${verificationUrl}">${verificationUrl}</a></p>
            <p><small>Link gültig für 24 Stunden.</small></p>
        </body>
        </html>`;
    }

    sendSmtpEmail.subject = subject;
    // sendSmtpEmail.htmlContent is set later

    const textContent = `
Hallo ${userName}!

Vielen Dank für deine Registrierung bei pause. Um dein Konto zu aktivieren, 
bitte bestätige deine E-Mail-Adresse, indem du auf den folgenden Link klickst:

${verificationUrl}

Dieser Link ist 24 Stunden gültig. Falls du diese E-Mail nicht angefordert hast, 
kannst du sie einfach ignorieren.

© ${new Date().getFullYear()} pause. Alle Rechte vorbehalten.
    `.trim();

    sendSmtpEmail.htmlContent = htmlContent;
    sendSmtpEmail.textContent = textContent;

    // Send email
    const result = await apiInstance.sendTransacEmail(sendSmtpEmail);
    // SECURITY: Only log success status, never log API keys or sensitive data
    console.log('✅ Verification email sent successfully via Brevo to:', user.email);
  } catch (error: any) {
    console.error('❌ Error sending verification email via Brevo:', error.message);
    // SECURITY: Never log full error response which might contain API keys
    if (error.response?.body) {
      console.error('Error response status:', error.response.status);
    }
    // Fallback: log the verification link (for development only)
    console.log('Fallback - Email verification required for:', user.email);
    console.log('Original verification URL:', url);
    console.log('Transformed verification URL:', verificationUrl);
    // SECURITY: Never log tokens in production
    if (process.env.NODE_ENV === 'development') {
      console.log('Verification token:', token);
    }
  }
}

// Better Auth uses the request Host (and forwarded headers) to build OAuth redirect_uri.
const isProduction = process.env.NODE_ENV === 'production';
const fallbackUrl = resolvePublicApiUrl();

const cookieSecure =
  isProduction || (fallbackUrl ? fallbackUrl.startsWith('https://') : false);
// Browsers require SameSite=None cookies to also be Secure. If we're on plain http (local dev),
// fall back to Lax so cookies aren't silently rejected.
const cookieSameSite: 'lax' | 'none' = cookieSecure ? 'none' : 'lax';

export const auth = betterAuth({
  baseURL: {
    allowedHosts: [
      'localhost:4000',
      'localhost:*',
      '*.clustercluster.de',
      '*.ts.net',
      ...(fallbackUrl ? [new URL(fallbackUrl).host] : []),
    ],
    ...(fallbackUrl ? { fallback: fallbackUrl } : {}),
    protocol: cookieSecure ? 'https' : 'auto',
  },
  basePath: '/api/auth',
  plugins: [bearer(), expo()],
  database: drizzleAdapter(db, {
    provider: "pg",
    schema,
  }),
  socialProviders: {
    ...(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET && {
      google: {
        clientId: process.env.GOOGLE_CLIENT_ID,
        clientSecret: process.env.GOOGLE_CLIENT_SECRET,
      },
    }),
    ...(process.env.APPLE_CLIENT_ID && process.env.APPLE_CLIENT_SECRET && {
      apple: {
        clientId: process.env.APPLE_CLIENT_ID,
        clientSecret: process.env.APPLE_CLIENT_SECRET,
        ...(process.env.APPLE_APP_BUNDLE_IDENTIFIER && {
          appBundleIdentifier: process.env.APPLE_APP_BUNDLE_IDENTIFIER,
        }),
      },
    }),
  },
  emailAndPassword: {
    enabled: true,
    requireEmailVerification: true,
    // Password validation is handled by better-auth defaults
    // Default minimum length is 8 characters
    // If you need custom validation, you can add it here
  },
  emailVerification: {
    sendVerificationEmail,
    autoSignInAfterVerification: true,
  },
  trustedOrigins: async (request) =>
    buildTrustedOrigins(request, isProduction),
  advanced: {
    // Configure cookies:
    // - For cross-site frontends (e.g. localhost app → remote API), we need SameSite=None so XHR sends cookies.
    // - SameSite=None requires Secure, so we only use it when we know we're on https.
    defaultCookieAttributes: {
      sameSite: cookieSameSite,
      secure: cookieSecure,
      httpOnly: true,
      // Don't set domain - let browser handle it per origin
    },
  },
  user: {
    additionalFields: {
      role: {
        type: "string",
        defaultValue: "user",
      },
    },
  },
});

export const ensureAdmin = (c: Context) => {
  const user = c.get('user');
  authDebug('ensureAdmin', {
    hasUser: !!user,
    userId: user?.id,
    role: user?.role,
    allowed: !!(user && user.role === 'admin'),
  });
  if (!user || user.role !== 'admin') {
    return c.json({ error: 'Unauthorized' }, 401);
  }
  return null;
};
