// PostCSS config — wires Tailwind v4 into the Next.js build.
// Without this file @tailwindcss/postcss (in devDependencies) is never
// invoked and globals.css ships verbatim: no utilities, no @theme
// processing, the whole UI renders unstyled (QA Bug 1, Phase 4a fix
// round). Tailwind v4's PostCSS plugin reads `@import "tailwindcss"`
// and the `@theme` block in src/app/globals.css.
export default {
  plugins: {
    "@tailwindcss/postcss": {},
  },
};
