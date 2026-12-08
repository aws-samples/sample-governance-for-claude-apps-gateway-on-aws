import { afterEach, describe, expect, it } from 'vitest';
import { handler, render, type CustomMessageEvent } from '../../src/cognito/custom-message.js';
import { PRODUCT } from '../../src/cognito/emails.js';

const env = { consoleUrl: 'https://console.example.com/', inviteValidDays: 7 };
const ev = (triggerSource: string): CustomMessageEvent => ({
  triggerSource, userPoolId: 'us-east-1_X',
  request: { codeParameter: '{####}', usernameParameter: '{username}', userAttributes: { email: 'a@example.com' } },
  response: { emailSubject: null, emailMessage: null, smsMessage: null },
});

describe('cognito custom message', () => {
  afterEach(() => { delete process.env.CONSOLE_URL; });

  it('invite keeps both placeholders Cognito requires, links the connect page, and states expiry', () => {
    const m = render(ev('CustomMessage_AdminCreateUser'), env)!;
    expect(m.subject).toBe(`You're invited to the ${PRODUCT}`);
    expect(PRODUCT).toBe('Claude apps gateway');
    expect(m.html).toContain('{username}');
    expect(m.html).toContain('{####}');
    expect(m.html).toContain('href="https://console.example.com/connect"');
    expect(m.html).not.toContain('<img');
    expect(m.html).toContain('expires in 7 days');
    expect(m.html).not.toMatch(/<script/i);
    expect(m.subject.length).toBeLessThanOrEqual(140);
    expect(m.html.length).toBeLessThan(20_000); // Cognito's emailMessage limit
  });

  it('password reset and verification carry the code and their own wording', () => {
    const reset = render(ev('CustomMessage_ForgotPassword'), env)!;
    expect(reset.subject).toMatch(/password reset code/);
    expect(reset.html).toContain('{####}');
    expect(reset.html).not.toContain('{username}');
    for (const s of ['CustomMessage_SignUp', 'CustomMessage_ResendCode', 'CustomMessage_UpdateUserAttribute', 'CustomMessage_VerifyUserAttribute']) {
      const m = render(ev(s), env)!;
      expect(m.subject).toMatch(/^Verify your email/);
      expect(m.html).toContain('{####}');
      expect(m.html.length).toBeLessThan(20_000);
    }
  });

  it('leaves MFA and unknown sources on Cognito defaults', () => {
    expect(render(ev('CustomMessage_Authentication'), env)).toBeNull();
    expect(render(ev('CustomMessage_Something_New'), env)).toBeNull();
  });

  it('handler fills the response, and is a no-op without CONSOLE_URL', async () => {
    expect((await handler(ev('CustomMessage_ForgotPassword'))).response.emailMessage).toBeNull();
    process.env.CONSOLE_URL = 'https://console.example.com';
    const out = await handler(ev('CustomMessage_ForgotPassword'));
    expect(out.response.emailMessage).toContain('{####}');
    expect(out.response.emailSubject).toMatch(/reset/);
  });
});
