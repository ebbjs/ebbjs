import type { APIRoute, GetStaticPaths } from "astro";
import type { ReactNode } from "react";
import satori from "satori";
import { Resvg } from "@resvg/resvg-js";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { getDocs, getPosts } from "./content";

// ── Font loading ────────────────────────────────────────────────────────────

const require = createRequire(import.meta.url);

// Satori reads TTF/OTF/WOFF and rejects the WOFF2 files that the variable
// @fontsource packages ship, so the OG cards read the static WOFF builds. They
// resolve from node_modules at build time, which keeps image generation off the
// network (a Google Fonts outage must not fail `astro build`).
const FONT_PATHS = {
  inter400: "@fontsource/inter/files/inter-latin-400-normal.woff",
  inter700: "@fontsource/inter/files/inter-latin-700-normal.woff",
  jetbrainsMono400: "@fontsource/jetbrains-mono/files/jetbrains-mono-latin-400-normal.woff",
} as const;

let fontCache: {
  inter400: Buffer;
  inter700: Buffer;
  jetbrainsMono400: Buffer;
} | null = null;

export async function loadFonts() {
  if (fontCache) return fontCache;

  const [inter400, inter700, jetbrainsMono400] = await Promise.all([
    readFile(require.resolve(FONT_PATHS.inter400)),
    readFile(require.resolve(FONT_PATHS.inter700)),
    readFile(require.resolve(FONT_PATHS.jetbrainsMono400)),
  ]);

  fontCache = { inter400, inter700, jetbrainsMono400 };
  return fontCache;
}

// ── ASCII background generation ─────────────────────────────────────────────

interface Ripple {
  x: number; // 0-1 normalized
  y: number; // 0-1 normalized
  radius: number;
}

const ASCII_CHARS = [" ", ".", "\u00B7", "\u2218", "\u2022", "\u25CF"];

/**
 * Generate a static ASCII art grid simulating the site's ripple background.
 * Returns a string of rows joined by newlines.
 */
export function generateAsciiGrid(cols: number, rows: number, ripples: Ripple[]): string {
  const waveWidth = 0.06;
  const aspectRatio = 1.8; // chars are taller than wide

  const lines: string[] = [];

  for (let y = 0; y < rows; y++) {
    let line = "";
    for (let x = 0; x < cols; x++) {
      const nx = x / cols;
      const ny = y / rows;

      let maxIntensity = 0;

      for (const ripple of ripples) {
        const dx = (nx - ripple.x) * aspectRatio;
        const dy = ny - ripple.y;
        const distance = Math.sqrt(dx * dx + dy * dy);
        const distFromWave = Math.abs(distance - ripple.radius);

        if (distFromWave < waveWidth) {
          const intensity = 1 - distFromWave / waveWidth;
          maxIntensity = Math.max(maxIntensity, intensity);
        }
      }

      const charIndex = Math.floor(maxIntensity * (ASCII_CHARS.length - 1));
      line += ASCII_CHARS[Math.min(charIndex, ASCII_CHARS.length - 1)];
    }
    lines.push(line);
  }

  return lines.join("\n");
}

/** Default ripple positions for the OG cards */
const DEFAULT_RIPPLES: Ripple[] = [
  { x: 0.15, y: 0.3, radius: 0.25 },
  { x: 0.75, y: 0.7, radius: 0.35 },
  { x: 0.5, y: 0.1, radius: 0.5 },
];

// ── Satori element helpers ──────────────────────────────────────────────────

const COLORS = {
  bg: "#0c0a09",
  textPrimary: "#fafaf9",
  textSecondary: "#a8a29e",
  textMuted: "#57534e",
  asciiText: "#44403c",
  badgeBg: "#1c1917",
  badgeBorder: "#292524",
  badgeText: "#a8a29e",
} as const;

function ebbLogo() {
  return {
    type: "svg" as const,
    props: {
      xmlns: "http://www.w3.org/2000/svg",
      viewBox: "0 0 120 58",
      fill: "none",
      width: 100,
      height: 48,
      children: [
        {
          type: "path" as const,
          props: {
            d: "M 24 41 C 34 0, 45 0, 60 29 C 75 58, 86 58, 96 17",
            stroke: COLORS.textPrimary,
            "stroke-width": "9.5",
            "stroke-linecap": "round",
            fill: "none",
          },
        },
        {
          type: "circle" as const,
          props: { cx: "24", cy: "41", r: "13", fill: COLORS.textPrimary },
        },
        {
          type: "circle" as const,
          props: { cx: "96", cy: "17", r: "13", fill: COLORS.textPrimary },
        },
      ],
    },
  };
}

function asciiBackground(gridText: string) {
  return {
    type: "div" as const,
    props: {
      style: {
        position: "absolute",
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        display: "flex",
        overflow: "hidden",
      },
      children: {
        type: "pre" as const,
        props: {
          style: {
            fontFamily: "JetBrains Mono",
            fontSize: "18px",
            lineHeight: "20px",
            color: COLORS.asciiText,
            margin: 0,
            padding: 0,
            whiteSpace: "pre",
          },
          children: gridText,
        },
      },
    },
  };
}

