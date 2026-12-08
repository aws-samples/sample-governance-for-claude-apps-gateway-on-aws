// Cognito "custom message" trigger for the gateway's user pool: branded invite, password-reset and verification
// emails. Attached to the pool by api/scripts/cognito-branding.mjs; deployed by ClaudeConsoleStack.
// It only rewrites email text. Anything it doesn't recognise (SMS, MFA codes) is returned unchanged, and a failure
// to render also returns the event unchanged, so Cognito falls back to its default message instead of failing sign-in.
import { codeEmail, inviteEmail, type Email, type EmailEnv } from './emails.js';

export interface CustomMessageEvent {
  triggerSource: string;
  userPoolId?: string;
  request: { codeParameter?: string; usernameParameter?: string | null; userAttributes?: Record<string, string> };
  response: { emailSubject?: string | null; emailMessage?: string | null; smsMessage?: string | null };
}

export function envFromProcess(): EmailEnv {
  return { consoleUrl: process.env.CONSOLE_URL ?? '', inviteValidDays: Number(process.env.INVITE_VALID_DAYS ?? 7) };
}

/** Pure: event → email for the trigger sources we brand, or null to keep Cognito's default. */
export function render(event: CustomMessageEvent, env: EmailEnv): Email | null {
  const code = event.request.codeParameter ?? '{####}';
  switch (event.triggerSource) {
    case 'CustomMessage_AdminCreateUser':
      return inviteEmail(env, event.request.usernameParameter ?? '{username}', code);
    case 'CustomMessage_ForgotPassword':
      return codeEmail(env, 'reset', code);
    case 'CustomMessage_SignUp':
    case 'CustomMessage_ResendCode':
    case 'CustomMessage_UpdateUserAttribute':
    case 'CustomMessage_VerifyUserAttribute':
      return codeEmail(env, 'verify', code);
    default:
      return null; // CustomMessage_Authentication (MFA) and anything new: Cognito's default text
  }
}

export async function handler(event: CustomMessageEvent): Promise<CustomMessageEvent> {
  try {
    const env = envFromProcess();
    if (!env.consoleUrl) return event;
    const email = render(event, env);
    if (email) { event.response.emailSubject = email.subject; event.response.emailMessage = email.html; }
    console.log(JSON.stringify({ evt: 'cognito.custom_message', source: event.triggerSource, branded: !!email, bytes: email?.html.length ?? 0 }));
  } catch (e) {
    console.error(JSON.stringify({ evt: 'cognito.custom_message.error', source: event.triggerSource, error: (e as Error).message }));
  }
  return event;
}
