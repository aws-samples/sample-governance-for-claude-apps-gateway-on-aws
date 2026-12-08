// Claude Desktop managed-configuration files that point the app at the gateway.
// Single source for both the console UI (web/src/lib/onboarding.ts, generated in the browser) and the stack
// (console-stack.ts, published as static files under /connect/ for the public connect page and the invite email).
//
// bootstrapUrl is a managed-configuration key: Claude Desktop reads it from the macOS preference domain
// com.anthropic.claudefordesktop, the Windows policy key SOFTWARE\Policies\Claude, or the root-owned Linux
// file /etc/claude-desktop/managed-settings.json (Claude Desktop configuration reference).
// No imports on purpose: this file is compiled by ts-node (CommonJS) for CDK and by Vite (ESM) for the SPA.

const xml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export const LINUX_SETTINGS_PATH = '/etc/claude-desktop/managed-settings.json';
export const CONNECT_FILES = { mac: 'claude-gateway.mobileconfig', windows: 'claude-gateway.reg', linux: 'managed-settings.json' } as const;

/** uuids: two upper-case UUIDs (payload, profile). Pass stable ones so re-downloads replace rather than duplicate. */
export function macProfile(bootstrapUrl: string, host: string, uuids: [string, string]): string {
  const [inner, outer] = uuids;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>PayloadContent</key>
  <array>
    <dict>
      <key>PayloadType</key><string>com.anthropic.claudefordesktop</string>
      <key>PayloadIdentifier</key><string>com.anthropic.claudefordesktop.gateway.${inner}</string>
      <key>PayloadUUID</key><string>${inner}</string>
      <key>PayloadVersion</key><integer>1</integer>
      <key>PayloadDisplayName</key><string>Claude Desktop via ${xml(host)}</string>
      <key>bootstrapUrl</key><string>${xml(bootstrapUrl)}</string>
    </dict>
  </array>
  <key>PayloadDisplayName</key><string>Claude apps gateway</string>
  <key>PayloadDescription</key><string>Points Claude Desktop at ${xml(host)}. Remove it in System Settings → Profiles.</string>
  <key>PayloadIdentifier</key><string>com.anthropic.claudefordesktop.gateway.profile.${outer}</string>
  <key>PayloadType</key><string>Configuration</string>
  <key>PayloadUUID</key><string>${outer}</string>
  <key>PayloadVersion</key><integer>1</integer>
  <key>PayloadScope</key><string>User</string>
</dict>
</plist>
`;
}

export function windowsReg(bootstrapUrl: string): string {
  return `Windows Registry Editor Version 5.00\r\n\r\n[HKEY_CURRENT_USER\\SOFTWARE\\Policies\\Claude]\r\n"bootstrapUrl"="${bootstrapUrl.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"\r\n`;
}

export const linuxJson = (bootstrapUrl: string) => `${JSON.stringify({ bootstrapUrl }, null, 2)}\n`;

/** One copy-paste command that installs the Linux file root-owned and read-only for users, as Claude Desktop requires. */
export const linuxInstallCommand = (fileUrl: string) =>
  `sudo mkdir -p /etc/claude-desktop && curl -fsSL '${fileUrl.replace(/'/g, '')}' | sudo tee ${LINUX_SETTINGS_PATH} >/dev/null && sudo chmod 644 ${LINUX_SETTINGS_PATH}`;

/** UUID-shaped string from 32+ hex chars (e.g. a sha256), so the stack can publish a stable profile. */
export const uuidFromHex = (hex: string) =>
  `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`.toUpperCase();
