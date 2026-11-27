import { S3Client, ListBucketsCommand } from '@aws-sdk/client-s3';
const s3 = new S3Client({
  endpoint: 'https://s3.us-east-2.amazonaws.com',
  region: 'us-east-2',
  credentials: { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY' },
});
try {
  await s3.send(new ListBucketsCommand({}));
  console.log('unexpected success');
} catch (e) {
  console.log('aws host error:', e.code ?? e.name, '-', (e.message ?? '').slice(0, 120));
}
