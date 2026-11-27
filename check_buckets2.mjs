import { S3Client, ListBucketsCommand } from '@aws-sdk/client-s3';
import { NodeHttpHandler } from '@smithy/node-http-handler';
import fs from 'node:fs';
const env = {};
for (const line of fs.readFileSync('.env.local', 'utf8').split('\n')) {
  const i = line.indexOf('=');
  if (i > 0 && !line.startsWith('#')) env[line.slice(0, i)] = line.slice(i + 1).replace(/^"|"$/g, '');
}
console.log('endpoint:', env.AWS_ENDPOINT_URL_S3);
const s3 = new S3Client({
  endpoint: env.AWS_ENDPOINT_URL_S3,
  region: env.AWS_REGION,
  credentials: { accessKeyId: env.AWS_ACCESS_KEY_ID, secretAccessKey: env.AWS_SECRET_ACCESS_KEY },
  requestHandler: new NodeHttpHandler({ connectionTimeout: 5000 }),
  logger: { debug: (...a) => console.log('[sdk]', ...a), info: () => {}, warn: (...a) => console.log('[sdk-warn]', ...a), error: (...a) => console.log('[sdk-err]', ...a) },
});
const out = await s3.send(new ListBucketsCommand({}));
console.log('buckets:', out.Buckets.map((b) => b.Name));
