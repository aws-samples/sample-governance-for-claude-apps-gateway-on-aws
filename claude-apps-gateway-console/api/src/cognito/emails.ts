// Branded HTML emails for the gateway's Cognito pool, rendered by the custom-message trigger (custom-message.ts).
// Cognito substitutes {username} and {####} after the trigger returns; AdminCreateUser messages MUST contain both
// placeholders or Cognito silently falls back to its default text.
// Email-safe HTML only: tables, inline styles, a hosted PNG logo (many clients don't render SVG), no scripts.

export const PRODUCT = 'Claude apps gateway';
export const TAGLINE = 'Claude, inside your own AWS account.';

export interface EmailEnv {
  /** Public console origin, e.g. https://d111111abcdef8.cloudfront.net (logo + connect page live here). */
  consoleUrl: string;
  /** Days a temporary password stays valid (pool AdminCreateUserConfig). */
  inviteValidDays: number;
}
export interface Email { subject: string; html: string }

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const origin = (u: string) => u.replace(/\/+$/, '');

const C = { navy: '#0C1A2C', ink: '#0E1320', body: '#465063', muted: '#5E677A', line: '#DFE7F5', tint: '#F5F8FF', accent: '#1F3266', blue: '#3D6BFF' };
const FONT = "-apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif";
const MONO = "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace";

const p = (html: string) => `<p style="margin:0 0 14px;font:15px/1.6 ${FONT};color:${C.body}">${html}</p>`;
const h1 = (text: string) => `<h1 style="margin:0 0 12px;font:600 21px/1.35 ${FONT};color:${C.ink}">${text}</h1>`;
/** A highlighted value (code or credential). Keeps Cognito placeholders intact; callers pass trusted strings. */
const value = (label: string, v: string) => `
  <tr><td style="padding:10px 14px;border-top:1px solid ${C.line};font:13px/1.4 ${FONT};color:${C.muted};width:150px">${label}</td>
      <td style="padding:10px 14px;border-top:1px solid ${C.line};font:600 15px/1.4 ${MONO};color:${C.ink};word-break:break-all">${v}</td></tr>`;
const values = (rows: string) => `<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="margin:4px 0 18px;border:1px solid ${C.line};border-top:0;border-radius:8px;border-collapse:separate;background:#FFFFFF">${rows}</table>`;
const button = (href: string, text: string) => `
  <table role="presentation" cellpadding="0" cellspacing="0" style="margin:6px 0 18px"><tr><td style="border-radius:8px;background:${C.accent}">
    <a href="${esc(href)}" style="display:inline-block;padding:11px 20px;font:600 15px/1 ${FONT};color:#FFFFFF;text-decoration:none;border-radius:8px">${text}</a>
  </td></tr></table>`;
const step = (n: number, title: string, body: string) => `
  <tr><td valign="top" style="padding:0 12px 16px 0;width:28px">
        <div style="width:26px;height:26px;border-radius:13px;background:${C.tint};border:1px solid ${C.line};text-align:center;font:600 13px/26px ${FONT};color:${C.accent}">${n}</div></td>
      <td valign="top" style="padding:2px 0 16px"><div style="font:600 15px/1.4 ${FONT};color:${C.ink}">${title}</div>
        <div style="margin-top:3px;font:14px/1.55 ${FONT};color:${C.body}">${body}</div></td></tr>`;

export function layout(_env: EmailEnv, preheader: string, content: string, footer: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><title>${esc(PRODUCT)}</title></head>
<body style="margin:0;padding:0;background:${C.tint}">
<div style="display:none;max-height:0;overflow:hidden;opacity:0">${esc(preheader)}</div>
<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="background:${C.tint}"><tr><td align="center" style="padding:28px 12px">
  <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="max-width:580px">
    <tr><td style="padding:0 4px 16px">
      <table role="presentation" cellpadding="0" cellspacing="0"><tr>
        <td valign="middle"><div style="font:600 17px/1.2 ${FONT};color:${C.navy}">${PRODUCT}</div></td>
      </tr></table>
    </td></tr>
    <tr><td style="background:#FFFFFF;border:1px solid ${C.line};border-radius:12px;padding:28px 28px 12px">${content}</td></tr>
    <tr><td style="padding:16px 6px 0;font:12px/1.6 ${FONT};color:${C.muted}">
      <div style="font-weight:600;color:${C.body}">${TAGLINE}</div>
      <div>${footer}</div>
    </td></tr>
  </table>
</td></tr></table>
</body></html>`;
}

/** Invitation with a temporary password (CustomMessage_AdminCreateUser). */
export function inviteEmail(env: EmailEnv, username: string, code: string): Email {
  const connect = `${origin(env.consoleUrl)}/connect`;
  const days = env.inviteValidDays;
  const content = [
    h1('You have access to Claude'),
    p(`An administrator added you to the <strong style="color:${C.ink}">${PRODUCT}</strong>, your organization's way to use Claude Desktop through its own AWS account.`),
    values(value('Sign in with', username) + value('Temporary password', code)),
    `<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="margin:6px 0 4px">
      ${step(1, 'Install Claude Desktop', `Download it from <a href="https://claude.ai/download" style="color:${C.blue}">claude.ai/download</a> if you don't have it yet.`)}
      ${step(2, 'Connect it to the gateway', `Open the setup page on that computer and follow the steps for macOS or Windows. You'll download one small settings file.`)}
      ${step(3, 'Sign in', `Open Claude Desktop and sign in with the details above. You'll choose your own password the first time${days ? `; the temporary one expires in ${days} days` : ''}.`)}
    </table>`,
    button(connect, 'Set up Claude Desktop'),
    p(`<span style="font-size:13px;color:${C.muted}">Or paste this link into your browser: <a href="${esc(connect)}" style="color:${C.blue};word-break:break-all">${esc(connect)}</a></span>`),
  ].join('');
  return {
    subject: `You're invited to the ${PRODUCT}`,
    html: layout(env, `Your sign-in details and a two-minute setup for Claude Desktop.`, content,
      `You're receiving this because an administrator invited you. If you weren't expecting it, you can ignore this email.`),
  };
}

/** One-time code: password reset, email verification, resend. */
export function codeEmail(env: EmailEnv, kind: 'reset' | 'verify', code: string): Email {
  const reset = kind === 'reset';
  const content = [
    h1(reset ? 'Reset your password' : 'Verify your email address'),
    p(reset ? 'Use this code to choose a new password for Claude Desktop and the Admin Center.' : 'Use this code to confirm this email address for your Claude apps gateway account.'),
    values(value(reset ? 'Reset code' : 'Verification code', code)),
    p(`<span style="font-size:13px;color:${C.muted}">Enter it on the page that asked for it. Never share this code with anyone.</span>`),
  ].join('');
  return {
    subject: reset ? `Your ${PRODUCT} password reset code` : `Verify your email for the ${PRODUCT}`,
    html: layout(env, reset ? 'Your password reset code is inside.' : 'Your verification code is inside.', content,
      reset ? `If you didn't ask to reset your password, you can ignore this email; your password stays the same.`
            : `If you didn't request this, you can ignore this email.`),
  };
}
