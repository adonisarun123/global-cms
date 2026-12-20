import { safeEqual } from '../platform/keys';

/** Authenticates the connector worker with a shared secret (WORKER_TOKEN). */
export default (policyContext: any) => {
  const expected = process.env.WORKER_TOKEN;
  const given = policyContext.request?.header?.['x-gcms-worker-token'];
  if (!expected || expected.length < 24 || typeof given !== 'string') return false;
  return safeEqual(given, expected);
};
