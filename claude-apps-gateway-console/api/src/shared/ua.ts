// User agent → the tool that sent the request. Shared by the API (facets) and the web app (labels).
// A user agent is whatever the client says it is: scanners often claim to be a browser, so "Browser" means
// "claims to be a browser". Our own clients are recognised first so they never read as unknown traffic.
export type ToolKind = 'ours' | 'scanner' | 'crawler' | 'library' | 'browser' | 'unknown';
export interface Tool { name: string; kind: ToolKind }

const RULES: Array<[RegExp, string, ToolKind]> = [
  // Our clients
  [/^claude-cli\/[\d.]+ \([^)]*local-agent/i, 'Claude Desktop (Code)', 'ours'],
  [/^claude-cli\//i, 'Claude Code', 'ours'],
  [/\bClaude\/[\d.]+/i, 'Claude Desktop', 'ours'],
  [/^OTel-OTLP-Exporter-JavaScript/i, 'Claude telemetry', 'ours'],
  // Vulnerability scanners and internet-wide survey tools
  [/nuclei/i, 'Nuclei', 'scanner'], [/zgrab/i, 'ZGrab', 'scanner'], [/masscan/i, 'masscan', 'scanner'], [/nmap/i, 'Nmap', 'scanner'],
  [/sqlmap/i, 'sqlmap', 'scanner'], [/nikto/i, 'Nikto', 'scanner'], [/wpscan/i, 'WPScan', 'scanner'], [/gobuster/i, 'Gobuster', 'scanner'],
  [/ffuf/i, 'ffuf', 'scanner'], [/feroxbuster/i, 'feroxbuster', 'scanner'], [/dirbuster|dirb\b/i, 'DirBuster', 'scanner'],
  [/projectdiscovery|httpx/i, 'ProjectDiscovery httpx', 'scanner'], [/CensysInspect|censys/i, 'Censys', 'scanner'],
  [/Expanse|Palo Alto Networks/i, 'Palo Alto Expanse', 'scanner'], [/shodan/i, 'Shodan', 'scanner'], [/LeakIX|l9explore|l9tcpid/i, 'LeakIX', 'scanner'],
  [/Nessus/i, 'Nessus', 'scanner'], [/Qualys/i, 'Qualys', 'scanner'], [/ModatScanner/i, 'Modat', 'scanner'], [/internet-measurement|InternetMeasurement/i, 'Internet measurement', 'scanner'],
  [/Odin|BitSight|netcraft/i, 'Internet survey', 'scanner'], [/Keydrop|abuse\.xmco|Hello from Palo/i, 'Internet survey', 'scanner'],
  // Search engines and crawlers
  [/Googlebot|Google-InspectionTool|GoogleOther/i, 'Googlebot', 'crawler'], [/bingbot/i, 'Bingbot', 'crawler'], [/YandexBot/i, 'YandexBot', 'crawler'],
  [/Baiduspider/i, 'Baiduspider', 'crawler'], [/DuckDuckBot/i, 'DuckDuckBot', 'crawler'], [/AhrefsBot|SemrushBot|MJ12bot|DotBot|PetalBot/i, 'SEO crawler', 'crawler'],
  [/GPTBot|ClaudeBot|anthropic-ai|CCBot|PerplexityBot|Bytespider/i, 'AI crawler', 'crawler'], [/bot\b|crawler|spider/i, 'Other bot', 'crawler'],
  // HTTP libraries and command-line tools
  [/^curl\//i, 'curl', 'library'], [/^Wget/i, 'Wget', 'library'], [/python-requests/i, 'Python requests', 'library'], [/python-httpx/i, 'Python httpx', 'library'],
  [/aiohttp/i, 'Python aiohttp', 'library'], [/^Python-urllib/i, 'Python urllib', 'library'], [/Go-http-client/i, 'Go net/http', 'library'],
  [/okhttp/i, 'OkHttp', 'library'], [/^Java\//i, 'Java', 'library'], [/axios/i, 'axios', 'library'], [/^node(-fetch)?$|^undici/i, 'Node.js', 'library'],
  [/libwww-perl/i, 'Perl LWP', 'library'], [/^Ruby/i, 'Ruby', 'library'], [/PostmanRuntime/i, 'Postman', 'library'], [/HTTPie/i, 'HTTPie', 'library'],
  // Claimed browsers (last: many tools fake these)
  [/Edg\//, 'Edge (claimed)', 'browser'], [/Firefox\//, 'Firefox (claimed)', 'browser'], [/Chrome\//, 'Chrome (claimed)', 'browser'],
  [/Safari\//, 'Safari (claimed)', 'browser'], [/^Mozilla\//, 'Browser (claimed)', 'browser'],
];

export function toolOf(ua: string | null | undefined, ctx: { apiKey?: boolean; path?: string } = {}): Tool {
  const s = (ua ?? '').trim();
  // The console's Lambda calls the gateway's admin API with its read key (x-api-key) and Node's default agent.
  if (ctx.apiKey && /^\/v1\/organizations\//.test(ctx.path ?? '') && /^node$/i.test(s)) return { name: 'Admin Center (admin API)', kind: 'ours' };
  if (!s) return { name: '(no user agent)', kind: 'unknown' };
  for (const [rx, name, kind] of RULES) if (rx.test(s)) return { name, kind };
  return { name: s.length > 40 ? `${s.slice(0, 40)}…` : s, kind: 'unknown' };
}

