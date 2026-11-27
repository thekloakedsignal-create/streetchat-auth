// Minimal SigV4-signed S3 client over Node's built-in https.
// The AWS SDK v3 does not work in this VM: its HTTP handler bypasses the
// runtime's egress proxy and every TLS handshake fails with EPROTO.
// Node's built-in https routes through the proxy (NODE_USE_ENV_PROXY=1) and
// works — so this client signs requests itself. Keep the proxy env vars intact.
// Credentials come from .env.local and are never printed.
import https from 'node:https';
import crypto from 'node:crypto';
import fs from 'node:fs';

function loadEnv() {
  const env = {};
  for (const line of fs.readFileSync('.env.local', 'utf8').split('\n')) {
    const i = line.indexOf('=');
    if (i > 0 && !line.startsWith('#')) env[line.slice(0, i)] = line.slice(i + 1).replace(/^"|"$/g, '');
  }
  return env;
}

function hmac(key, msg) {
  return crypto.createHmac('sha256', key).update(msg).digest();
}
function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

export function createS3Client() {
  const env = loadEnv();
  const endpoint = new URL(env.AWS_ENDPOINT_URL_S3);
  const host = endpoint.host;
  const region = env.AWS_REGION;
  const accessKey = env.AWS_ACCESS_KEY_ID;
  const secretKey = env.AWS_SECRET_ACCESS_KEY;
  if (!host || !region || !accessKey || !secretKey) {
    throw new Error('S3 credentials missing from .env.local');
  }

  async function request(method, path, query = '', body = Buffer.alloc(0), extraHeaders = {}) {
    const now = new Date();
    const amzDate = now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
    const dateStamp = amzDate.slice(0, 8);
    const payloadHash = sha256Hex(body);
    const headers = { host, 'x-amz-date': amzDate, 'x-amz-content-sha256': payloadHash, ...extraHeaders };
    const signedHeaders = Object.keys(headers).sort().join(';');
    const canonicalHeaders = Object.keys(headers)
      .sort()
      .map((k) => `${k}:${String(headers[k]).trim()}\n`)
      .join('');
    const canonicalRequest = [method, path, query, canonicalHeaders, signedHeaders, payloadHash].join('\n');
    const scope = `${dateStamp}/${region}/s3/aws4_request`;
    const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n');
    const kSigning = hmac(hmac(hmac(hmac('AWS4' + secretKey, dateStamp), region), 's3'), 'aws4_request');
    const signature = hmac(kSigning, stringToSign).toString('hex');
    headers.Authorization = `AWS4-HMAC-SHA256 Credential=${accessKey}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
    const fullPath = query ? `${path}?${query}` : path;
    return new Promise((resolve, reject) => {
      const req = https.request({ hostname: host, port: 443, path: fullPath, method, headers }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks), headers: res.headers }));
      });
      req.on('error', reject);
      req.end(body);
    });
  }

  const enc = (s) => encodeURIComponent(s).replace(/%2F/g, '/');

  return {
    async listBuckets() {
      const r = await request('GET', '/');
      if (r.status !== 200) throw new Error(`ListBuckets failed: ${r.status}`);
      return [...r.body.toString().matchAll(/<Name>([^<]+)<\/Name>/g)].map((m) => m[1]);
    },
    async getBucketAcl(bucket) {
      const r = await request('GET', `/${enc(bucket)}`, 'acl');
      if (r.status !== 200) throw new Error(`GetBucketAcl failed: ${r.status}`);
      return r.body.toString();
    },
    async putObject(bucket, key, body, contentType = 'application/octet-stream') {
      const r = await request('PUT', `/${enc(bucket)}/${enc(key)}`, '', body, { 'content-type': contentType });
      if (r.status !== 200) throw new Error(`PutObject failed: ${r.status} ${r.body.toString().slice(0, 200)}`);
    },
    async getObject(bucket, key) {
      const r = await request('GET', `/${enc(bucket)}/${enc(key)}`);
      if (r.status === 404) return null;
      if (r.status !== 200) throw new Error(`GetObject failed: ${r.status}`);
      return r.body;
    },
    async deleteObject(bucket, key) {
      const r = await request('DELETE', `/${enc(bucket)}/${enc(key)}`);
      if (r.status !== 204 && r.status !== 200) throw new Error(`DeleteObject failed: ${r.status}`);
    },
    async listObjects(bucket, prefix) {
      const query = `list-type=2&prefix=${encodeURIComponent(prefix)}`;
      const r = await request('GET', `/${enc(bucket)}`, query);
      if (r.status !== 200) throw new Error(`ListObjects failed: ${r.status}`);
      return [...r.body.toString().matchAll(/<Key>([^<]+)<\/Key>/g)].map((m) => m[1]);
    },
  };
}
