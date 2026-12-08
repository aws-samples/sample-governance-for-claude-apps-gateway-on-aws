import type { Config } from 'tailwindcss';

// Tokens are CSS variables (src/styles/tokens.css) so light/dark is a swap, not a rebuild.
export default {
  darkMode: 'class',
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      // `fit:` = the viewport is big enough for a fixed page with one scrolling region (public /connect page).
      // Smaller or shorter screens fall back to normal page scrolling.
      // `wide:` = 1400 px, for an extra table column (named, because a raw screen disables min-[…] variants).
      // `phone:` (<768) / `belowlg:` (<1024) stand in for max-md / max-lg, which Tailwind turns off once a screen isn't a plain min-width.
      screens: { wide: '1400px', fit: { raw: '(min-width: 640px) and (min-height: 600px)' }, phone: { raw: '(max-width: 767.98px)' }, belowlg: { raw: '(max-width: 1023.98px)' } },
      // color-mix + <alpha-value> so opacity modifiers (bg-ok/15) work on CSS-variable colors. Mixed in sRGB:
      // in oklch, Chrome shifts pale low-chroma colours toward pink even at 100% (#EDF2FA painted as #F9EFF1).
      colors: Object.fromEntries(
        ['bg', 'panel', 'panel-2', 'line', 'line-strong', 'fg', 'fg-2', 'fg-3', 'accent', 'accent-fg', 'accent-soft', 'purple', 'ok', 'warn', 'bad', 'info', 'brand', 'brand-fg', 'side-bg', 'side-hover', 'side-active-bg', 'side-active-fg', 'side-bar',
          'net-served', 'net-blocked', 'net-would', 'net-invalid', 'net-missing', 'net-policy', 'net-flow', 'net-flow-head', 'net-track', 'net-signin-fg'].map((k) => [
          k, `color-mix(in srgb, var(--${k}) calc(<alpha-value> * 100%), transparent)`,
        ]),
      ),
      fontFamily: {
        sans: ['ui-sans-serif', 'system-ui', '-apple-system', 'Segoe UI', 'sans-serif'],
        mono: ['ui-monospace', 'SFMono-Regular', 'Menlo', 'monospace'],
      },
      // Ink type scale. Each size has a role and its own line height; nothing below 12 px.
      fontSize: {
        xs: ['12px', { lineHeight: '18px' }], // captions, meta, chips, table headers
        sm: ['13px', { lineHeight: '20px' }], // labels, table cells, mono values, nav
        base: ['14px', { lineHeight: '22px' }], // body
        md: ['16px', { lineHeight: '24px' }], // section and panel titles
        lg: ['20px', { lineHeight: '28px' }], // card headings, large values
        xl: ['24px', { lineHeight: '32px' }],
        '2xl': ['28px', { lineHeight: '36px' }], // page title
        '3xl': ['32px', { lineHeight: '40px' }], // metrics
      },
      borderRadius: { card: '10px', ctl: '7px' },
      boxShadow: { pop: '0 8px 32px rgba(0,0,0,.4)', card: 'var(--shadow-card)' },
    },
  },
  plugins: [],
} satisfies Config;
