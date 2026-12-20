import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  // The delivery client is a workspace package compiled to CommonJS.
  transpilePackages: ['@gcms/delivery-client'],
};

export default nextConfig;
