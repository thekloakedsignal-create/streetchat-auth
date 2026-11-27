import { S3Client, ListBucketsCommand, GetBucketAclCommand } from '@aws-sdk/client-s3';
import fs from 'node:fs';
const env = {};
for (const line of fs.readFileSync('.env.local', 'utf8').split('\n')) {
  const i = line.indexOf('=');
  if (i > 0 && !line.startsWith('#')) env[line.slice(0, i)] = line.slice(i + 1).replace(/^"|"$/g, '');
}
const s3 = new S3Client({
  endpoint: env.AWS_ENDPOINT_URL_S3,
  region: env.AWS_REGION,
  credentials: { accessKeyId: env.AWS_ACCESS_KEY_ID, secretAccessKey: env.AWS_SECRET_ACCESS_KEY },
});
const { Buckets } = await s3.send(new ListBucketsCommand({}));
console.log('buckets:', Buckets.map((b) => b.Name));
for (const b of Buckets) {
  try {
    const acl = await s3.send(new GetBucketAclCommand({ Bucket: b.Name }));
    console.log(b.Name, 'grants:', acl.Grants.map((g) => `${g.Grantee?.URI ?? g.Grantee?.ID ?? '?'}:${g.Permission}`));
  } catch (e) { console.log(b.Name, 'acl error:', e.name, e.message); }
}
