import { startLiveLabFixture } from './fixture-server.mjs';

const fixture = await startLiveLabFixture();
console.log(`SPECTRE_LIVE_LAB_PORT=${new URL(fixture.url).port}`);
const stop = async () => {
  try { await fixture.stop(); }
  catch (error) { console.error(`fixture shutdown failed: ${error.message}`); process.exitCode = 1; }
};
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
