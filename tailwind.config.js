/** @type {import('tailwindcss').Config} */
export default {
  content: [
    "./index.html",
    "./src/**/*.{js,ts,jsx,tsx}",
  ],
  // Colour alpha is written `bg-x/50`, never `bg-opacity-50`: with these on, every
  // colour utility carries its own `--tw-*-opacity` variable, ~10% of the stylesheet.
  corePlugins: {
    backgroundOpacity: false,
    textOpacity: false,
    borderOpacity: false,
    divideOpacity: false,
    placeholderOpacity: false,
    ringOpacity: false,
  },
  theme: {
    extend: {
      colors: {
        hyphon: {
          deep: 'var(--hyphon-bg-deep)',
          chassis: 'var(--hyphon-bg-chassis)',
          panel: 'var(--hyphon-bg-panel)',
          surface: 'var(--hyphon-bg-surface)',
          inset: 'var(--hyphon-bg-inset)',
          raised: 'var(--hyphon-bg-raised)',
        },
      },
      fontFamily: {
        orbitron: ['var(--hyphon-font-display)'],
        mono: ['var(--hyphon-font-data)'],
      },
      // Layers, lowest first. Page-level UI takes one of these, not a number.
      // An overlay needs <OverlayPortal> too: inside <main> or a panel, its
      // z-index only counts inside that.
      zIndex: {
        bar: '40',
        popover: '50',
        modal: '60',
        toast: '100',
        blocking: '200',
      },
      boxShadow: {
        'hyphon-panel': 'var(--hyphon-shadow-panel)',
        'hyphon-toolbar': 'var(--hyphon-shadow-toolbar)',
        'hyphon-glow-cyan': 'var(--hyphon-shadow-glow-cyan)',
      },
      borderRadius: {
        hyphon: 'var(--hyphon-radius-lg)',
      },
    },
  },
  plugins: [],
}
