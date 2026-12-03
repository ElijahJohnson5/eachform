import type { NextConfig } from 'next';

const config: NextConfig = {
  // Job photos are synthetic references; no `next/image` optimization (and no sharp).
  images: { unoptimized: true },
  // Don't let `next dev` write an AGENTS.md into the app.
  agentRules: false,
};

export default config;
