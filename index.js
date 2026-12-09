import { createConfig, createPulseDeckHandler } from '../server/server.js';

const cfg = createConfig(process.env);
const handler = createPulseDeckHandler(cfg);

export default async function vercelHandler(req, res) {
  return handler(req, res);
}