function badge(text: string) {
  return {
    type: "div" as const,
    props: {
      style: {
        display: "flex",
        fontSize: "20px",
        fontWeight: 400,
        color: COLORS.badgeText,
        backgroundColor: COLORS.badgeBg,
        border: `1px solid ${COLORS.badgeBorder}`,
        borderRadius: "8px",
        padding: "6px 16px",
        fontFamily: "JetBrains Mono",
      },
      children: text,
    },
  };
}

// ── Card builders ───────────────────────────────────────────────────────────

interface OgCardOptions {
  title: string;
  subtitle?: string;
  badge?: string;
}

/**
 * Build the satori virtual-DOM tree for an OG card.
 */
export function buildOgCard({ title, subtitle, badge: badgeText }: OgCardOptions) {
  // Generate ASCII grid sized for 1200x630 at 18px/20px char dimensions
  const gridCols = Math.ceil(1200 / 10.8); // ~111 cols
  const gridRows = Math.ceil(630 / 20); // ~32 rows
  const asciiGrid = generateAsciiGrid(gridCols, gridRows, DEFAULT_RIPPLES);

  const topRow: any[] = [ebbLogo()];
  if (badgeText) {
    topRow.push(badge(badgeText));
  }

  // Scale font size down for longer titles
  const titleFontSize = title.length > 80 ? 44 : title.length > 50 ? 52 : 64;

  const textChildren: any[] = [
    {
      type: "div",
      props: {
        style: {
          fontSize: `${titleFontSize}px`,
          fontWeight: 700,
          letterSpacing: "-0.03em",
          lineHeight: 1.15,
          color: COLORS.textPrimary,
          lineClamp: 3,
          textWrap: "balance",
        },
        children: title,
      },
    },
  ];

  if (subtitle) {
    textChildren.push({
      type: "div",
      props: {
        style: {
          fontSize: "32px",
          fontWeight: 400,
          color: COLORS.textSecondary,
          marginTop: "20px",
          lineHeight: 1.4,
          lineClamp: 2,
          textWrap: "balance",
        },
        children: subtitle,
      },
    });
  }

  return {
    type: "div",
    props: {
      style: {
        display: "flex",
        flexDirection: "column",
        justifyContent: "space-between",
        width: "100%",
        height: "100%",
        backgroundColor: COLORS.bg,
        color: COLORS.textPrimary,
        fontFamily: "Inter",
        padding: "60px 80px",
        position: "relative",
      },
      children: [
        // ASCII background layer
        asciiBackground(asciiGrid),
        // Top bar: logo + optional badge
        {
          type: "div",
          props: {
            style: {
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              position: "relative",
            },
            children: topRow,
          },
        },
        // Bottom: title + subtitle + URL
        {
          type: "div",
          props: {
            style: {
              display: "flex",
              flexDirection: "column",
              position: "relative",
            },
            children: [
              ...textChildren,
              {
                type: "div",
                props: {
                  style: {
                    fontSize: "20px",
                    fontWeight: 400,
                    color: COLORS.textMuted,
                    marginTop: "24px",
                    fontFamily: "JetBrains Mono",
                  },
                  children: "ebbjs.com",
                },
              },
            ],
          },
        },
      ],
    },
  };
}

// ── Rendering ───────────────────────────────────────────────────────────────

/**
 * Render an OG card to a PNG Response.
 */
export async function renderOgImage(options: OgCardOptions): Promise<Response> {
  const fonts = await loadFonts();
  const tree = buildOgCard(options);

  // Satori's input is a React element, but the tree here is an element-shaped
  // literal; the React types want a `key` the renderer does not read.
  const svg = await satori(tree as ReactNode, {
    width: 1200,
    height: 630,
    fonts: [
      { name: "Inter", data: fonts.inter400, weight: 400, style: "normal" as const },
      { name: "Inter", data: fonts.inter700, weight: 700, style: "normal" as const },
      {
        name: "JetBrains Mono",
        data: fonts.jetbrainsMono400,
        weight: 400,
        style: "normal" as const,
      },
    ],
  });

  const resvg = new Resvg(svg, {
    fitTo: { mode: "width", value: 1200 },
  });
  const png = resvg.render().asPng();

  return new Response(new Uint8Array(png), {
    headers: { "Content-Type": "image/png" },
  });
}

// ── Collection cards ────────────────────────────────────────────────────────

// The devlog and docs cards differ only in the collection they walk and the
// badge they stamp. Generating the paths from the same helpers the pages use
// keeps a card from outliving the page it belongs to.
export function staticPathsFor(collection: "devlog" | "docs", badge: string): GetStaticPaths {
  return async () => {
    const entries: { id: string; data: { title: string; description: string } }[] =
      collection === "devlog" ? await getPosts() : await getDocs();

    return entries.map((entry) => ({
      params: { slug: entry.id },
      props: { title: entry.data.title, subtitle: entry.data.description, badge },
    }));
  };
}

/**
 * Shared `GET` for the collection card endpoints; the badge arrives via props.
 */
export const renderOgCard: APIRoute = async ({ props }) => {
  const { title, subtitle, badge } = props as {
    title: string;
    subtitle: string;
    badge: string;
  };

  return renderOgImage({ title, subtitle, badge });
};
