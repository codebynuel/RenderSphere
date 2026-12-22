import { spawn } from 'node:child_process';

const schemaName = `smoke_upload_reuse_${Date.now()}`;
const defaultDatabaseUrl = `postgresql://rendersphere:rendersphere_password@127.0.0.1:5432/rendersphere_db?schema=${schemaName}`;
const databaseUrl = process.env.UPLOAD_REUSE_TEST_DATABASE_URL
  || process.env.SMOKE_TEST_DATABASE_URL
  || process.env.DATABASE_URL
  || defaultDatabaseUrl;

function assertIsolatedDatabaseUrl(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch (error) {
    throw new Error(`The upload-reuse test database URL is invalid: ${error.message}`);
  }

  const schema = parsed.searchParams.get('schema');
  if (!['postgresql:', 'postgres:'].includes(parsed.protocol) || !schema || schema === 'public' || !/^(smoke|ci|test|disposable|local)[_-]/i.test(schema)) {
    throw new Error('The upload-reuse test requires an isolated PostgreSQL schema such as smoke_upload_reuse_<id>.');
  }
}

function commandName(binary) {
  return process.platform === 'win32' ? `${binary}.cmd` : binary;
}

function runCommand(binary, args, env) {
  return new Promise((resolve, reject) => {
    const child = process.platform === 'win32'
      ? spawn(process.env.ComSpec || 'C:\\Windows\\System32\\cmd.exe', ['/d', '/s', '/c', [commandName(binary), ...args].join(' ')], {
        cwd: process.cwd(),
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      : spawn(commandName(binary), args, {
        cwd: process.cwd(),
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });

    let output = '';
    child.stdout.on('data', (chunk) => { output += chunk.toString(); });
    child.stderr.on('data', (chunk) => { output += chunk.toString(); });
    child.on('error', reject);
    child.on('exit', (code) => {
      if (code === 0) resolve(output);
      else reject(new Error(`${binary} ${args.join(' ')} failed with ${code}\n${output}`));
    });
  });
}

assertIsolatedDatabaseUrl(databaseUrl);

const testEnv = {
  ...process.env,
  DATABASE_URL: databaseUrl,
  CLOUDFLARE_ACCOUNT_ID: 'smoke-account',
  R2_ACCESS_KEY_ID: 'smoke-access-key',
  R2_SECRET_ACCESS_KEY: 'smoke-secret-key',
  R2_BUCKET_NAME: 'smoke-bucket',
  RENDERSPHERE_MOCK_MODAL: 'true',
  RENDERSPHERE_MOCK_MODAL_FAIL_FILEKEY_PATTERN: '',
  RENDERSPHERE_MIN_RENDER_RESERVATION_USD: '0.50',
};

await runCommand('npx', ['prisma', 'generate'], testEnv);
await runCommand('npx', ['prisma', 'db', 'push', '--force-reset'], testEnv);
Object.assign(process.env, testEnv);

const { prisma } = await import('../src/db.js');
const { createRenderController } = await import('../src/controllers/renderController.js');
const { createUploadUrl } = await import('../src/services/storageService.js');

function createResponse() {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };
}

try {
  const user = await prisma.user.create({
    data: {
      email: `upload-reuse-${Date.now()}@example.com`,
      passwordHash: 'smoke-test-hash',
      passwordSalt: 'smoke-test-salt',
      starterBalanceUsd: 100,
    },
  });
  const contentHash = 'a'.repeat(64);
  const objectKey = `renders/${user.id}/scene.blend`;
  const originalUploadKey = `renders/${user.id}/source-${Date.now()}`;
  const signedUploadUrl = new URL(await createUploadUrl(objectKey, contentHash));
  const signedHeaders = signedUploadUrl.searchParams.get('X-Amz-SignedHeaders') || '';
  if (!signedHeaders.split(';').includes('x-amz-meta-content-sha256')) {
    throw new Error('The packed-file digest is not bound to the signed upload request.');
  }

  await prisma.upload.create({
    data: {
      key: originalUploadKey,
      objectKey,
      contentHash,
      userId: user.id,
      fileName: 'scene.blend',
      fileSizeBytes: 1024n,
      used: true,
    },
  });

  let uploadUrlCalls = 0;
  const metadataKeys = [];
  const controller = createRenderController({
    uploadUrlCreator: async () => {
      uploadUrlCalls += 1;
      return 'https://upload.invalid/smoke';
    },
    objectMetadataReader: async (key) => {
      metadataKeys.push(key);
      return { contentLength: 1024, metadata: { 'content-sha256': contentHash } };
    },
  });

  const reuseResponse = createResponse();
  await controller.getUploadUrl({
    body: {
      fileName: 'scene.blend',
      fileSizeBytes: 1024,
      contentHash,
    },
    user: { id: user.id },
  }, reuseResponse);

  if (reuseResponse.statusCode !== 200 || reuseResponse.body?.reused !== false || !reuseResponse.body.uploadUrl) {
    throw new Error('An ordinary upload unexpectedly reused previously uploaded content.');
  }
  if (uploadUrlCalls !== 1 || metadataKeys.length !== 0) {
    throw new Error('An ordinary upload did not request a fresh upload URL.');
  }

  const freshUpload = await prisma.upload.findUnique({ where: { key: reuseResponse.body.key } });
  if (
    !freshUpload
    || freshUpload.objectKey === objectKey
    || freshUpload.used
    || freshUpload.contentHash !== contentHash
    || freshUpload.fileSizeBytes !== 1024n
  ) {
    throw new Error('An ordinary upload did not receive a fresh upload record.');
  }

  const manualReuseResponse = createResponse();
  await controller.getUploadUrl({
    body: {
      fileName: 'scene.blend',
      fileSizeBytes: 512,
      contentHash: 'd'.repeat(64),
      reuseFileKey: originalUploadKey,
      manualReuse: true,
    },
    user: { id: user.id },
  }, manualReuseResponse);
  if (
    manualReuseResponse.statusCode !== 200
    || manualReuseResponse.body?.reused !== true
    || manualReuseResponse.body?.manualReuse !== true
    || manualReuseResponse.body.uploadUrl
  ) {
    throw new Error('Manual reuse did not explicitly reuse the selected prior upload.');
  }
  const manualUpload = await prisma.upload.findUnique({ where: { key: manualReuseResponse.body.key } });
  if (!manualUpload || manualUpload.objectKey !== objectKey || manualUpload.contentHash !== contentHash || manualUpload.fileSizeBytes !== 1024n) {
    throw new Error('Manual reuse did not create a fresh key for the verified stored object.');
  }
  if (uploadUrlCalls !== 1 || metadataKeys.length !== 1 || metadataKeys[0] !== objectKey) {
    throw new Error('Manual reuse unexpectedly requested a new upload or skipped cloud verification.');
  }

  const otherUser = await prisma.user.create({
    data: {
      email: `upload-reuse-other-${Date.now()}@example.com`,
      passwordHash: 'smoke-test-hash',
      passwordSalt: 'smoke-test-salt',
      starterBalanceUsd: 100,
    },
  });
  const unauthorizedReuseResponse = createResponse();
  await controller.getUploadUrl({
    body: {
      fileName: 'scene.blend',
      fileSizeBytes: 1024,
      contentHash,
      reuseFileKey: originalUploadKey,
      manualReuse: true,
    },
    user: { id: otherUser.id },
  }, unauthorizedReuseResponse);
  if (unauthorizedReuseResponse.statusCode !== 404 || metadataKeys.length !== 1) {
    throw new Error("Manual reuse allowed selecting another account's upload.");
  }

  const renderResponse = createResponse();
  await controller.triggerRender({
    body: {
      fileKey: manualReuseResponse.body.key,
      engine: 'CYCLES',
      outputFormat: 'PNG',
      denoiser: 'NONE',
    },
    user: { id: user.id },
    get: () => null,
  }, renderResponse);

  const renderedJob = renderResponse.body?.jobId
    ? await prisma.job.findUnique({ where: { jobId: renderResponse.body.jobId } })
    : null;
  const usedFreshUpload = await prisma.upload.findUnique({ where: { key: manualReuseResponse.body.key } });
  if (renderResponse.statusCode !== 200 || !renderedJob || renderedJob.fileKey !== objectKey || renderedJob.settings?.fileKey !== objectKey) {
    throw new Error(`Render did not resolve the fresh submission key to the original object: ${renderResponse.body?.error || 'no job returned'}.`);
  }
  if (!usedFreshUpload?.used) {
    throw new Error('The reused submission key was not consumed by its render.');
  }

  const mismatchResponse = createResponse();
  await controller.getUploadUrl({
    body: {
      fileName: 'scene.blend',
      fileSizeBytes: 1024,
      contentHash: 'b'.repeat(64),
      reuseFileKey: originalUploadKey,
    },
    user: { id: user.id },
  }, mismatchResponse);
  if (
    mismatchResponse.statusCode !== 200
    || mismatchResponse.body?.reused !== false
    || !mismatchResponse.body.uploadUrl
    || mismatchResponse.body.reuseReason !== 'automatic_reuse_disabled'
  ) {
    throw new Error('A normal submission with a previous key did not request a fresh upload.');
  }
  if (metadataKeys.length !== 1 || uploadUrlCalls !== 2) {
    throw new Error('A normal submission attempted to reuse a previous upload.');
  }
  const mismatchUpload = await prisma.upload.findUnique({ where: { key: mismatchResponse.body.key } });
  if (!mismatchUpload || mismatchUpload.objectKey === objectKey) {
    throw new Error('A new upload did not receive its own storage object key.');
  }

  const unverifiedController = createRenderController({
    uploadUrlCreator: async () => {
      uploadUrlCalls += 1;
      return 'https://upload.invalid/unverified';
    },
    objectMetadataReader: async () => ({
      contentLength: 1024,
      metadata: { 'content-sha256': 'b'.repeat(64) },
    }),
  });
  const unverifiedResponse = createResponse();
  await unverifiedController.getUploadUrl({
    body: {
      fileName: 'scene.blend',
      fileSizeBytes: 1024,
      contentHash,
      reuseFileKey: originalUploadKey,
      manualReuse: true,
    },
    user: { id: user.id },
  }, unverifiedResponse);
  if (
    unverifiedResponse.statusCode !== 409
    || unverifiedResponse.body?.reused !== undefined
  ) {
    throw new Error('An unverified manual reuse did not fail explicitly.');
  }
  if (uploadUrlCalls !== 2) {
    throw new Error('An unverified manual reuse unexpectedly requested a new upload.');
  }

  console.log('Upload reuse smoke test passed.');
} finally {
  await prisma.$disconnect();
}
